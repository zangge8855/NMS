import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import { isAbsolute, relative, resolve } from 'path';
import { resolveClientBuildPaths } from './clientBuild.js';
import {
    DEFAULT_ENV_FILE as RUNTIME_DEFAULT_ENV_FILE,
    REPO_ROOT as RUNTIME_REPO_ROOT,
    isKnownPublicSecret,
    loadLayeredEnv,
    type LayeredEnvResult,
} from './runtimeEnv.js';

export const REPO_ROOT = RUNTIME_REPO_ROOT;
export const DEFAULT_ENV_FILE = RUNTIME_DEFAULT_ENV_FILE;
export const DEFAULT_LOGS_DIR = resolve(REPO_ROOT, 'logs');
const CORE_RUNTIME_FILES = [
    { key: 'users', file: 'users.json' },
    { key: 'servers', file: 'servers.json' },
    { key: 'notifications', file: 'notifications.json' },
    { key: 'system_settings', file: 'system_settings.json' },
    { key: 'subscription_tokens', file: 'subscription_tokens.json' },
    { key: 'user_policies', file: 'user_policies.json' },
    { key: 'user_groups', file: 'user_groups.json' },
    { key: 'audit_events', file: 'audit_events.json' },
    { key: 'subscription_access_logs', file: 'subscription_access_logs.json' },
    { key: 'jobs', file: 'jobs.json' },
    { key: 'traffic_samples', file: 'traffic_samples.json' },
    { key: 'traffic_counters', file: 'traffic_counters.json' },
    { key: 'traffic_meta', file: 'traffic_meta.json' },
    { key: 'server_telemetry', file: 'server_telemetry.json' },
    { key: 'client_entitlement_overrides', file: 'client_entitlement_overrides.json' },
    { key: 'invite_codes', file: 'invite_codes.json' },
    { key: 'certificates', file: 'certificates.json' },
    { key: 'lifecycle_state', file: 'lifecycle_state.json' },
    { key: 'subscription_rule_templates', file: 'subscription_rule_templates.json' },
];

function hasNonEmptyValue(value: unknown): boolean {
    return String(value || '').trim().length > 0;
}

export function parseBoolean(value: unknown, fallback: boolean = false): boolean {
    if (value === undefined || value === null || value === '') return fallback;
    const text = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(text)) return true;
    if (['0', 'false', 'no', 'off'].includes(text)) return false;
    return fallback;
}

export function resolveDataDir(value: unknown, rootDir: string = REPO_ROOT): string {
    const defaultDataDir = resolve(rootDir, 'data');
    const text = String(value || '').trim();
    if (!text) return defaultDataDir;
    if (isAbsolute(text)) return text;
    return resolve(rootDir, text);
}

/**
 * Load process env > ${DATA_DIR}/runtime.env > repo .env (see runtimeEnv.ts).
 */
export function loadRuntimeEnv(envFile: string = DEFAULT_ENV_FILE, rootDir: string = REPO_ROOT): LayeredEnvResult {
    return loadLayeredEnv({ envFile, rootDir });
}

export function shouldServeClientBuild(env: Record<string, any> = process.env): boolean {
    const nodeEnv = String(env.NODE_ENV || 'development').trim().toLowerCase() || 'development';
    return nodeEnv === 'production' || String(env.SERVE_CLIENT || '').trim().toLowerCase() === 'true';
}

export function isWeakJwtSecret(value: unknown): boolean {
    const text = String(value || '');
    return text.length < 32 || isKnownPublicSecret(text);
}

export function isWeakAdminPassword(value: unknown): boolean {
    const text = String(value || '');
    if (text.length < 8) return true;
    const typeCount = [
        /[a-z]/.test(text),
        /[A-Z]/.test(text),
        /\d/.test(text),
        /[^A-Za-z0-9]/.test(text),
    ].filter(Boolean).length;
    if (typeCount < 3) return true;
    const lower = text.toLowerCase();
    return ['admin', 'admin123', 'password', '12345678'].includes(lower);
}

export function isWeakAdminUsername(value: unknown): boolean {
    const text = String(value || '').trim().toLowerCase();
    if (!text) return true;
    if (text.length < 3) return true;
    return ['admin', 'administrator', 'root'].includes(text);
}

export function isWeakCredentialsSecret(value: unknown, jwtSecret: unknown): boolean {
    const text = String(value || '');
    if (text.length < 32) return true;
    if (isKnownPublicSecret(text)) return true;
    if (text === String(jwtSecret || '')) return true;
    return false;
}

export interface SecurityIssue {
    code: string;
    message: string;
}

export interface SecurityIssueOptions {
    dataDir?: string;
    rootDir?: string;
}

const KNOWN_WEAK_PASSWORDS = ['admin', 'admin123', 'password', '12345678', 'changeme', ''];

function hasStrongStoredAdminPassword(dataDir: string): boolean {
    const usersFile = resolve(dataDir, 'users.json');
    if (!fs.existsSync(usersFile)) return false;

    let parsed: any;
    try {
        parsed = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
    } catch {
        return false;
    }

    const users = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.users) ? parsed.users : []);
    const activeAdmins = users.filter((u: any) =>
        u && String(u.role || '').trim().toLowerCase() === 'admin' && u.enabled !== false
    );
    if (activeAdmins.length === 0) return false;

    return activeAdmins.every((admin: any) => {
        const storedHash = String(admin.passwordHash || '').trim();
        const salt = String(admin.passwordSalt || '').trim();
        if (!storedHash || storedHash.length < 32 || !salt) return false;

        const iterations = Number(admin.pbkdf2Iterations) > 0 ? Number(admin.pbkdf2Iterations) : 10000;
        const candidates = Array.from(new Set([
            ...KNOWN_WEAK_PASSWORDS,
            String(admin.username || '').trim(),
        ]));
        return candidates.every((candidate) => {
            const derived = crypto.pbkdf2Sync(candidate, salt, iterations, 64, 'sha512').toString('hex');
            return derived !== storedHash;
        });
    });
}

export function collectSecurityIssues(
    env: Record<string, any> = process.env,
    options: SecurityIssueOptions = {}
): SecurityIssue[] {
    const nodeEnv = String(env.NODE_ENV || 'development').trim().toLowerCase() || 'development';
    const isProduction = nodeEnv === 'production';
    const enforceStrictSecurity = parseBoolean(env.ENFORCE_STRICT_SECURITY, isProduction);
    if (!enforceStrictSecurity) return [];

    const issues: SecurityIssue[] = [];
    const jwtSecret = String(env.JWT_SECRET || '');
    const adminUsername = env.ADMIN_USERNAME || 'admin';
    const hasExplicitAdminPassword = hasNonEmptyValue(env.ADMIN_PASSWORD);
    const adminPassword = env.ADMIN_PASSWORD || 'admin';
    const allowLegacyLogin = String(env.ALLOW_LEGACY_PASSWORD_LOGIN || '').trim().toLowerCase() === 'true';
    const dataDir = resolveDataDir(options.dataDir ?? env.DATA_DIR, options.rootDir || REPO_ROOT);
    const credentialsSecret = env.CREDENTIALS_SECRET || '';

    if (isWeakJwtSecret(jwtSecret)) {
        issues.push({
            code: 'unsafe_jwt_secret',
            message: 'JWT_SECRET is missing or weak. Set a strong random secret with length >= 32.',
        });
    }
    if (isWeakAdminUsername(adminUsername)) {
        issues.push({
            code: 'unsafe_admin_username',
            message: 'ADMIN_USERNAME is missing or still using a default-style value. Use a non-default admin username.',
        });
    }
    const storedStrongAdmin = !hasExplicitAdminPassword
        && !allowLegacyLogin
        && hasStrongStoredAdminPassword(dataDir);
    if (!storedStrongAdmin && isWeakAdminPassword(adminPassword)) {
        issues.push({
            code: 'unsafe_admin_password',
            message: 'ADMIN_PASSWORD is missing or weak. Use at least 8 characters spanning 3 of: lowercase, uppercase, digits, symbols.',
        });
    }
    if (!hasNonEmptyValue(credentialsSecret)) {
        issues.push({
            code: 'missing_credentials_secret',
            message: 'CREDENTIALS_SECRET is missing. Set a dedicated secret with length >= 32 and do not reuse JWT_SECRET.',
        });
    } else if (isWeakCredentialsSecret(credentialsSecret, jwtSecret)) {
        issues.push({
            code: 'unsafe_credentials_secret',
            message: 'CREDENTIALS_SECRET is weak or reuses JWT_SECRET. Use a separate strong secret with length >= 32.',
        });
    }

    return issues;
}

export interface StartupIssuesOptions {
    rootDir?: string;
    envFile?: string;
    includeClientBuildCheck?: boolean;
    includeEnvFileNotice?: boolean;
}

export function collectStartupIssues(env: Record<string, any> = process.env, options: StartupIssuesOptions = {}): SecurityIssue[] {
    const rootDir = resolve(options.rootDir || REPO_ROOT);
    const envFile = resolve(options.envFile || resolve(rootDir, '.env'));
    const dataDir = resolveDataDir(env.DATA_DIR, rootDir);
    const includeClientBuildCheck = options.includeClientBuildCheck !== false;
    const includeEnvFileNotice = options.includeEnvFileNotice !== false;
    const issues: SecurityIssue[] = [];
    const securityIssues = collectSecurityIssues(env, { dataDir, rootDir });

    if (includeEnvFileNotice && securityIssues.length > 0 && !fs.existsSync(envFile)) {
        issues.push({
            code: 'missing_env_file',
            message: `No .env file was found at ${envFile}, and the settings below are not provided as environment variables either. `
                + 'Copy .env.example to .env, or set them through Docker --env-file, PM2, or systemd. '
                + `JWT_SECRET and CREDENTIALS_SECRET may be left unset: NMS then generates them into ${resolve(dataDir, 'runtime.env')}.`,
        });
    }

    issues.push(...securityIssues);
    if (isVolatileDataDir(dataDir) && shouldServeClientBuild(env)) {
        issues.push({
            code: 'volatile_data_dir',
            message: `DATA_DIR points to a volatile temporary path (${dataDir}). Use a persistent directory or mount a host volume before starting production.`,
        });
    }
    issues.push(...collectRuntimeDataIssues(dataDir));

    if (includeClientBuildCheck && shouldServeClientBuild(env)) {
        const { clientIndexFile } = resolveClientBuildPaths(rootDir);
        if (!fs.existsSync(clientIndexFile)) {
            issues.push({
                code: 'missing_client_build',
                message: `Frontend build is missing at ${clientIndexFile}. Run "cd client && npm ci && npm run build" before starting NMS in production.`,
            });
        }
    }

    return issues;
}

export function isVolatileDataDir(dataDir: string): boolean {
    const normalized = resolve(dataDir);
    const volatileRoots = [os.tmpdir()];
    if (process.platform !== 'win32') {
        volatileRoots.push('/tmp', '/var/tmp');
    }

    return volatileRoots.some((root) => {
        const resolvedRoot = resolve(root);
        const relativePath = relative(resolvedRoot, normalized);
        return relativePath === '' || (relativePath && !relativePath.startsWith('..') && !isAbsolute(relativePath));
    });
}

export function collectRuntimeDataIssues(dataDir: string): SecurityIssue[] {
    const issues: SecurityIssue[] = [];

    for (const entry of CORE_RUNTIME_FILES) {
        const filePath = resolve(dataDir, entry.file);
        if (!fs.existsSync(filePath)) continue;

        try {
            JSON.parse(fs.readFileSync(filePath, 'utf8'));
        } catch (error: any) {
            issues.push({
                code: `invalid_${entry.key}_store`,
                message: `Runtime data file ${filePath} is unreadable JSON (${error.message}). Restore it from backup or repair the file before starting NMS.`,
            });
        }
    }

    return issues;
}

export function ensureRuntimeDirectories(env: Record<string, any> = process.env, options: { rootDir?: string; logsDir?: string } = {}): { logsDir: string; dataDir: string } {
    const rootDir = resolve(options.rootDir || REPO_ROOT);
    const logsDir = resolve(options.logsDir || resolve(rootDir, 'logs'));
    const dataDir = resolveDataDir(env.DATA_DIR, rootDir);

    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    return { logsDir, dataDir };
}

export function formatStartupIssues(issues: SecurityIssue[], options: { rootDir?: string; envFile?: string } = {}): string {
    const rootDir = resolve(options.rootDir || REPO_ROOT);
    const envFile = resolve(options.envFile || resolve(rootDir, '.env'));
    const lines = [
        'Startup preflight failed.',
        '',
        'Fix the following before starting NMS:',
    ];

    for (const [index, issue] of issues.entries()) {
        lines.push(`${index + 1}. ${issue.message}`);
    }

    lines.push('');
    lines.push('Recommended checks:');
    lines.push(`- Confirm ${envFile} exists or inject the same variables through your process manager`);
    lines.push('- Confirm DATA_DIR points to persistent storage and is not under /tmp or /var/tmp');
    lines.push('- Rebuild the frontend if client/dist is missing');
    lines.push('- If PM2 still exits after this, run: pm2 logs nms --lines 100');

    return lines.join('\n');
}
