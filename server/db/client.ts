import fs from 'fs';
import config from '../config.js';
import type { Pool, PoolConfig, QueryResult, QueryResultRow } from 'pg';

let PoolCtor: typeof Pool | null = null;
let pool: Pool | null = null;
let initError: any = null;
let lastError: string | null = null;
let initialized: boolean = false;
let ready: boolean = false;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectAttempt = 0;
const recoveryListeners = new Set<() => void>();

export function onDbRecovered(listener: () => void): () => void {
    recoveryListeners.add(listener);
    return () => {
        recoveryListeners.delete(listener);
    };
}

function clearReconnectTimer(): void {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    reconnectAttempt = 0;
}

function notifyDbRecovered(): void {
    for (const listener of Array.from(recoveryListeners)) {
        try {
            listener();
        } catch {
            // ignore listener errors
        }
    }
}

function scheduleReconnectProbe(): void {
    if (reconnectTimer || !pool || !isDbEnabled()) return;
    const delayMs = Math.min(30_000, 5_000 * Math.pow(2, Math.min(reconnectAttempt, 3)));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!pool || !isDbEnabled() || ready) return;
        void pool.query('SELECT 1')
            .then(() => {
                ready = true;
                lastError = null;
                initError = null;
                clearReconnectTimer();
                console.log('[DB] PostgreSQL connection recovered');
                notifyDbRecovered();
            })
            .catch((err: any) => {
                ready = false;
                lastError = String(err?.message || err || 'PostgreSQL reconnect probe failed');
                initError = err;
                scheduleReconnectProbe();
            });
    }, delayMs);
    if (typeof reconnectTimer?.unref === 'function') {
        reconnectTimer.unref();
    }
}

type SslOption = false | { rejectUnauthorized: boolean; ca?: string; checkServerIdentity?: () => undefined };

let warnedUnverifiedSsl = false;

/**
 * Map DB_SSL_MODE onto the pg TLS options, following libpq semantics:
 *   disable                      → plaintext
 *   require / prefer / allow     → encrypted, server certificate NOT verified
 *   verify-ca                    → encrypted, chain verified, hostname not checked
 *   verify-full / true / on      → encrypted, chain and hostname verified
 * An unknown value fails closed to verify-full instead of silently disabling TLS.
 * DB_SSL_CA_FILE supplies the CA bundle for a private certificate authority.
 */
export function toSslOption(
    mode: unknown = config.db?.sslMode,
    caFile: unknown = config.db?.sslCaFile,
): SslOption {
    const normalized = String(mode || '').trim().toLowerCase();
    if (!normalized || normalized === 'disable' || normalized === 'false' || normalized === 'off') return false;

    if (normalized === 'require' || normalized === 'prefer' || normalized === 'allow') {
        if (!warnedUnverifiedSsl) {
            warnedUnverifiedSsl = true;
            console.warn(`[DB] DB_SSL_MODE=${normalized} encrypts traffic but does not verify the server certificate. Use verify-full (with DB_SSL_CA_FILE for a private CA) to prevent man-in-the-middle attacks.`);
        }
        return { rejectUnauthorized: false };
    }

    const option: Exclude<SslOption, false> = { rejectUnauthorized: true };
    const caPath = String(caFile || '').trim();
    if (caPath) {
        option.ca = fs.readFileSync(caPath, 'utf8');
    }
    if (normalized === 'verify-ca') {
        option.checkServerIdentity = () => undefined;
    }
    return option;
}

async function loadPoolCtor(): Promise<typeof Pool> {
    if (PoolCtor) return PoolCtor;
    const imported = await import('pg');
    PoolCtor = imported.default?.Pool || (imported as any).Pool;
    return PoolCtor;
}

export function isDbEnabled(): boolean {
    return config.db?.enabled === true;
}

export function isDbReady(): boolean {
    return ready === true;
}

export function getDbInitError(): any {
    return initError;
}

export function getDbPool(): Pool | null {
    return pool;
}

export interface DbInitResult {
    enabled: boolean;
    ready: boolean;
    message?: string;
    error?: string;
}

export async function initDb(): Promise<DbInitResult> {
    if (!isDbEnabled()) {
        initialized = true;
        ready = false;
        initError = null;
        lastError = null;
        return {
            enabled: false,
            ready: false,
            message: 'Database integration disabled',
        };
    }

    if (initialized && pool && ready) {
        return {
            enabled: true,
            ready,
            error: lastError || (initError ? String(initError.message || initError) : ''),
        };
    }

    if (pool) {
        await pool.end().catch(() => {});
        pool = null;
    }

    initialized = true;
    initError = null;
    lastError = null;

    try {
        const PoolClass = await loadPoolCtor();
        const connectionString = String(config.db?.url || '').trim();
        if (!connectionString) {
            throw new Error('DB_URL is required when DB_ENABLED=true');
        }

        const poolConfig: PoolConfig = {
            connectionString,
            max: Math.max(1, Number(config.db?.poolMax || 10)),
            ssl: toSslOption(),
            connectionTimeoutMillis: 10000,
            statement_timeout: 10000,
            query_timeout: 10000,
        };

        pool = new PoolClass(poolConfig);
        pool.on('error', (err: any) => {
            ready = false;
            lastError = String(err?.message || err || 'Unknown DB pool error');
            initError = err;
            console.error('[DB Pool Error]', lastError);
            scheduleReconnectProbe();
        });

        await pool.query('SELECT 1');
        ready = true;
        lastError = null;
        clearReconnectTimer();
        return {
            enabled: true,
            ready: true,
        };
    } catch (error: any) {
        ready = false;
        initError = error;
        lastError = String(error?.message || error);
        await pool?.end().catch(() => {});
        pool = null;
        initialized = false;
        return {
            enabled: true,
            ready: false,
            error: lastError,
        };
    }
}

export async function dbQuery<R extends QueryResultRow = any>(text: string, params: any[] = []): Promise<QueryResult<R>> {
    if (!ready || !pool) {
        throw new Error('Database is not ready');
    }
    return pool.query<R>(text, params);
}

export async function closeDb(): Promise<void> {
    clearReconnectTimer();
    if (pool) {
        await pool.end();
    }
    pool = null;
    ready = false;
    initialized = false;
    initError = null;
    lastError = null;
}

export interface DbConnectionStatus {
    enabled: boolean;
    initialized: boolean;
    ready: boolean;
    error: string;
}

export function getDbConnectionStatus(): DbConnectionStatus {
    return {
        enabled: isDbEnabled(),
        initialized,
        ready,
        error: lastError || (initError ? String(initError.message || initError) : ''),
    };
}
