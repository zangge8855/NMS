/**
 * Notification System — 通知分发系统
 *
 * 支持：
 * - in-app: 通过 WebSocket 推送到前端
 * - email: 使用现有 SMTP 邮件工具发送告警（需开启 alerts.emailEnabled 并配置收件人）
 * - webhook: 兼容单目标 Webhook 与多目标路由列表（支持 Bark / Discord / Feishu / WeCom / Slack / DingTalk / Custom）
 * - Quiet Hours（静默时段）与严重级别/事件路由过滤
 * - 去重冷却窗口（避免同类告警刷屏）
 * - 持久化 in-memory 未读通知列表
 */

import crypto from 'crypto';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import config from '../config.js';
import telegramAlertService from './telegramAlertService.js';
import { saveObjectAtomic } from '../store/fileUtils.js';
import { mirrorStoreSnapshot } from '../store/dbMirror.js';
import systemSettingsStore from '../store/systemSettingsStore.js';
import { sendWebhookAlert } from './alertWebhookService.js';
import { getEmailStatus, sendOperationalNoticeEmail } from './mailer.js';

export const SEVERITY = {
    INFO: 'info',
    WARNING: 'warning',
    CRITICAL: 'critical',
} as const;

export type SeverityType = (typeof SEVERITY)[keyof typeof SEVERITY];

const SEVERITY_RANK: Record<string, number> = {
    info: 0,
    warning: 1,
    critical: 2,
};

const DEDUP_WINDOW_MS = 5 * 60 * 1000; // 5分钟内同类告警去重
const MAX_NOTIFICATIONS = 200; // 内存中最多保留条数
const NOTIFICATIONS_FILE = path.join(config.dataDir, 'notifications.json');

function startBackgroundInterval(fn: () => void, delayMs: number): NodeJS.Timeout {
    const timer = setInterval(fn, delayMs);
    if (typeof timer?.unref === 'function') {
        timer.unref();
    }
    return timer;
}

function startBackgroundTimeout(fn: () => void, delayMs: number): NodeJS.Timeout {
    const timer = setTimeout(fn, delayMs);
    if (typeof timer?.unref === 'function') {
        timer.unref();
    }
    return timer;
}

function parseHhMmToMinutes(value: unknown, fallbackMinutes: number): number {
    const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return fallbackMinutes;
    const h = Number.parseInt(match[1], 10);
    const m = Number.parseInt(match[2], 10);
    if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
        return fallbackMinutes;
    }
    return h * 60 + m;
}

/**
 * Checks whether `now` falls inside the configured quiet hours window (supports overnight wrap such as 23:00 -> 07:00).
 */
export function isWithinQuietHours(
    alertsCfg: {
        quietHoursEnabled?: boolean;
        quietHoursStart?: string;
        quietHoursEnd?: string;
        quietHoursTimezone?: string;
    } | null | undefined,
    now: Date = new Date()
): boolean {
    if (!alertsCfg || alertsCfg.quietHoursEnabled !== true) {
        return false;
    }
    const startMin = parseHhMmToMinutes(alertsCfg.quietHoursStart, 23 * 60);
    const endMin = parseHhMmToMinutes(alertsCfg.quietHoursEnd, 7 * 60);
    if (startMin === endMin) return false;

    const tz = String(alertsCfg.quietHoursTimezone || 'Asia/Shanghai').trim() || 'Asia/Shanghai';
    let currentMinutes = now.getHours() * 60 + now.getMinutes();
    try {
        const formatter = new Intl.DateTimeFormat('en-GB', {
            timeZone: tz,
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        });
        const parts = formatter.formatToParts(now);
        const hPart = parts.find((p) => p.type === 'hour')?.value;
        const mPart = parts.find((p) => p.type === 'minute')?.value;
        const h = Number.parseInt(String(hPart || ''), 10);
        const m = Number.parseInt(String(mPart || ''), 10);
        if (Number.isInteger(h) && Number.isInteger(m)) {
            currentMinutes = (h % 24) * 60 + m;
        }
    } catch {
        // Fallback to local clock if timezone is invalid
    }

    if (startMin < endMin) {
        return currentMinutes >= startMin && currentMinutes < endMin;
    }
    // Overnight wrap (e.g. 23:00 -> 07:00)
    return currentMinutes >= startMin || currentMinutes < endMin;
}

function matchesNotificationEvents(notificationType: string, eventsConfig: any): boolean {
    const type = String(notificationType || '').toLowerCase();
    const isOffline = type.includes('offline') || type.includes('node') || type.includes('server_health');
    const isTraffic = type.includes('traffic');
    const isCert = type.includes('cert');
    const events = eventsConfig && typeof eventsConfig === 'object' ? eventsConfig : {};
    const eventValues = Object.values(events);
    const allEventsDisabled = eventValues.length > 0 && eventValues.every((value) => value === false);
    if (allEventsDisabled) return false;
    return (
        (isOffline && events.nodeOffline !== false)
        || (isTraffic && events.trafficAlert !== false)
        || (isCert && events.certExpiring !== false)
        || (!isOffline && !isTraffic && !isCert)
    );
}

function meetsMinSeverity(severity: string, minSeverity: string): boolean {
    const actual = SEVERITY_RANK[String(severity || 'info').toLowerCase()] ?? 0;
    const required = SEVERITY_RANK[String(minSeverity || 'info').toLowerCase()] ?? 0;
    return actual >= required;
}

export interface NotificationItem {
    id: string;
    type: string;
    severity: SeverityType;
    title: string;
    body: string;
    meta: any;
    createdAt: string;
    readAt: string | null;
}

export interface NotifyOptions {
    type: string;
    severity?: SeverityType;
    title: string;
    body: string;
    meta?: any;
    dedupKey?: string;
}

export interface WebhookDeliveryStatus {
    lastSuccessAt: string | null;
    lastFailureAt: string | null;
    lastError: string;
    consecutiveFailures: number;
}

function createEmptyDeliveryStatus(): WebhookDeliveryStatus {
    return {
        lastSuccessAt: null,
        lastFailureAt: null,
        lastError: '',
        consecutiveFailures: 0,
    };
}

class NotificationService extends EventEmitter {
    notifications: NotificationItem[];
    dedupCache: Map<string, number>;
    _savePending: boolean;
    _saveTimer: NodeJS.Timeout | null;
    webhookDeliveryStatus: WebhookDeliveryStatus;
    emailDeliveryStatus: WebhookDeliveryStatus;
    destinationDeliveryStatus: Map<string, WebhookDeliveryStatus & { name?: string; channel?: string }>;
    lastQuietSuppressedAt: string | null;
    _dispatchHooks: {
        sendWebhookAlert?: typeof sendWebhookAlert;
        sendOperationalNoticeEmail?: typeof sendOperationalNoticeEmail;
        getEmailStatus?: typeof getEmailStatus;
        now?: () => Date;
    };

    constructor() {
        super();
        this.notifications = this._load();
        this.dedupCache = new Map();
        this._savePending = false;
        this._saveTimer = null;
        this.webhookDeliveryStatus = createEmptyDeliveryStatus();
        this.emailDeliveryStatus = createEmptyDeliveryStatus();
        this.destinationDeliveryStatus = new Map();
        this.lastQuietSuppressedAt = null;
        this._dispatchHooks = {};
    }

    setDispatchHooksForTest(hooks: {
        sendWebhookAlert?: typeof sendWebhookAlert;
        sendOperationalNoticeEmail?: typeof sendOperationalNoticeEmail;
        getEmailStatus?: typeof getEmailStatus;
        now?: () => Date;
    } = {}): void {
        this._dispatchHooks = { ...hooks };
    }

    getWebhookDeliveryStatus(): WebhookDeliveryStatus {
        return { ...this.webhookDeliveryStatus };
    }

    getAlertDeliveryStatus() {
        const alertsCfg = systemSettingsStore.getAlerts();
        const destinations: Record<string, WebhookDeliveryStatus & { name?: string; channel?: string }> = {};
        for (const [id, entry] of this.destinationDeliveryStatus.entries()) {
            destinations[id] = { ...entry };
        }
        return {
            legacyWebhook: { ...this.webhookDeliveryStatus },
            email: { ...this.emailDeliveryStatus },
            destinations,
            quietHoursActive: isWithinQuietHours(alertsCfg, this._dispatchHooks.now ? this._dispatchHooks.now() : new Date()),
            lastQuietSuppressedAt: this.lastQuietSuppressedAt,
        };
    }

    _load(): NotificationItem[] {
        if (!fs.existsSync(NOTIFICATIONS_FILE)) return [];
        try {
            const parsed = JSON.parse(fs.readFileSync(NOTIFICATIONS_FILE, 'utf8'));
            if (!Array.isArray(parsed)) {
                throw new Error('Data in notifications.json is not a JSON array');
            }
            return parsed;
        } catch (e: any) {
            console.error('CRITICAL: Failed to load notifications.json:', e.message);
            throw e;
        }
    }

    _scheduleSave(): void {
        if (this._savePending) return;
        this._savePending = true;
        this._saveTimer = startBackgroundTimeout(() => {
            this._saveTimer = null;
            this.flush();
        }, 2000);
    }

    flush(): void {
        if (this._saveTimer) {
            clearTimeout(this._saveTimer);
            this._saveTimer = null;
        }
        this._savePending = false;
        try {
            saveObjectAtomic(NOTIFICATIONS_FILE, this.notifications);
            mirrorStoreSnapshot('notifications', this.exportState());
        } catch (e: any) {
            console.error('Failed to save notifications.json:', e.message);
        }
    }

    _save(): void {
        this.flush();
    }

    exportState(): { notifications: NotificationItem[] } {
        return {
            notifications: JSON.parse(JSON.stringify(this.notifications || [])),
        };
    }

    importState(snapshot: any = {}): void {
        const list = Array.isArray(snapshot) ? snapshot : snapshot?.notifications;
        if (!Array.isArray(list)) {
            throw new Error('Invalid snapshot format for NotificationService: notifications array is missing');
        }
        this.notifications = JSON.parse(JSON.stringify(list)).slice(0, MAX_NOTIFICATIONS);
    }

    private _dispatchExternalChannels(notification: NotificationItem): void {
        const sendWebhookFn = this._dispatchHooks.sendWebhookAlert || sendWebhookAlert;
        const sendEmailFn = this._dispatchHooks.sendOperationalNoticeEmail || sendOperationalNoticeEmail;
        const getEmailStatusFn = this._dispatchHooks.getEmailStatus || getEmailStatus;
        const nowDate = this._dispatchHooks.now ? this._dispatchHooks.now() : new Date();

        const alertsCfg = systemSettingsStore.getAlerts();
        if (isWithinQuietHours(alertsCfg, nowDate)) {
            this.lastQuietSuppressedAt = nowDate.toISOString();
            return;
        }

        const webhookPayload = {
            title: notification.title,
            message: notification.body,
            level: notification.severity === 'critical' ? 'error' : (notification.severity === 'warning' ? 'warning' : 'info'),
            event: notification.type,
            timestamp: notification.createdAt,
            extra: notification.meta,
        };

        // 1. Legacy single webhook channel (backward compatibility)
        try {
            const webhookConfig = systemSettingsStore.getWebhook();
            if (webhookConfig?.enabled === true && (webhookConfig.url || webhookConfig.barkKey)) {
                if (matchesNotificationEvents(notification.type, webhookConfig.events)) {
                    void sendWebhookFn(webhookConfig, webhookPayload).then(() => {
                        this.webhookDeliveryStatus = {
                            lastSuccessAt: new Date().toISOString(),
                            lastFailureAt: this.webhookDeliveryStatus.lastFailureAt,
                            lastError: '',
                            consecutiveFailures: 0,
                        };
                    }).catch((err: any) => {
                        const errMsg = String(err?.message || err || 'Webhook delivery failed');
                        this.webhookDeliveryStatus = {
                            lastSuccessAt: this.webhookDeliveryStatus.lastSuccessAt,
                            lastFailureAt: new Date().toISOString(),
                            lastError: errMsg,
                            consecutiveFailures: (this.webhookDeliveryStatus.consecutiveFailures || 0) + 1,
                        };
                        console.warn(`[NotificationService] Webhook delivery failed: ${errMsg}`);
                    });
                }
            }
        } catch (err: any) {
            const errMsg = String(err?.message || err || 'Webhook dispatch setup failed');
            this.webhookDeliveryStatus = {
                lastSuccessAt: this.webhookDeliveryStatus.lastSuccessAt,
                lastFailureAt: new Date().toISOString(),
                lastError: errMsg,
                consecutiveFailures: (this.webhookDeliveryStatus.consecutiveFailures || 0) + 1,
            };
            console.warn(`[NotificationService] Webhook dispatch error: ${errMsg}`);
        }

        // 2. Multi-destination alert channels (Slack, DingTalk, Discord, Feishu, WeCom, Bark, Custom)
        try {
            const destinations = Array.isArray(alertsCfg?.destinations) ? alertsCfg.destinations : [];
            for (const dest of destinations) {
                if (!dest || dest.enabled === false) continue;
                if (!dest.url && !dest.barkKey) continue;
                if (!meetsMinSeverity(notification.severity, dest.minSeverity || 'warning')) continue;
                if (!matchesNotificationEvents(notification.type, dest.events)) continue;

                const destId = String(dest.id || `${dest.channel}:${dest.name || 'default'}`);
                const prev = this.destinationDeliveryStatus.get(destId) || {
                    ...createEmptyDeliveryStatus(),
                    name: String(dest.name || dest.channel || destId),
                    channel: String(dest.channel || 'custom'),
                };
                void sendWebhookFn(dest, webhookPayload).then(() => {
                    this.destinationDeliveryStatus.set(destId, {
                        ...prev,
                        name: String(dest.name || dest.channel || destId),
                        channel: String(dest.channel || 'custom'),
                        lastSuccessAt: new Date().toISOString(),
                        lastError: '',
                        consecutiveFailures: 0,
                    });
                }).catch((err: any) => {
                    const errMsg = String(err?.message || err || 'Alert destination failed');
                    this.destinationDeliveryStatus.set(destId, {
                        ...prev,
                        name: String(dest.name || dest.channel || destId),
                        channel: String(dest.channel || 'custom'),
                        lastFailureAt: new Date().toISOString(),
                        lastError: errMsg,
                        consecutiveFailures: (prev.consecutiveFailures || 0) + 1,
                    });
                    console.warn(`[NotificationService] Alert destination "${destId}" failed: ${errMsg}`);
                });
            }
        } catch (err: any) {
            console.warn(`[NotificationService] Multi-destination alert dispatch error: ${err?.message || err}`);
        }

        // 3. SMTP Email alerts
        try {
            const recipients = Array.isArray(alertsCfg?.emailRecipients)
                ? alertsCfg.emailRecipients.map((r: any) => String(r || '').trim()).filter(Boolean)
                : [];
            if (alertsCfg?.emailEnabled === true && recipients.length > 0 && getEmailStatusFn()?.configured) {
                const locale = systemSettingsStore.getTelegram()?.locale === 'en-US' ? 'en-US' : 'zh-CN';
                const severityLabel = notification.severity.toUpperCase();
                const subject = `[NMS ${severityLabel}] ${notification.title}`;
                void Promise.allSettled(
                    recipients.map((toEmail: string) =>
                        sendEmailFn(toEmail, {
                            subject,
                            message: `${notification.body}\n\nEvent: ${notification.type}\nTime: ${notification.createdAt}`,
                            locale,
                        })
                    )
                ).then((results) => {
                    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
                    if (failed.length === 0) {
                        this.emailDeliveryStatus = {
                            lastSuccessAt: new Date().toISOString(),
                            lastFailureAt: this.emailDeliveryStatus.lastFailureAt,
                            lastError: '',
                            consecutiveFailures: 0,
                        };
                    } else {
                        const errMsg = String(failed[0]?.reason?.message || failed[0]?.reason || 'SMTP alert delivery failed');
                        this.emailDeliveryStatus = {
                            lastSuccessAt: failed.length < results.length ? new Date().toISOString() : this.emailDeliveryStatus.lastSuccessAt,
                            lastFailureAt: new Date().toISOString(),
                            lastError: errMsg,
                            consecutiveFailures: (this.emailDeliveryStatus.consecutiveFailures || 0) + 1,
                        };
                        console.warn(`[NotificationService] SMTP alert email failed (${failed.length}/${results.length}): ${errMsg}`);
                    }
                });
            }
        } catch (err: any) {
            const errMsg = String(err?.message || err || 'SMTP alert dispatch failed');
            this.emailDeliveryStatus = {
                lastSuccessAt: this.emailDeliveryStatus.lastSuccessAt,
                lastFailureAt: new Date().toISOString(),
                lastError: errMsg,
                consecutiveFailures: (this.emailDeliveryStatus.consecutiveFailures || 0) + 1,
            };
            console.warn(`[NotificationService] SMTP alert setup error: ${errMsg}`);
        }
    }

    /**
     * 发送通知
     */
    notify({ type, severity = SEVERITY.INFO, title, body, meta = {}, dedupKey }: NotifyOptions): NotificationItem | null {
        const key = dedupKey || `${type}:${title}`;
        const lastNotified = this.dedupCache.get(key);
        const createdAt = new Date().toISOString();
        const occurrence = {
            type,
            severity,
            title,
            body,
            meta,
            dedupKey: key,
            dedupWindowMs: DEDUP_WINDOW_MS,
            createdAt,
        };
        if (lastNotified && Date.now() - lastNotified < DEDUP_WINDOW_MS) {
            void (telegramAlertService as any).noteNotificationOccurrence?.({
                ...occurrence,
                suppressed: true,
            });
            return null; // 冷却期内，跳过
        }

        this.dedupCache.set(key, Date.now());

        const notification: NotificationItem = {
            id: crypto.randomUUID(),
            type: String(type || 'system'),
            severity: (Object.values(SEVERITY) as string[]).includes(severity) ? severity : SEVERITY.INFO,
            title: String(title || ''),
            body: String(body || ''),
            meta,
            createdAt,
            readAt: null,
        };

        this.notifications.unshift(notification);
        if (this.notifications.length > MAX_NOTIFICATIONS) {
            this.notifications.length = MAX_NOTIFICATIONS;
        }

        // 触发事件，让 WebSocket 层监听并广播
        this.emit('notification', notification);
        void (telegramAlertService as any).noteNotificationOccurrence?.({
            ...notification,
            dedupKey: key,
            dedupWindowMs: DEDUP_WINDOW_MS,
            suppressed: false,
        });
        void (telegramAlertService as any).notifyNotification?.(notification);

        this._dispatchExternalChannels(notification);

        this._scheduleSave();
        return notification;
    }

    /**
     * 获取未读通知列表
     */
    getUnread(limit: number = 50): NotificationItem[] {
        return this.notifications
            .filter(n => !n.readAt)
            .slice(0, limit);
    }

    /**
     * 获取所有通知
     */
    getAll({ limit = 50, offset = 0 }: { limit?: number; offset?: number } = {}): { total: number; items: NotificationItem[] } {
        return {
            total: this.notifications.length,
            items: this.notifications.slice(offset, offset + limit),
        };
    }

    /**
     * 标记单条已读
     */
    markRead(id: string): boolean {
        const n = this.notifications.find(item => item.id === id);
        if (!n) return false;
        n.readAt = new Date().toISOString();
        this._scheduleSave();
        return true;
    }

    /**
     * 标记全部已读
     */
    markAllRead(): number {
        const now = new Date().toISOString();
        for (const n of this.notifications) {
            if (!n.readAt) n.readAt = now;
        }
        this._scheduleSave();
        return this.notifications.length;
    }

    /**
     * 未读数量
     */
    unreadCount(): number {
        return this.notifications.filter(n => !n.readAt).length;
    }

    /**
     * 清空去重缓存（用于测试/重置）
     */
    clearDedupCache(): void {
        this.dedupCache.clear();
    }
}

const notificationService = new NotificationService();

// 定期清理过期去重缓存条目（避免内存泄漏）
startBackgroundInterval(() => {
    const cutoff = Date.now() - DEDUP_WINDOW_MS * 2;
    for (const [key, ts] of notificationService.dedupCache.entries()) {
        if (ts < cutoff) notificationService.dedupCache.delete(key);
    }
}, 10 * 60 * 1000);

export default notificationService;
