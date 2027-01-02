import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import config from '../config.js';
import { mirrorStoreSnapshot } from './dbMirror.js';
import { saveObjectAtomic } from './fileUtils.js';

const LIFECYCLE_STATE_FILE = path.join(config.dataDir, 'lifecycle_state.json');
const MAX_PENDING_ACTIONS = 2000;
const MAX_RUN_HISTORY = 30;
const DEFAULT_MAX_ATTEMPTS = 24;

export type AutoSuspendReason = 'expired' | 'quota_exhausted';
export type PendingLifecycleActionType = 'reset_traffic' | 'disable_client' | 'enable_client';

export interface UserLifecycleState {
    email: string;
    lastResetPeriodKey: string;
    lastResetAt: string;
    autoSuspendedReason: AutoSuspendReason | null;
    autoSuspendedAt: string;
    lastEvaluatedAt: string;
}

export interface PendingNodeLifecycleAction {
    id: string;
    serverId: string;
    serverName: string;
    email: string;
    action: PendingLifecycleActionType;
    reason: string;
    periodKey: string;
    attempts: number;
    maxAttempts: number;
    lastError: string;
    createdAt: string;
    updatedAt: string;
}

export interface LifecycleRunSummary {
    runAt: string;
    dryRun: boolean;
    trigger: 'scheduler' | 'manual' | 'recovery';
    evaluatedUsers: number;
    resets: number;
    disabledExpired: number;
    disabledQuota: number;
    restored: number;
    pendingQueued: number;
    replayedSucceeded: number;
    replayedFailed: number;
}

interface LifecycleStateData {
    users: Record<string, UserLifecycleState>;
    pendingNodeActions: PendingNodeLifecycleAction[];
    lastRunSummary: LifecycleRunSummary | null;
    runHistory: LifecycleRunSummary[];
    updatedAt: string;
}

function normalizeEmail(value: unknown): string {
    return String(value || '').trim().toLowerCase();
}

function normalizeText(value: unknown): string {
    return String(value || '').trim();
}

function normalizeAutoSuspendReason(value: unknown): AutoSuspendReason | null {
    const raw = normalizeText(value).toLowerCase();
    if (raw === 'expired' || raw === 'quota_exhausted') return raw;
    return null;
}

function normalizeActionType(value: unknown): PendingLifecycleActionType | null {
    const raw = normalizeText(value).toLowerCase();
    if (raw === 'reset_traffic' || raw === 'disable_client' || raw === 'enable_client') {
        return raw;
    }
    return null;
}

function actionGroupOf(action: PendingLifecycleActionType): 'reset' | 'toggle' {
    return action === 'reset_traffic' ? 'reset' : 'toggle';
}

function normalizeUserState(emailKey: string, raw: any = {}): UserLifecycleState {
    const email = normalizeEmail(raw?.email || emailKey);
    return {
        email,
        lastResetPeriodKey: normalizeText(raw?.lastResetPeriodKey),
        lastResetAt: normalizeText(raw?.lastResetAt),
        autoSuspendedReason: normalizeAutoSuspendReason(raw?.autoSuspendedReason),
        autoSuspendedAt: normalizeText(raw?.autoSuspendedAt),
        lastEvaluatedAt: normalizeText(raw?.lastEvaluatedAt),
    };
}

function normalizePendingAction(raw: any = {}): PendingNodeLifecycleAction | null {
    const serverId = normalizeText(raw?.serverId);
    const email = normalizeEmail(raw?.email);
    const action = normalizeActionType(raw?.action);
    if (!serverId || !email || !action) return null;

    const now = new Date().toISOString();
    const attempts = Math.max(0, Math.floor(Number(raw?.attempts) || 0));
    const maxAttempts = Math.max(1, Math.min(100, Math.floor(Number(raw?.maxAttempts) || DEFAULT_MAX_ATTEMPTS)));
    return {
        id: normalizeText(raw?.id) || crypto.randomUUID(),
        serverId,
        serverName: normalizeText(raw?.serverName),
        email,
        action,
        reason: normalizeText(raw?.reason),
        periodKey: normalizeText(raw?.periodKey),
        attempts,
        maxAttempts,
        lastError: normalizeText(raw?.lastError).slice(0, 500),
        createdAt: normalizeText(raw?.createdAt) || now,
        updatedAt: normalizeText(raw?.updatedAt) || now,
    };
}

function normalizeRunSummary(raw: any): LifecycleRunSummary | null {
    if (!raw || typeof raw !== 'object') return null;
    const triggerRaw = normalizeText(raw.trigger).toLowerCase();
    const trigger: LifecycleRunSummary['trigger'] =
        triggerRaw === 'manual' || triggerRaw === 'recovery' ? triggerRaw : 'scheduler';
    return {
        runAt: normalizeText(raw.runAt) || new Date().toISOString(),
        dryRun: raw.dryRun === true,
        trigger,
        evaluatedUsers: Math.max(0, Math.floor(Number(raw.evaluatedUsers) || 0)),
        resets: Math.max(0, Math.floor(Number(raw.resets) || 0)),
        disabledExpired: Math.max(0, Math.floor(Number(raw.disabledExpired) || 0)),
        disabledQuota: Math.max(0, Math.floor(Number(raw.disabledQuota) || 0)),
        restored: Math.max(0, Math.floor(Number(raw.restored) || 0)),
        pendingQueued: Math.max(0, Math.floor(Number(raw.pendingQueued) || 0)),
        replayedSucceeded: Math.max(0, Math.floor(Number(raw.replayedSucceeded) || 0)),
        replayedFailed: Math.max(0, Math.floor(Number(raw.replayedFailed) || 0)),
    };
}

function emptyState(): LifecycleStateData {
    return {
        users: {},
        pendingNodeActions: [],
        lastRunSummary: null,
        runHistory: [],
        updatedAt: new Date().toISOString(),
    };
}

class LifecycleStateStore {
    state: LifecycleStateData;

    constructor() {
        this._ensureDataDir();
        this.state = this._load();
    }

    _ensureDataDir(): void {
        if (!fs.existsSync(config.dataDir)) {
            fs.mkdirSync(config.dataDir, { recursive: true });
        }
    }

    _normalizeState(raw: any = {}): LifecycleStateData {
        const users: Record<string, UserLifecycleState> = {};
        const rawUsers = raw?.users && typeof raw.users === 'object' && !Array.isArray(raw.users) ? raw.users : {};
        Object.entries(rawUsers).forEach(([key, value]) => {
            const normalized = normalizeUserState(key, value);
            if (normalized.email) {
                users[normalized.email] = normalized;
            }
        });

        const rawPending = Array.isArray(raw?.pendingNodeActions) ? raw.pendingNodeActions : [];
        const pendingNodeActions: PendingNodeLifecycleAction[] = [];
        rawPending.forEach((item: any) => {
            const normalized = normalizePendingAction(item);
            if (normalized) pendingNodeActions.push(normalized);
        });

        const rawHistory = Array.isArray(raw?.runHistory) ? raw.runHistory : [];
        const runHistory = rawHistory
            .map((item: any) => normalizeRunSummary(item))
            .filter((item: LifecycleRunSummary | null): item is LifecycleRunSummary => item !== null)
            .slice(0, MAX_RUN_HISTORY);

        const lastRunSummary = normalizeRunSummary(raw?.lastRunSummary) || runHistory[0] || null;
        return {
            users,
            pendingNodeActions: pendingNodeActions.slice(-MAX_PENDING_ACTIONS),
            lastRunSummary,
            runHistory,
            updatedAt: normalizeText(raw?.updatedAt) || new Date().toISOString(),
        };
    }

    _load(): LifecycleStateData {
        if (!fs.existsSync(LIFECYCLE_STATE_FILE)) return emptyState();
        try {
            const parsed = JSON.parse(fs.readFileSync(LIFECYCLE_STATE_FILE, 'utf8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return emptyState();
            }
            return this._normalizeState(parsed);
        } catch (error: any) {
            console.error('Failed to load lifecycle_state.json:', error?.message || error);
            return emptyState();
        }
    }

    _save(): void {
        this.state.updatedAt = new Date().toISOString();
        saveObjectAtomic(LIFECYCLE_STATE_FILE, this.state, { compact: true });
        mirrorStoreSnapshot('lifecycle_state', this.exportState());
    }

    getUserState(email: string): UserLifecycleState {
        const key = normalizeEmail(email);
        if (!key || !this.state.users[key]) {
            return normalizeUserState(key, {});
        }
        return { ...this.state.users[key] };
    }

    getAllUserStates(): Record<string, UserLifecycleState> {
        const out: Record<string, UserLifecycleState> = {};
        Object.entries(this.state.users).forEach(([key, value]) => {
            out[key] = { ...value };
        });
        return out;
    }

    setUserState(email: string, patch: Partial<UserLifecycleState>): UserLifecycleState {
        const key = normalizeEmail(email);
        if (!key) throw new Error('email is required');
        const current = this.getUserState(key);
        const next = normalizeUserState(key, {
            ...current,
            ...patch,
            email: key,
            lastEvaluatedAt: patch.lastEvaluatedAt ?? new Date().toISOString(),
        });
        this.state.users[key] = next;
        this._save();
        return { ...next };
    }

    clearAutoSuspension(email: string): UserLifecycleState {
        return this.setUserState(email, {
            autoSuspendedReason: null,
            autoSuspendedAt: '',
        });
    }

    removeUserState(email: string): boolean {
        const key = normalizeEmail(email);
        if (!key) return false;
        const hadUser = Object.prototype.hasOwnProperty.call(this.state.users, key);
        if (hadUser) {
            delete this.state.users[key];
        }
        const beforePending = this.state.pendingNodeActions.length;
        this.state.pendingNodeActions = this.state.pendingNodeActions.filter((item) => item.email !== key);
        const removedPending = this.state.pendingNodeActions.length !== beforePending;
        if (hadUser || removedPending) {
            this._save();
            return true;
        }
        return false;
    }

    enqueuePendingAction(input: {
        serverId: string;
        serverName?: string;
        email: string;
        action: PendingLifecycleActionType;
        reason?: string;
        periodKey?: string;
        lastError?: string;
        maxAttempts?: number;
    }): PendingNodeLifecycleAction {
        const serverId = normalizeText(input.serverId);
        const email = normalizeEmail(input.email);
        const action = normalizeActionType(input.action);
        if (!serverId || !email || !action) {
            throw new Error('serverId, email, and valid action are required');
        }

        const now = new Date().toISOString();
        const group = actionGroupOf(action);
        const existingIndex = this.state.pendingNodeActions.findIndex((item) => (
            item.serverId === serverId
            && item.email === email
            && actionGroupOf(item.action) === group
            && (group !== 'reset' || item.periodKey === normalizeText(input.periodKey))
        ));

        if (existingIndex >= 0) {
            const existing = this.state.pendingNodeActions[existingIndex];
            const updated: PendingNodeLifecycleAction = {
                ...existing,
                serverName: normalizeText(input.serverName) || existing.serverName,
                action,
                reason: normalizeText(input.reason) || existing.reason,
                periodKey: normalizeText(input.periodKey) || existing.periodKey,
                attempts: existing.attempts + 1,
                lastError: normalizeText(input.lastError).slice(0, 500) || existing.lastError,
                updatedAt: now,
            };
            this.state.pendingNodeActions[existingIndex] = updated;
            this._save();
            return { ...updated };
        }

        const created = normalizePendingAction({
            serverId,
            serverName: input.serverName || '',
            email,
            action,
            reason: input.reason || '',
            periodKey: input.periodKey || '',
            attempts: 1,
            maxAttempts: input.maxAttempts || DEFAULT_MAX_ATTEMPTS,
            lastError: input.lastError || '',
            createdAt: now,
            updatedAt: now,
        })!;
        this.state.pendingNodeActions.push(created);
        if (this.state.pendingNodeActions.length > MAX_PENDING_ACTIONS) {
            this.state.pendingNodeActions = this.state.pendingNodeActions.slice(-MAX_PENDING_ACTIONS);
        }
        this._save();
        return { ...created };
    }

    listPendingActions(filter: { serverId?: string; email?: string } = {}): PendingNodeLifecycleAction[] {
        const serverId = normalizeText(filter.serverId);
        const email = normalizeEmail(filter.email);
        return this.state.pendingNodeActions
            .filter((item) => (
                (!serverId || item.serverId === serverId)
                && (!email || item.email === email)
            ))
            .map((item) => ({ ...item }));
    }

    markPendingAttempt(id: string, lastError: string): PendingNodeLifecycleAction | null {
        const normalizedId = normalizeText(id);
        const idx = this.state.pendingNodeActions.findIndex((item) => item.id === normalizedId);
        if (idx === -1) return null;
        const current = this.state.pendingNodeActions[idx];
        const next: PendingNodeLifecycleAction = {
            ...current,
            attempts: current.attempts + 1,
            lastError: normalizeText(lastError).slice(0, 500),
            updatedAt: new Date().toISOString(),
        };
        this.state.pendingNodeActions[idx] = next;
        this._save();
        return { ...next };
    }

    removePendingAction(id: string): boolean {
        const normalizedId = normalizeText(id);
        const before = this.state.pendingNodeActions.length;
        this.state.pendingNodeActions = this.state.pendingNodeActions.filter((item) => item.id !== normalizedId);
        if (this.state.pendingNodeActions.length === before) return false;
        this._save();
        return true;
    }

    recordRunSummary(summary: LifecycleRunSummary): LifecycleRunSummary {
        const normalized = normalizeRunSummary(summary)!;
        this.state.lastRunSummary = normalized;
        this.state.runHistory = [normalized, ...this.state.runHistory].slice(0, MAX_RUN_HISTORY);
        this._save();
        return { ...normalized };
    }

    getLastRunSummary(): LifecycleRunSummary | null {
        return this.state.lastRunSummary ? { ...this.state.lastRunSummary } : null;
    }

    getRunHistory(limit = 10): LifecycleRunSummary[] {
        const cap = Math.max(1, Math.min(MAX_RUN_HISTORY, Math.floor(Number(limit) || 10)));
        return this.state.runHistory.slice(0, cap).map((item) => ({ ...item }));
    }

    exportState(): LifecycleStateData {
        return JSON.parse(JSON.stringify(this.state));
    }

    importState(snapshot: any): void {
        this.state = this._normalizeState(snapshot || {});
    }

    resetForTests(): void {
        this.state = emptyState();
        this._save();
    }
}

const lifecycleStateStore = new LifecycleStateStore();
export { LifecycleStateStore };
export default lifecycleStateStore;
