import systemSettingsStore from '../store/systemSettingsStore.js';
import {
    pruneLocalBackups,
    saveBackupArchiveLocally,
} from './systemBackup.js';

export interface BackupSchedulerStatus {
    running: boolean;
    enabled: boolean;
    scheduleTime: string;
    retentionCount: number;
    nextRunAt: string | null;
    lastRunAt: string | null;
    lastFilename: string;
    lastError: string;
    lastPrunedCount: number;
    lastOffsiteStatus: 'idle' | 'uploaded' | 'failed' | 'skipped';
    lastOffsiteError: string;
}

type OffsiteUploadHook = (archive: { filename: string; buffer: Buffer }) => Promise<{ uploaded: boolean; skipped?: boolean; error?: string }>;

function computeNextRunDelayMs(scheduleTime: string, now: Date = new Date()): { delayMs: number; nextRunAt: string } {
    const match = String(scheduleTime || '03:00').trim().match(/^(\d{1,2}):(\d{2})$/);
    const hour = match ? Math.min(23, Math.max(0, Number.parseInt(match[1], 10))) : 3;
    const minute = match ? Math.min(59, Math.max(0, Number.parseInt(match[2], 10))) : 0;

    const candidate = new Date(now.getTime());
    candidate.setHours(hour, minute, 0, 0);
    if (candidate.getTime() <= now.getTime() + 1000) {
        candidate.setDate(candidate.getDate() + 1);
    }
    return {
        delayMs: Math.max(1000, candidate.getTime() - now.getTime()),
        nextRunAt: candidate.toISOString(),
    };
}

export class BackupScheduler {
    private timer: NodeJS.Timeout | null = null;
    private running = false;
    private inFlight = false;
    private nextRunAt: string | null = null;
    private lastRunAt: string | null = null;
    private lastFilename = '';
    private lastError = '';
    private lastPrunedCount = 0;
    private lastOffsiteStatus: 'idle' | 'uploaded' | 'failed' | 'skipped' = 'idle';
    private lastOffsiteError = '';
    private offsiteHook: OffsiteUploadHook | null = null;
    private deps: any;

    constructor(deps: any = {}) {
        this.deps = deps;
    }

    setOffsiteUploadHook(hook: OffsiteUploadHook | null): void {
        this.offsiteHook = hook;
    }

    private _getBackupSettings() {
        const settingsStore = this.deps.systemSettingsStore || systemSettingsStore;
        return typeof settingsStore?.getBackup === 'function'
            ? settingsStore.getBackup()
            : {
                localScheduledEnabled: false,
                localScheduleTime: '03:00',
                localRetentionCount: 14,
            };
    }

    private _scheduleNext(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (!this.running) {
            this.nextRunAt = null;
            return;
        }
        const cfg = this._getBackupSettings();
        if (!cfg.localScheduledEnabled) {
            this.nextRunAt = null;
            return;
        }
        const { delayMs, nextRunAt } = computeNextRunDelayMs(cfg.localScheduleTime);
        this.nextRunAt = nextRunAt;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.runNow({ reason: 'scheduled' }).finally(() => {
                this._scheduleNext();
            });
        }, delayMs);
        if (typeof this.timer?.unref === 'function') {
            this.timer.unref();
        }
    }

    async runNow(options: { reason?: string; skipOffsite?: boolean } = {}): Promise<{
        filename: string;
        bytes: number;
        pruned: string[];
        offsiteStatus: 'idle' | 'uploaded' | 'failed' | 'skipped';
        offsiteError: string;
    }> {
        if (this.inFlight) {
            throw new Error('A scheduled backup run is already in progress');
        }
        this.inFlight = true;
        try {
            const cfg = this._getBackupSettings();
            const saveFn = this.deps.saveBackupArchiveLocally || saveBackupArchiveLocally;
            const pruneFn = this.deps.pruneLocalBackups || pruneLocalBackups;
            const saved = saveFn({}, this.deps.backupDeps || {});
            const pruned = pruneFn(cfg.localRetentionCount || 14, this.deps.backupDeps || {});

            this.lastRunAt = new Date().toISOString();
            this.lastFilename = saved.filename;
            this.lastError = '';
            this.lastPrunedCount = pruned.deleted.length;

            let offsiteStatus: 'idle' | 'uploaded' | 'failed' | 'skipped' = 'skipped';
            let offsiteError = '';
            if (!options.skipOffsite && this.offsiteHook && cfg.offsiteEnabled) {
                try {
                    const uploadRes = await this.offsiteHook({
                        filename: saved.filename,
                        buffer: saved.buffer,
                    });
                    if (uploadRes?.uploaded) {
                        offsiteStatus = 'uploaded';
                    } else if (uploadRes?.skipped) {
                        offsiteStatus = 'skipped';
                    } else {
                        offsiteStatus = 'failed';
                        offsiteError = uploadRes?.error || 'Offsite upload failed';
                    }
                } catch (err: any) {
                    offsiteStatus = 'failed';
                    offsiteError = String(err?.message || err || 'Offsite upload error');
                }
            }
            this.lastOffsiteStatus = offsiteStatus;
            this.lastOffsiteError = offsiteError;

            return {
                filename: saved.filename,
                bytes: saved.buffer.length,
                pruned: pruned.deleted,
                offsiteStatus,
                offsiteError,
            };
        } catch (err: any) {
            this.lastError = String(err?.message || err || 'Backup failed');
            throw err;
        } finally {
            this.inFlight = false;
        }
    }

    start(): void {
        if (this.running) return;
        this.running = true;
        this._scheduleNext();
    }

    stop(): void {
        this.running = false;
        this.nextRunAt = null;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    reloadSettings(): void {
        if (this.running) {
            this._scheduleNext();
        }
    }

    getStatus(): BackupSchedulerStatus {
        const cfg = this._getBackupSettings();
        return {
            running: this.running,
            enabled: cfg.localScheduledEnabled === true,
            scheduleTime: String(cfg.localScheduleTime || '03:00'),
            retentionCount: Number(cfg.localRetentionCount || 14),
            nextRunAt: this.nextRunAt,
            lastRunAt: this.lastRunAt,
            lastFilename: this.lastFilename,
            lastError: this.lastError,
            lastPrunedCount: this.lastPrunedCount,
            lastOffsiteStatus: this.lastOffsiteStatus,
            lastOffsiteError: this.lastOffsiteError,
        };
    }
}

const backupScheduler = new BackupScheduler();
export default backupScheduler;
