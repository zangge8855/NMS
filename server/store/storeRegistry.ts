import userStore from './userStore.js';
import serverStore from './serverStore.js';
import jobStore from './jobStore.js';
import auditStore from './auditStore.js';
import subscriptionTokenStore from './subscriptionTokenStore.js';
import systemSettingsStore from './systemSettingsStore.js';
import trafficStatsStore from './trafficStatsStore.js';
import userPolicyStore from './userPolicyStore.js';
import userGroupStore from './userGroupStore.js';
import clientEntitlementOverrideStore from './clientEntitlementOverrideStore.js';
import inviteCodeStore from './inviteCodeStore.js';
import certificateStore from './certificateStore.js';
import lifecycleStateStore from './lifecycleStateStore.js';
import subscriptionRuleTemplateStore from './subscriptionRuleTemplateStore.js';
import serverTelemetryStore from './serverTelemetryStore.js';
import notificationService from '../lib/notifications.js';
import { acmeAccountsStore } from '../services/acmeService.js';
import { isDbReady } from '../db/client.js';
import { isSqliteReady, sqliteReadSnapshot } from '../db/sqliteClient.js';
import { loadStoreSnapshot, writeStoreSnapshotNow } from './dbMirror.js';
import {
    clearPendingSnapshotWrites,
    flushSnapshotQueue,
    pauseSnapshotQueue,
    readSnapshot,
    resumeSnapshotQueue,
    shouldApplySnapshotPrivacyRedaction,
} from '../db/snapshots.js';

function safeClone<T = any>(value: T): T | null {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

function hashSnapshot(value: unknown): string {
    try {
        const serialized = JSON.stringify(value);
        let hash = 0;
        for (let index = 0; index < serialized.length; index += 1) {
            hash = ((hash << 5) - hash) + serialized.charCodeAt(index);
            hash |= 0;
        }
        return `${serialized.length}:${Math.abs(hash).toString(16)}`;
    } catch {
        return 'unhashable';
    }
}

export function buildStoreSnapshotComparison(key: string, filePayload: any, dbPayload: any, options: any = {}): any {
    if (dbPayload === null || dbPayload === undefined) {
        return {
            key,
            ok: false,
            status: 'missing-db-snapshot',
            fileHash: hashSnapshot(filePayload),
            dbHash: '',
        };
    }

    if (shouldApplySnapshotPrivacyRedaction(key, { redact: options.redact })) {
        return {
            key,
            ok: true,
            status: 'comparison-skipped-redacted',
            fileHash: hashSnapshot(filePayload),
            dbHash: hashSnapshot(dbPayload),
        };
    }

    const fileText = JSON.stringify(filePayload);
    const dbText = JSON.stringify(dbPayload);
    const ok = fileText === dbText;
    return {
        key,
        ok,
        status: ok ? 'match' : 'mismatch',
        fileHash: hashSnapshot(filePayload),
        dbHash: hashSnapshot(dbPayload),
    };
}

export interface StoreRegistryEntry {
    key: string;
    store: any;
}

const STORE_REGISTRY: StoreRegistryEntry[] = [
    { key: 'users', store: userStore },
    { key: 'servers', store: serverStore },
    { key: 'jobs', store: jobStore },
    { key: 'audit', store: auditStore },
    { key: 'subscription_tokens', store: subscriptionTokenStore },
    { key: 'system_settings', store: systemSettingsStore },
    { key: 'invite_codes', store: inviteCodeStore },
    { key: 'traffic', store: trafficStatsStore },
    { key: 'user_policies', store: userPolicyStore },
    { key: 'user_groups', store: userGroupStore },
    { key: 'client_entitlement_overrides', store: clientEntitlementOverrideStore },
    { key: 'certificates', store: certificateStore },
    { key: 'lifecycle_state', store: lifecycleStateStore },
    { key: 'subscription_rule_templates', store: subscriptionRuleTemplateStore },
    { key: 'notifications', store: notificationService },
    { key: 'acme_accounts', store: acmeAccountsStore },
    { key: 'server_telemetry', store: serverTelemetryStore },
];

function resolveKeys(inputKeys: any = []): StoreRegistryEntry[] {
    const requested = Array.isArray(inputKeys)
        ? inputKeys.map((item) => String(item || '').trim()).filter(Boolean)
        : [];
    if (requested.length === 0) {
        return STORE_REGISTRY;
    }
    const set = new Set(requested);
    return STORE_REGISTRY.filter((item) => set.has(item.key));
}

export function listStoreKeys(): string[] {
    return STORE_REGISTRY.map((item) => item.key);
}

export function collectStoreSnapshots(inputKeys: any = []): Record<string, any> {
    const items = resolveKeys(inputKeys);
    const output: Record<string, any> = {};

    items.forEach(({ key, store }) => {
        if (typeof store?.exportState !== 'function') return;
        const state = safeClone(store.exportState());
        if (state !== null) output[key] = state;
    });

    return output;
}

export async function hydrateStoresFromDatabase(inputKeys: any = []): Promise<any> {
    const items = resolveKeys(inputKeys);
    const details: any[] = [];

    for (const { key, store } of items) {
        if (typeof store?.importState !== 'function') {
            details.push({ key, loaded: false, reason: 'importState-not-implemented' });
            continue;
        }

        try {
            const snapshot = await loadStoreSnapshot(key);
            if (!snapshot) {
                details.push({ key, loaded: false, reason: 'snapshot-missing' });
                continue;
            }
            store.importState(snapshot);
            details.push({ key, loaded: true, reason: 'ok' });
        } catch (error: any) {
            details.push({
                key,
                loaded: false,
                reason: String(error?.message || error),
            });
        }
    }

    return {
        total: details.length,
        loaded: details.filter((item) => item.loaded).length,
        failed: details.filter((item) => !item.loaded).length,
        details,
    };
}

export async function backfillStoresToDatabase(options: any = {}): Promise<any> {
    const dryRun = options.dryRun !== false;
    const redact = options.redact !== false;
    const items = resolveKeys(options.keys);

    const details: any[] = [];

    for (const { key, store } of items) {
        if (typeof store?.exportState !== 'function') {
            details.push({ key, success: false, skipped: true, msg: 'exportState-not-implemented' });
            continue;
        }

        const payload = safeClone(store.exportState());
        if (payload === null) {
            details.push({ key, success: false, skipped: true, msg: 'snapshot-unserializable' });
            continue;
        }

        if (dryRun) {
            const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
            details.push({ key, success: true, dryRun: true, bytes });
            continue;
        }

        try {
            const effectiveRedact = shouldApplySnapshotPrivacyRedaction(key, { redact });
            await writeStoreSnapshotNow(key, payload, {
                redact: effectiveRedact,
            });
            const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
            details.push({ key, success: true, dryRun: false, bytes, effectiveRedact });
        } catch (error: any) {
            details.push({
                key,
                success: false,
                dryRun: false,
                msg: String(error?.message || error),
            });
        }
    }

    return {
        dryRun,
        redact,
        total: details.length,
        success: details.filter((item) => item.success).length,
        failed: details.filter((item) => !item.success).length,
        details,
    };
}

export async function verifyStoresAgainstDatabase(options: any = {}): Promise<any> {
    const redact = options.redact === true;
    const items = resolveKeys(options.keys);
    const details: any[] = [];

    for (const { key, store } of items) {
        if (typeof store?.exportState !== 'function') {
            details.push({ key, ok: false, status: 'exportState-not-implemented' });
            continue;
        }
        const filePayload = safeClone(store.exportState());
        if (filePayload === null) {
            details.push({ key, ok: false, status: 'file-snapshot-unserializable' });
            continue;
        }

        try {
            const dbPayload = isDbReady()
                ? await readSnapshot(key)
                : (isSqliteReady() ? sqliteReadSnapshot(key) : await readSnapshot(key));
            details.push(buildStoreSnapshotComparison(key, filePayload, dbPayload, { redact }));
        } catch (error: any) {
            details.push({
                key,
                ok: false,
                status: 'db-read-failed',
                msg: String(error?.message || error),
            });
        }
    }

    return {
        total: details.length,
        ok: details.filter((item) => item.ok).length,
        failed: details.filter((item) => !item.ok).length,
        details,
    };
}

export async function restoreStoreSnapshots(snapshots: any = {}, options: any = {}): Promise<any> {
    const items = resolveKeys(options.keys);
    const source = snapshots && typeof snapshots === 'object' && !Array.isArray(snapshots) ? snapshots : {};
    const details: any[] = [];
    const mutated: Array<{ key: string; store: any; previousState: any }> = [];
    let rolledBack = false;
    let rollbackError = '';

    await flushSnapshotQueue();
    pauseSnapshotQueue();
    clearPendingSnapshotWrites(items.map((item) => item.key));

    try {
        for (const { key, store } of items) {
            if (!Object.prototype.hasOwnProperty.call(source, key)) {
                details.push({ key, restored: false, reason: 'snapshot-missing' });
                continue;
            }

            if (typeof store?.importState !== 'function') {
                details.push({ key, restored: false, reason: 'importState-not-implemented' });
                continue;
            }

            const previousState = typeof store?.exportState === 'function'
                ? safeClone(store.exportState())
                : null;

            try {
                store.importState(source[key]);
                mutated.push({ key, store, previousState });

                if (typeof store?._save === 'function') {
                    await store._save();
                }
                if (typeof store?.exportState === 'function') {
                    const syncResult = await writeStoreSnapshotNow(key, store.exportState(), { redact: false });
                    if (syncResult && syncResult.success === false && !syncResult.skipped) {
                        throw new Error(`Snapshot sync failed for ${key}`);
                    }
                }

                details.push({ key, restored: true, reason: 'ok' });
            } catch (error: any) {
                rollbackError = String(error?.message || error);
                details.push({
                    key,
                    restored: false,
                    reason: rollbackError,
                });
                rolledBack = true;
                break;
            }
        }

        if (rolledBack) {
            for (let i = mutated.length - 1; i >= 0; i--) {
                const entry = mutated[i];
                if (entry.previousState === null || typeof entry.store?.importState !== 'function') continue;
                try {
                    entry.store.importState(entry.previousState);
                    if (typeof entry.store?._save === 'function') {
                        await entry.store._save();
                    }
                    if (typeof entry.store?.exportState === 'function') {
                        await writeStoreSnapshotNow(entry.key, entry.store.exportState(), { redact: false });
                    }
                } catch (rbErr: any) {
                    console.error(`[StoreRegistry] Rollback failed for ${entry.key}:`, rbErr?.message || rbErr);
                }
            }
            for (const entry of details) {
                if (entry.restored) {
                    entry.restored = false;
                    entry.reason = 'rolled-back';
                }
            }
        }
    } finally {
        resumeSnapshotQueue();
    }

    return {
        total: details.length,
        restored: details.filter((item) => item.restored).length,
        failed: details.filter((item) => !item.restored).length,
        rolledBack,
        ...(rollbackError ? { error: rollbackError } : {}),
        details,
    };
}
