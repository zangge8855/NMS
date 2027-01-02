import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import config from '../config.js';
import { mirrorStoreSnapshot } from './dbMirror.js';
import { saveObjectAtomic } from './fileUtils.js';
import { KNOWN_PUBLIC_SECRETS } from '../lib/runtimeEnv.js';

const SETTINGS_FILE = path.join(config.dataDir, 'system_settings.json');

const ALLOWED_KEYS: Record<string, Set<string>> = {
    site: new Set([
        'accessPath',
        'camouflageEnabled',
        'camouflageTemplate',
        'camouflageTitle',
    ]),
    registration: new Set([
        'inviteOnlyEnabled',
    ]),
    security: new Set([
        'requireHighRiskConfirmation',
        'mediumRiskMinTargets',
        'highRiskMinTargets',
        'riskTokenTtlSeconds',
    ]),
    jobs: new Set([
        'retentionDays',
        'maxPageSize',
        'maxRecords',
        'maxConcurrency',
        'defaultConcurrency',
    ]),
    audit: new Set([
        'retentionDays',
        'maxPageSize',
    ]),
    subscription: new Set([
        'publicBaseUrl',
        'converterBaseUrl',
        'converterClashConfigUrl',
        'converterSingboxConfigUrl',
        'converterSurgeConfigUrl',
        'ruleSetMirrorPrefix',
    ]),
    auditIpGeo: new Set([
        'enabled',
        'provider',
        'endpoint',
        'timeoutMs',
        'cacheTtlSeconds',
    ]),
    telegram: new Set([
        'enabled',
        'botToken',
        'clearBotToken',
        'chatId',
        'allowedUserIds',
        'locale',
        'commandMenuEnabled',
        'opsDigestIntervalMinutes',
        'dailyDigestIntervalHours',
        'dailyBackupTime',
        'sendDailyBackup',
        'sendSystemStatus',
        'sendSecurityAudit',
        'sendEmergencyAlerts',
        'alertMutedUntil',
    ]),
    webhook: new Set([
        'enabled',
        'channel',
        'url',
        'barkKey',
        'clearBarkKey',
        'secret',
        'clearSecret',
        'events',
    ]),
    geofiles: new Set([
        'customSources',
    ]),
    automation: new Set([
        'lifecycleEnabled',
        'lifecycleDryRunOnly',
        'lifecycleIntervalMinutes',
        'lifecycleTimezone',
        'enableTrafficReset',
        'enableExpiryDisable',
        'enableQuotaDisable',
        'enableAutoRestore',
        'failoverEnabled',
        'failoverProbeIntervalSeconds',
        'failoverProbeTimeoutMs',
        'failoverFailureThreshold',
        'failoverCircuitBreakerRatio',
        'failoverHideMaintenanceNodes',
    ]),
    backup: new Set([
        'localScheduledEnabled',
        'localScheduleTime',
        'localRetentionCount',
        'offsiteEnabled',
        'offsiteProvider',
        'offsiteRetentionCount',
        's3Endpoint',
        's3Region',
        's3Bucket',
        's3Prefix',
        's3AccessKeyId',
        'clearS3AccessKeyId',
        's3SecretAccessKey',
        'clearS3SecretAccessKey',
        's3ForcePathStyle',
        'webdavUrl',
        'webdavUsername',
        'webdavPassword',
        'clearWebdavPassword',
        'webdavPrefix',
    ]),
    alerts: new Set([
        'emailEnabled',
        'emailRecipients',
        'quietHoursEnabled',
        'quietHoursStart',
        'quietHoursEnd',
        'quietHoursTimezone',
        'destinations',
    ]),
    metrics: new Set([
        'enabled',
        'bearerToken',
        'clearBearerToken',
        'allowLoopbackWithoutToken',
    ]),
};

const GEO_PROVIDERS = new Set<string>(['ip_api', 'ipip_myip']);
const WEBHOOK_CHANNELS = new Set<string>(['bark', 'discord', 'feishu', 'lark', 'wechat', 'wechatwork', 'slack', 'dingtalk', 'custom']);
const WEBHOOK_EVENT_KEYS = ['nodeOffline', 'trafficAlert', 'certExpiring'];
const CAMOUFLAGE_TEMPLATES = new Set<string>(['corporate', 'nginx', 'blog']);
const RESERVED_SITE_ACCESS_PATHS = [
    '/api',
    '/assets',
    '/ws',
    '/archive',
    '/about',
    '/section',
    '/stories',
    '/posts',
    '/guides',
    '/media',
    '/feed.xml',
    '/sitemap.xml',
    '/favicon.svg',
    '/favicon.ico',
    '/robots.txt',
];
const LEGACY_AUDIT_IP_GEO_PROVIDER = 'ipip_myip';
const LEGACY_AUDIT_IP_GEO_ENDPOINT = 'http://myip.ipip.net/?ip={ip}';
const DEFAULT_CAMOUFLAGE_TEMPLATE = 'corporate';
const DEFAULT_CAMOUFLAGE_TITLE = 'City Field Notes';
const LEGACY_TECH_CAMOUFLAGE_TITLE_PATTERN = /(?:edge\s+precision\s+systems|edge\s+precision|precision\s+systems|\bnms\b|\bv2ray\b|\bxray\b|\btrojan\b|\bshadowsocks\b|\bvmess\b|\bvless\b|\bclash\b|\bsing-box\b|\bgost\b|\bproxy\b|\bvpn\b|\bagent\b|\btunnel\b|\bgateway\b|\bdns\b|\bnode\b|\bserver\b|\bops\b|\bsupport\b|\bnetwork\b|\bpanel\b|\bsystem\b|\badmin\b|\bconsole\b|\bdashboard\b|\bsub\b|\bsubscription\b|\bsubscribe\b|\btoken\b|\binbound\b|\btelegram\b|\b3x-ui\b|\bx-ui\b|\baudit\b|订阅|节点|面板|代理|审计|入站|后台|运维|服务器|真实入口|访问路径)/i;
const DEFAULT_DAILY_BACKUP_TIME = '09:00';
const TELEGRAM_TOKEN_ENC_ALGO = 'aes-256-gcm';
const TELEGRAM_TOKEN_ENC_PREFIX = 'nms-tg:v1';
const CREDENTIAL_ENC_PREFIX = 'nms-cred:v1';
const WEBHOOK_MASKED_SENTINEL = '********';
const MODERN_AUDIT_IP_GEO_PROVIDER = GEO_PROVIDERS.has(String(config.audit?.ipGeo?.provider || '').trim().toLowerCase())
    ? String(config.audit?.ipGeo?.provider || '').trim().toLowerCase()
    : 'ip_api';
const MODERN_AUDIT_IP_GEO_ENDPOINT = String(
    config.audit?.ipGeo?.endpoint || 'http://ip-api.com/json/{ip}?fields=status,country,regionName,city&lang=zh-CN'
).trim() || 'http://ip-api.com/json/{ip}?fields=status,country,regionName,city&lang=zh-CN';

function normalizeId(value: unknown): string {
    return String(value || '').trim();
}

function compareInboundFallback(a: any, b: any): number {
    const portDiff = Number(a?.port || 0) - Number(b?.port || 0);
    if (portDiff !== 0) return portDiff;

    const remarkDiff = String(a?.remark || '').localeCompare(String(b?.remark || ''));
    if (remarkDiff !== 0) return remarkDiff;

    const protocolDiff = String(a?.protocol || '').localeCompare(String(b?.protocol || ''));
    if (protocolDiff !== 0) return protocolDiff;

    return normalizeId(a?.id).localeCompare(normalizeId(b?.id));
}

function sanitizeInboundRemark(value: unknown): string {
    return String(value ?? '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .trim()
        .slice(0, 120);
}

function normalizeInboundRemarksMap(input: unknown = {}): Record<string, Record<string, string>> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};

    const output: Record<string, Record<string, string>> = {};
    for (const [rawServerId, rawServerMap] of Object.entries(input)) {
        const serverId = normalizeId(rawServerId);
        if (!serverId || !rawServerMap || typeof rawServerMap !== 'object' || Array.isArray(rawServerMap)) continue;

        const nextServerMap: Record<string, string> = {};
        for (const [rawInboundId, rawRemark] of Object.entries(rawServerMap as Record<string, unknown>)) {
            const inboundId = normalizeId(rawInboundId);
            const cleanedRemark = sanitizeInboundRemark(rawRemark);
            if (!inboundId || !cleanedRemark) continue;
            nextServerMap[inboundId] = cleanedRemark;
        }

        if (Object.keys(nextServerMap).length > 0) {
            output[serverId] = nextServerMap;
        }
    }

    return output;
}

function normalizeInboundOrderMap(input: unknown = {}): Record<string, string[]> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};

    const output: Record<string, string[]> = {};
    for (const [rawServerId, rawInboundIds] of Object.entries(input)) {
        const serverId = normalizeId(rawServerId);
        if (!serverId || !Array.isArray(rawInboundIds)) continue;

        const inboundIds = Array.from(new Set(
            rawInboundIds
                .map((item) => normalizeId(item))
                .filter(Boolean)
        ));

        if (inboundIds.length > 0) {
            output[serverId] = inboundIds;
        }
    }

    return output;
}

function normalizeIdList(input: unknown = []): string[] {
    if (!Array.isArray(input)) return [];
    return Array.from(new Set(
        input
            .map((item) => normalizeId(item))
            .filter(Boolean)
    ));
}

function ensureDataDir(): void {
    if (!fs.existsSync(config.dataDir)) {
        fs.mkdirSync(config.dataDir, { recursive: true });
    }
}

function loadObjectDetailed(file: string): { value: any; error: Error | null } {
    try {
        if (!fs.existsSync(file)) {
            return {
                value: {},
                error: null,
            };
        }
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return {
                value: {},
                error: new Error(`Invalid settings format in ${path.basename(file)}: expected a JSON object`),
            };
        }
        return {
            value: parsed,
            error: null,
        };
    } catch (error: any) {
        return {
            value: {},
            error,
        };
    }
}

function safeClone<T = any>(value: T): T | null {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'boolean') return value;
    const text = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(text)) return true;
    if (['0', 'false', 'no', 'off'].includes(text)) return false;
    return fallback;
}

function normalizeInt(value: unknown, fallback: number, options: { min?: number; max?: number } = {}): number {
    const parsed = Number.parseInt(String(value), 10);
    let out = Number.isInteger(parsed) ? parsed : fallback;
    if (Number.isInteger(options.min)) out = Math.max(options.min!, out);
    if (Number.isInteger(options.max)) out = Math.min(options.max!, out);
    return out;
}

function normalizeSiteAccessPath(value: unknown, fallback: string = '/'): string {
    const fallbackValue = String(fallback || '/').trim() || '/';
    const text = String(value || '').trim();
    if (!text) return fallbackValue;
    if (/[\s?#]/.test(text)) return fallbackValue;

    const segments = text
        .split('/')
        .map((item) => item.trim())
        .filter(Boolean);

    if (segments.some((item) => item === '.' || item === '..')) {
        return fallbackValue;
    }

    return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

function isReservedSiteAccessPath(value: string = ''): boolean {
    return RESERVED_SITE_ACCESS_PATHS.some((prefix) => value === prefix || value.startsWith(`${prefix}/`));
}

function normalizeHttpUrl(value: unknown, fallback: string = ''): string {
    const text = String(value || '').trim();
    if (!text) return '';
    try {
        const parsed = new URL(text);
        if (!['http:', 'https:'].includes(parsed.protocol)) return fallback;
        return text;
    } catch {
        const fb = String(fallback || '').trim();
        if (!fb) return '';
        try {
            const parsedFallback = new URL(fb);
            return ['http:', 'https:'].includes(parsedFallback.protocol) ? fb : '';
        } catch {
            return '';
        }
    }
}

function normalizeHttpTemplateUrl(value: unknown, fallback: string = ''): string {
    const text = String(value || '').trim();
    if (!text) return '';
    try {
        const probe = text.replaceAll('{ip}', '1.1.1.1');
        const parsed = new URL(probe);
        if (!['http:', 'https:'].includes(parsed.protocol)) return fallback;
        return text;
    } catch {
        const fb = String(fallback || '').trim();
        if (!fb) return '';
        try {
            const probeFallback = fb.replaceAll('{ip}', '1.1.1.1');
            const parsedFallback = new URL(probeFallback);
            return ['http:', 'https:'].includes(parsedFallback.protocol) ? fb : '';
        } catch {
            return '';
        }
    }
}

function normalizeCamouflageTemplate(value: unknown, fallback: string = DEFAULT_CAMOUFLAGE_TEMPLATE): string {
    const candidate = String(value || '').trim().toLowerCase();
    return CAMOUFLAGE_TEMPLATES.has(candidate) ? candidate : fallback;
}

function normalizeCamouflageTitle(value: unknown, fallback: string = DEFAULT_CAMOUFLAGE_TITLE): string {
    const text = String(value || '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!text) return fallback;
    if (LEGACY_TECH_CAMOUFLAGE_TITLE_PATTERN.test(text)) return DEFAULT_CAMOUFLAGE_TITLE;
    return text.slice(0, 96);
}

function normalizeTelegramChatId(value: unknown, fallback: string = ''): string {
    if (value === '' || value === null) return '';
    const text = String(value || '').trim();
    if (!text) return String(fallback || '').trim();
    return text.replace(/\s+/g, '').slice(0, 160);
}

function normalizeAlertMutedUntil(value: unknown, fallback: string = ''): string {
    if (value === '' || value === null) return '';
    const text = String(value || fallback || '').trim();
    if (!text) return '';
    const parsed = new Date(text);
    if (Number.isNaN(parsed.getTime())) return '';
    return parsed.toISOString();
}

function normalizeDailyBackupTime(value: unknown, fallback: string = DEFAULT_DAILY_BACKUP_TIME): string {
    const text = String(value || '').trim();
    if (!text) return String(fallback || DEFAULT_DAILY_BACKUP_TIME).trim() || DEFAULT_DAILY_BACKUP_TIME;
    const match = text.match(/^(\d{1,2}):(\d{2})$/);
    if (!match) {
        return String(fallback || DEFAULT_DAILY_BACKUP_TIME).trim() || DEFAULT_DAILY_BACKUP_TIME;
    }
    const hour = Number.parseInt(match[1], 10);
    const minute = Number.parseInt(match[2], 10);
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        return String(fallback || DEFAULT_DAILY_BACKUP_TIME).trim() || DEFAULT_DAILY_BACKUP_TIME;
    }
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function maskTelegramTokenPreview(value: unknown): string {
    const token = String(value || '').trim();
    if (!token) return '';
    if (token.length <= 10) return `${token.slice(0, 3)}...`;
    return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

function mergeSection(base: any, patch: any): any {
    const next = { ...base };
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return next;
    }
    for (const [key, value] of Object.entries(patch)) {
        next[key] = value;
    }
    return next;
}

function shouldUpgradeLegacyAuditIpGeo(provider: unknown, endpoint: unknown): boolean {
    return String(provider || '').trim().toLowerCase() === LEGACY_AUDIT_IP_GEO_PROVIDER
        && String(endpoint || '').trim() === LEGACY_AUDIT_IP_GEO_ENDPOINT;
}

export class SystemSettingsStore {
    settings: any;

    constructor() {
        ensureDataDir();
        const loaded = loadObjectDetailed(SETTINGS_FILE);
        this.settings = this._normalizeSettings(loaded.value);
        if (loaded.error) {
            console.error(`CRITICAL: Failed to load system settings at startup: ${loaded.error.message}`);
            throw loaded.error;
        }
        try {
            this._save();
        } catch (error: any) {
            console.warn('Failed to persist system settings at startup:', error.message);
        }
    }

    _credentialSecrets(): string[] {
        const primary = String(config.credentials?.secret || '').trim();
        const legacy = Array.isArray(config.credentials?.legacySecrets)
            ? config.credentials.legacySecrets
            : [];
        const jwtSecret = String(config.jwt?.secret || '').trim();
        const derivedCredentials = jwtSecret ? `${jwtSecret}-credentials` : '';
        const publicDerived = KNOWN_PUBLIC_SECRETS
            .map((item) => String(item || '').trim())
            .filter(Boolean)
            .map((item) => `${item}-credentials`);
        // The known public secrets are decrypt-only fallbacks for tokens written by
        // older releases; encryption always uses the primary secret.
        return Array.from(new Set([
            primary,
            ...legacy,
            jwtSecret,
            derivedCredentials,
            ...KNOWN_PUBLIC_SECRETS,
            ...publicDerived,
        ].map((item) => String(item || '').trim()).filter(Boolean)));
    }

    _credentialKeyFromSecret(secret: unknown): Buffer {
        return crypto.createHash('sha256').update(String(secret || '')).digest();
    }

    _credentialKey(): Buffer {
        const [primary] = this._credentialSecrets();
        return this._credentialKeyFromSecret(primary || config.jwt?.secret || '');
    }

    _credentialKeys(): Buffer[] {
        const secrets = this._credentialSecrets();
        if (secrets.length === 0) {
            return [this._credentialKeyFromSecret(config.jwt?.secret || '')];
        }
        return secrets.map((secret) => this._credentialKeyFromSecret(secret));
    }

    _isEncryptedTelegramToken(value: unknown): boolean {
        return typeof value === 'string' && value.startsWith(`${TELEGRAM_TOKEN_ENC_PREFIX}:`);
    }

    _isEncryptedCredentialValue(value: unknown): boolean {
        return typeof value === 'string'
            && (value.startsWith(`${CREDENTIAL_ENC_PREFIX}:`) || value.startsWith(`${TELEGRAM_TOKEN_ENC_PREFIX}:`));
    }

    _encryptWithPrefix(value: unknown, prefix: string): string {
        const text = String(value || '').trim();
        if (!text) return '';
        if (this._isEncryptedCredentialValue(text)) return text;

        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv(TELEGRAM_TOKEN_ENC_ALGO, this._credentialKey(), iv);
        const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return `${prefix}:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
    }

    _encryptTelegramToken(token: unknown): string {
        return this._encryptWithPrefix(token, TELEGRAM_TOKEN_ENC_PREFIX);
    }

    _encryptWebhookSecret(value: unknown): string {
        return this._encryptWithPrefix(value, CREDENTIAL_ENC_PREFIX);
    }

    _decryptCredentialDetailed(payload: unknown): { value: string; status: 'missing' | 'plaintext' | 'unreadable' | 'ok' } {
        const text = String(payload || '').trim();
        if (!text) {
            return { value: '', status: 'missing' };
        }
        if (!this._isEncryptedCredentialValue(text)) {
            return { value: text, status: 'plaintext' };
        }

        const parts = text.split(':');
        if (parts.length < 5) {
            return { value: '', status: 'unreadable' };
        }

        const prefix = `${parts[0]}:${parts[1]}`;
        if (prefix !== TELEGRAM_TOKEN_ENC_PREFIX && prefix !== CREDENTIAL_ENC_PREFIX) {
            return { value: '', status: 'unreadable' };
        }

        const ivHex = parts[2];
        const tagHex = parts[3];
        const encryptedHex = parts.slice(4).join(':');
        for (const key of this._credentialKeys()) {
            try {
                const decipher = crypto.createDecipheriv(
                    TELEGRAM_TOKEN_ENC_ALGO,
                    key,
                    Buffer.from(ivHex, 'hex')
                );
                decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
                const decrypted = Buffer.concat([
                    decipher.update(Buffer.from(encryptedHex, 'hex')),
                    decipher.final(),
                ]);
                return {
                    value: decrypted.toString('utf8'),
                    status: 'ok',
                };
            } catch {
                // Try next key.
            }
        }

        return { value: '', status: 'unreadable' };
    }

    _decryptTelegramTokenDetailed(payload: unknown): { value: string; status: 'missing' | 'plaintext' | 'unreadable' | 'ok' } {
        return this._decryptCredentialDetailed(payload);
    }

    _buildPublicTelegram(section: any = {}): any {
        const decrypted = this._decryptTelegramTokenDetailed(section.botTokenEnc);
        const botToken = String(decrypted.value || '').trim();
        return {
            enabled: section.enabled === true,
            botToken: '',
            botTokenConfigured: !!botToken,
            botTokenPreview: maskTelegramTokenPreview(botToken),
            chatId: String(section.chatId || '').trim(),
            allowedUserIds: Array.isArray(section.allowedUserIds) ? [...section.allowedUserIds] : [],
            locale: section.locale === 'en-US' ? 'en-US' : 'zh-CN',
            commandMenuEnabled: section.commandMenuEnabled === true,
            opsDigestIntervalMinutes: Number(section.opsDigestIntervalMinutes || 0),
            dailyDigestIntervalHours: Number(section.dailyDigestIntervalHours || 0),
            dailyBackupTime: normalizeDailyBackupTime(section.dailyBackupTime, DEFAULT_DAILY_BACKUP_TIME),
            sendDailyBackup: section.sendDailyBackup === true,
            sendSystemStatus: section.sendSystemStatus !== false,
            sendSecurityAudit: section.sendSecurityAudit !== false,
            sendEmergencyAlerts: section.sendEmergencyAlerts !== false,
            alertMutedUntil: String(section.alertMutedUntil || ''),
        };
    }

    _buildPublicWebhook(section: any = {}): any {
        const rawBarkKey = String(section?.barkKey || section?.barkKeyEnc || '').trim();
        const rawSecret = String(section?.secret || section?.secretEnc || '').trim();
        return {
            enabled: section?.enabled === true,
            channel: String(section?.channel || 'bark'),
            url: String(section?.url || ''),
            barkKey: rawBarkKey ? WEBHOOK_MASKED_SENTINEL : '',
            barkKeyConfigured: Boolean(rawBarkKey),
            secret: rawSecret ? WEBHOOK_MASKED_SENTINEL : '',
            secretConfigured: Boolean(rawSecret),
            events: { ...(section?.events || {}) },
        };
    }

    _buildPublicBackup(section: any = {}): any {
        const hasS3Key = Boolean(String(section?.s3AccessKeyIdEnc || '').trim());
        const hasS3Secret = Boolean(String(section?.s3SecretAccessKeyEnc || '').trim());
        const hasWebdavPass = Boolean(String(section?.webdavPasswordEnc || '').trim());
        return {
            localScheduledEnabled: section?.localScheduledEnabled === true,
            localScheduleTime: normalizeDailyBackupTime(section?.localScheduleTime, '03:00'),
            localRetentionCount: normalizeInt(section?.localRetentionCount, 14, { min: 1, max: 365 }),
            offsiteEnabled: section?.offsiteEnabled === true,
            offsiteProvider: section?.offsiteProvider === 'webdav' ? 'webdav' : 's3',
            offsiteRetentionCount: normalizeInt(section?.offsiteRetentionCount, 14, { min: 1, max: 365 }),
            s3Endpoint: String(section?.s3Endpoint || ''),
            s3Region: String(section?.s3Region || 'auto'),
            s3Bucket: String(section?.s3Bucket || ''),
            s3Prefix: String(section?.s3Prefix || 'nms-backups/'),
            s3AccessKeyId: hasS3Key ? WEBHOOK_MASKED_SENTINEL : '',
            s3AccessKeyIdConfigured: hasS3Key,
            s3SecretAccessKey: hasS3Secret ? WEBHOOK_MASKED_SENTINEL : '',
            s3SecretAccessKeyConfigured: hasS3Secret,
            s3ForcePathStyle: section?.s3ForcePathStyle !== false,
            webdavUrl: String(section?.webdavUrl || ''),
            webdavUsername: String(section?.webdavUsername || ''),
            webdavPassword: hasWebdavPass ? WEBHOOK_MASKED_SENTINEL : '',
            webdavPasswordConfigured: hasWebdavPass,
            webdavPrefix: String(section?.webdavPrefix || 'nms-backups/'),
        };
    }

    _buildPublicAlerts(section: any = {}): any {
        const destinations = (Array.isArray(section?.destinations) ? section.destinations : []).map((dest: any) => ({
            id: String(dest?.id || ''),
            name: String(dest?.name || ''),
            enabled: dest?.enabled !== false,
            channel: String(dest?.channel || 'custom'),
            url: String(dest?.url || ''),
            barkKey: dest?.barkKeyEnc ? WEBHOOK_MASKED_SENTINEL : '',
            barkKeyConfigured: Boolean(dest?.barkKeyEnc),
            secret: dest?.secretEnc ? WEBHOOK_MASKED_SENTINEL : '',
            secretConfigured: Boolean(dest?.secretEnc),
            minSeverity: String(dest?.minSeverity || 'warning'),
            events: { ...(dest?.events || {}) },
        }));
        return {
            emailEnabled: section?.emailEnabled === true,
            emailRecipients: Array.isArray(section?.emailRecipients) ? [...section.emailRecipients] : [],
            quietHoursEnabled: section?.quietHoursEnabled === true,
            quietHoursStart: String(section?.quietHoursStart || '23:00'),
            quietHoursEnd: String(section?.quietHoursEnd || '07:00'),
            quietHoursTimezone: String(section?.quietHoursTimezone || 'Asia/Shanghai'),
            destinations,
        };
    }

    _buildPublicMetrics(section: any = {}): any {
        const hasToken = Boolean(String(section?.bearerTokenEnc || '').trim());
        return {
            enabled: section?.enabled === true,
            bearerToken: hasToken ? WEBHOOK_MASKED_SENTINEL : '',
            bearerTokenConfigured: hasToken,
            allowLoopbackWithoutToken: section?.allowLoopbackWithoutToken === true,
        };
    }

    _defaults(): any {
        const maxConcurrency = Math.max(1, Number(config.jobs?.maxConcurrency || 10));
        const defaultConcurrency = Math.min(5, maxConcurrency);
        return {
            site: {
                accessPath: '/',
                camouflageEnabled: false,
                camouflageTemplate: DEFAULT_CAMOUFLAGE_TEMPLATE,
                camouflageTitle: DEFAULT_CAMOUFLAGE_TITLE,
            },
            registration: {
                inviteOnlyEnabled: false,
            },
            security: {
                requireHighRiskConfirmation: true,
                mediumRiskMinTargets: 20,
                highRiskMinTargets: 100,
                riskTokenTtlSeconds: 180,
            },
            jobs: {
                retentionDays: Math.max(1, Number(config.jobs?.retentionDays || 90)),
                maxPageSize: Math.max(20, Number(config.jobs?.maxPageSize || 200)),
                maxRecords: Math.max(100, Number(config.jobs?.maxRecords || 2000)),
                maxConcurrency,
                defaultConcurrency,
            },
            audit: {
                retentionDays: Math.max(1, Number(config.audit?.retentionDays || 365)),
                maxPageSize: Math.max(20, Number(config.audit?.maxPageSize || 200)),
            },
            subscription: {
                publicBaseUrl: String(config.subscription?.publicBaseUrl || '').trim(),
                converterBaseUrl: String(config.subscription?.converter?.baseUrl || '').trim(),
                converterClashConfigUrl: String(config.subscription?.converter?.clashConfigUrl || '').trim(),
                converterSingboxConfigUrl: String(config.subscription?.converter?.singboxConfigUrl || '').trim(),
                converterSurgeConfigUrl: String(config.subscription?.converter?.surgeConfigUrl || '').trim(),
                ruleSetMirrorPrefix: String(process.env.SUB_RULESET_MIRROR_PREFIX || '').trim(),
            },
            geofiles: {
                customSources: [],
            },
            auditIpGeo: {
                enabled: true,
                provider: MODERN_AUDIT_IP_GEO_PROVIDER,
                endpoint: MODERN_AUDIT_IP_GEO_ENDPOINT,
                timeoutMs: Math.max(200, Number(config.audit?.ipGeo?.timeoutMs || 3000)),
                cacheTtlSeconds: Math.max(30, Number(config.audit?.ipGeo?.cacheTtlSeconds || 21600)),
            },
            telegram: {
                enabled: false,
                botTokenEnc: '',
                chatId: '',
                allowedUserIds: [],
                locale: 'zh-CN',
                commandMenuEnabled: config.telegram?.commandMenuEnabled === true,
                opsDigestIntervalMinutes: 30,
                dailyDigestIntervalHours: 24,
                dailyBackupTime: DEFAULT_DAILY_BACKUP_TIME,
                sendDailyBackup: false,
                sendSystemStatus: true,
                sendSecurityAudit: true,
                sendEmergencyAlerts: true,
                alertMutedUntil: '',
            },
            webhook: {
                enabled: false,
                channel: 'bark',
                url: '',
                barkKey: '',
                secret: '',
                events: {
                    nodeOffline: true,
                    trafficAlert: true,
                    certExpiring: true,
                },
            },
            automation: {
                lifecycleEnabled: true,
                lifecycleDryRunOnly: true,
                lifecycleIntervalMinutes: 15,
                lifecycleTimezone: 'Asia/Shanghai',
                enableTrafficReset: true,
                enableExpiryDisable: true,
                enableQuotaDisable: true,
                enableAutoRestore: true,
                failoverEnabled: true,
                failoverProbeIntervalSeconds: 120,
                failoverProbeTimeoutMs: 3000,
                failoverFailureThreshold: 2,
                failoverCircuitBreakerRatio: 0.7,
                failoverHideMaintenanceNodes: true,
            },
            backup: {
                localScheduledEnabled: false,
                localScheduleTime: '03:00',
                localRetentionCount: 14,
                offsiteEnabled: false,
                offsiteProvider: 's3',
                offsiteRetentionCount: 14,
                s3Endpoint: '',
                s3Region: 'auto',
                s3Bucket: '',
                s3Prefix: 'nms-backups/',
                s3AccessKeyIdEnc: '',
                s3SecretAccessKeyEnc: '',
                s3ForcePathStyle: true,
                webdavUrl: '',
                webdavUsername: '',
                webdavPasswordEnc: '',
                webdavPrefix: 'nms-backups/',
            },
            alerts: {
                emailEnabled: false,
                emailRecipients: [],
                quietHoursEnabled: false,
                quietHoursStart: '23:00',
                quietHoursEnd: '07:00',
                quietHoursTimezone: 'Asia/Shanghai',
                destinations: [],
            },
            metrics: {
                enabled: false,
                bearerTokenEnc: '',
                allowLoopbackWithoutToken: false,
            },
            serverOrder: [],
            inboundOrder: {},
            inboundRemarks: {},
            hiddenInbounds: {},
            userOrder: [],
        };
    }

    _normalizeSecurity(input: any = {}, fallback: any): any {
        const security = {
            requireHighRiskConfirmation: normalizeBoolean(
                input.requireHighRiskConfirmation,
                fallback.requireHighRiskConfirmation
            ),
            mediumRiskMinTargets: normalizeInt(input.mediumRiskMinTargets, fallback.mediumRiskMinTargets, { min: 2, max: 10000 }),
            highRiskMinTargets: normalizeInt(input.highRiskMinTargets, fallback.highRiskMinTargets, { min: 2, max: 20000 }),
            riskTokenTtlSeconds: normalizeInt(input.riskTokenTtlSeconds, fallback.riskTokenTtlSeconds, { min: 30, max: 1800 }),
        };
        if (security.highRiskMinTargets < security.mediumRiskMinTargets) {
            security.highRiskMinTargets = security.mediumRiskMinTargets;
        }
        return security;
    }

    _normalizeRegistration(input: any = {}, fallback: any): any {
        return {
            inviteOnlyEnabled: normalizeBoolean(input.inviteOnlyEnabled, fallback.inviteOnlyEnabled),
        };
    }

    _normalizeSite(input: any = {}, fallback: any): any {
        const accessPath = normalizeSiteAccessPath(input.accessPath, fallback.accessPath);
        const safeAccessPath = isReservedSiteAccessPath(accessPath) ? fallback.accessPath : accessPath;
        const rawCamouflageEnabled = normalizeBoolean(input.camouflageEnabled, fallback.camouflageEnabled);
        return {
            accessPath: safeAccessPath,
            camouflageEnabled: safeAccessPath === '/' ? false : rawCamouflageEnabled,
            camouflageTemplate: normalizeCamouflageTemplate(input.camouflageTemplate, fallback.camouflageTemplate),
            camouflageTitle: normalizeCamouflageTitle(input.camouflageTitle, fallback.camouflageTitle),
        };
    }

    _normalizeJobs(input: any = {}, fallback: any): any {
        const jobs = {
            retentionDays: normalizeInt(input.retentionDays, fallback.retentionDays, { min: 1, max: 3650 }),
            maxPageSize: normalizeInt(input.maxPageSize, fallback.maxPageSize, { min: 20, max: 1000 }),
            maxRecords: normalizeInt(input.maxRecords, fallback.maxRecords, { min: 100, max: 50000 }),
            maxConcurrency: normalizeInt(input.maxConcurrency, fallback.maxConcurrency, { min: 1, max: 200 }),
            defaultConcurrency: normalizeInt(input.defaultConcurrency, fallback.defaultConcurrency, { min: 1, max: 200 }),
        };
        if (jobs.defaultConcurrency > jobs.maxConcurrency) {
            jobs.defaultConcurrency = jobs.maxConcurrency;
        }
        return jobs;
    }

    _normalizeAudit(input: any = {}, fallback: any): any {
        return {
            retentionDays: normalizeInt(input.retentionDays, fallback.retentionDays, { min: 1, max: 3650 }),
            maxPageSize: normalizeInt(input.maxPageSize, fallback.maxPageSize, { min: 20, max: 1000 }),
        };
    }

    _normalizeSubscription(input: any = {}, fallback: any): any {
        return {
            publicBaseUrl: normalizeHttpUrl(input.publicBaseUrl, fallback.publicBaseUrl),
            converterBaseUrl: normalizeHttpUrl(input.converterBaseUrl, fallback.converterBaseUrl),
            converterClashConfigUrl: normalizeHttpUrl(input.converterClashConfigUrl, fallback.converterClashConfigUrl),
            converterSingboxConfigUrl: normalizeHttpUrl(input.converterSingboxConfigUrl, fallback.converterSingboxConfigUrl),
            converterSurgeConfigUrl: normalizeHttpUrl(input.converterSurgeConfigUrl, fallback.converterSurgeConfigUrl),
            ruleSetMirrorPrefix: normalizeHttpUrl(input.ruleSetMirrorPrefix, fallback.ruleSetMirrorPrefix),
        };
    }

    _normalizeAuditIpGeo(input: any = {}, fallback: any): any {
        let provider = String(input.provider || '').trim().toLowerCase();
        let endpoint = normalizeHttpTemplateUrl(input.endpoint, fallback.endpoint);
        if (shouldUpgradeLegacyAuditIpGeo(provider, endpoint)) {
            provider = MODERN_AUDIT_IP_GEO_PROVIDER;
            endpoint = MODERN_AUDIT_IP_GEO_ENDPOINT;
        }
        return {
            enabled: normalizeBoolean(input.enabled, fallback.enabled),
            provider: GEO_PROVIDERS.has(provider) ? provider : fallback.provider,
            endpoint,
            timeoutMs: normalizeInt(input.timeoutMs, fallback.timeoutMs, { min: 200, max: 10000 }),
            cacheTtlSeconds: normalizeInt(input.cacheTtlSeconds, fallback.cacheTtlSeconds, { min: 30, max: 604800 }),
        };
    }

    _normalizeTelegram(input: any = {}, fallback: any): any {
        const rawBotToken = String(input.botToken || '').trim();
        const rawBotTokenEnc = String(input.botTokenEnc || '').trim();
        const fallbackBotTokenEnc = String(fallback.botTokenEnc || '').trim();
        const clearBotToken = normalizeBoolean(input.clearBotToken, false);

        let botTokenEnc = fallbackBotTokenEnc;
        if (rawBotToken) {
            botTokenEnc = this._encryptTelegramToken(rawBotToken);
        } else if (clearBotToken) {
            botTokenEnc = '';
        } else if (rawBotTokenEnc) {
            botTokenEnc = rawBotTokenEnc;
        }

        const rawAllowed = input.allowedUserIds !== undefined ? input.allowedUserIds : fallback.allowedUserIds;
        const allowedUserIds: string[] = Array.from(new Set(
            (Array.isArray(rawAllowed)
                ? rawAllowed
                : String(rawAllowed || '').split(/[\s,;]+/))
                .map((item: any) => String(item || '').trim())
                .filter((item: string) => /^-?\d+$/.test(item))
        ));
        const rawLocale = String(input.locale ?? fallback.locale ?? 'zh-CN').trim();
        const locale = rawLocale === 'en-US' ? 'en-US' : 'zh-CN';

        return {
            enabled: normalizeBoolean(input.enabled, fallback.enabled),
            botTokenEnc,
            chatId: normalizeTelegramChatId(input.chatId, fallback.chatId),
            allowedUserIds,
            locale,
            commandMenuEnabled: normalizeBoolean(input.commandMenuEnabled, fallback.commandMenuEnabled),
            opsDigestIntervalMinutes: normalizeInt(input.opsDigestIntervalMinutes, fallback.opsDigestIntervalMinutes, { min: 0, max: 1440 }),
            dailyDigestIntervalHours: normalizeInt(input.dailyDigestIntervalHours, fallback.dailyDigestIntervalHours, { min: 0, max: 168 }),
            dailyBackupTime: normalizeDailyBackupTime(input.dailyBackupTime, fallback.dailyBackupTime || DEFAULT_DAILY_BACKUP_TIME),
            sendDailyBackup: normalizeBoolean(input.sendDailyBackup, fallback.sendDailyBackup),
            sendSystemStatus: normalizeBoolean(input.sendSystemStatus, fallback.sendSystemStatus),
            sendSecurityAudit: normalizeBoolean(input.sendSecurityAudit, fallback.sendSecurityAudit),
            sendEmergencyAlerts: normalizeBoolean(input.sendEmergencyAlerts, fallback.sendEmergencyAlerts),
            alertMutedUntil: normalizeAlertMutedUntil(input.alertMutedUntil, fallback.alertMutedUntil),
        };
    }

    _normalizeWebhook(input: any = {}, fallback: any): any {
        const channel = String(input.channel || '').trim().toLowerCase();
        const inputEvents = input.events && typeof input.events === 'object' && !Array.isArray(input.events) ? input.events : {};
        const fallbackEvents = fallback.events || {};
        const events: Record<string, boolean> = {};
        for (const key of WEBHOOK_EVENT_KEYS) {
            events[key] = normalizeBoolean(inputEvents[key], fallbackEvents[key] !== false);
        }
        const encodeField = (candidateRaw: unknown): string => {
            const raw = String(candidateRaw ?? '').trim();
            if (!raw) return '';
            if (this._isEncryptedCredentialValue(raw)) return raw;
            return this._encryptWebhookSecret(raw.slice(0, 512));
        };
        let barkKey = encodeField(fallback.barkKey ?? fallback.barkKeyEnc ?? '');
        if (input.clearBarkKey === true) {
            barkKey = '';
        } else if (Object.prototype.hasOwnProperty.call(input, 'barkKey')) {
            const candidate = String(input.barkKey ?? '').trim();
            if (candidate !== WEBHOOK_MASKED_SENTINEL) {
                barkKey = encodeField(candidate);
            }
        }
        let secret = encodeField(fallback.secret ?? fallback.secretEnc ?? '');
        if (input.clearSecret === true) {
            secret = '';
        } else if (Object.prototype.hasOwnProperty.call(input, 'secret')) {
            const candidate = String(input.secret ?? '').trim();
            if (candidate !== WEBHOOK_MASKED_SENTINEL) {
                secret = encodeField(candidate);
            }
        }
        return {
            enabled: normalizeBoolean(input.enabled, fallback.enabled === true),
            channel: WEBHOOK_CHANNELS.has(channel) ? channel : fallback.channel,
            url: normalizeHttpUrl(input.url, fallback.url),
            barkKey,
            secret,
            events,
        };
    }

    _normalizeSettings(input: any = {}, fallbackSettings: any = null): any {
        const defaults = this._defaults();
        const fallbackRoot = fallbackSettings && typeof fallbackSettings === 'object' && !Array.isArray(fallbackSettings)
            ? fallbackSettings
            : defaults;
        const siteFallback = mergeSection(defaults.site, fallbackRoot.site);
        const registrationFallback = mergeSection(defaults.registration, fallbackRoot.registration);
        const securityFallback = mergeSection(defaults.security, fallbackRoot.security);
        const jobsFallback = mergeSection(defaults.jobs, fallbackRoot.jobs);
        const auditFallback = mergeSection(defaults.audit, fallbackRoot.audit);
        const subscriptionFallback = mergeSection(defaults.subscription, fallbackRoot.subscription);
        const auditIpGeoFallback = mergeSection(defaults.auditIpGeo, fallbackRoot.auditIpGeo);
        const telegramFallback = mergeSection(defaults.telegram, fallbackRoot.telegram);
        const webhookFallback = mergeSection(defaults.webhook, fallbackRoot.webhook);
        const geofilesFallback = mergeSection(defaults.geofiles, fallbackRoot.geofiles);
        const automationFallback = mergeSection(defaults.automation, fallbackRoot.automation);
        const backupFallback = mergeSection(defaults.backup, fallbackRoot.backup);
        const alertsFallback = mergeSection(defaults.alerts, fallbackRoot.alerts);
        const metricsFallback = mergeSection(defaults.metrics, fallbackRoot.metrics);
        const serverOrderFallback = normalizeIdList(fallbackRoot.serverOrder);
        const inboundOrderFallback = normalizeInboundOrderMap(fallbackRoot.inboundOrder);
        const inboundRemarksFallback = normalizeInboundRemarksMap(fallbackRoot.inboundRemarks);
        const hiddenInboundsFallback = normalizeInboundOrderMap(fallbackRoot.hiddenInbounds);
        const userOrderFallback = normalizeIdList(fallbackRoot.userOrder);

        const siteInput = mergeSection(defaults.site, input.site);
        const registrationInput = mergeSection(defaults.registration, input.registration);
        const securityInput = mergeSection(defaults.security, input.security);
        const jobsInput = mergeSection(defaults.jobs, input.jobs);
        const auditInput = mergeSection(defaults.audit, input.audit);
        const subscriptionInput = mergeSection(defaults.subscription, input.subscription);
        const auditIpGeoInput = mergeSection(defaults.auditIpGeo, input.auditIpGeo);
        const telegramInput = mergeSection(defaults.telegram, input.telegram);
        const webhookInput = mergeSection(defaults.webhook, input.webhook);
        const geofilesInput = mergeSection(defaults.geofiles, input.geofiles);
        const automationInput = mergeSection(defaults.automation, input.automation);
        const backupInput = mergeSection(defaults.backup, input.backup);
        const alertsInput = mergeSection(defaults.alerts, input.alerts);
        const metricsInput = mergeSection(defaults.metrics, input.metrics);
        const serverOrderInput = normalizeIdList(input.serverOrder);
        const inboundOrderInput = normalizeInboundOrderMap(input.inboundOrder);
        const inboundRemarksInput = normalizeInboundRemarksMap(input.inboundRemarks);
        const hiddenInboundsInput = normalizeInboundOrderMap(input.hiddenInbounds);
        const userOrderInput = normalizeIdList(input.userOrder);

        const hasServerOrder = Object.prototype.hasOwnProperty.call(input, 'serverOrder') && Array.isArray(input.serverOrder);
        const hasInboundOrder = Object.prototype.hasOwnProperty.call(input, 'inboundOrder')
            && input.inboundOrder && typeof input.inboundOrder === 'object' && !Array.isArray(input.inboundOrder);
        const hasInboundRemarks = Object.prototype.hasOwnProperty.call(input, 'inboundRemarks')
            && input.inboundRemarks && typeof input.inboundRemarks === 'object' && !Array.isArray(input.inboundRemarks);
        const hasHiddenInbounds = Object.prototype.hasOwnProperty.call(input, 'hiddenInbounds')
            && input.hiddenInbounds && typeof input.hiddenInbounds === 'object' && !Array.isArray(input.hiddenInbounds);
        const hasUserOrder = Object.prototype.hasOwnProperty.call(input, 'userOrder') && Array.isArray(input.userOrder);

        return {
            site: this._normalizeSite(siteInput, siteFallback),
            registration: this._normalizeRegistration(registrationInput, registrationFallback),
            security: this._normalizeSecurity(securityInput, securityFallback),
            jobs: this._normalizeJobs(jobsInput, jobsFallback),
            audit: this._normalizeAudit(auditInput, auditFallback),
            subscription: this._normalizeSubscription(subscriptionInput, subscriptionFallback),
            auditIpGeo: this._normalizeAuditIpGeo(auditIpGeoInput, auditIpGeoFallback),
            telegram: this._normalizeTelegram(telegramInput, telegramFallback),
            webhook: this._normalizeWebhook(webhookInput, webhookFallback),
            geofiles: this._normalizeGeofiles(geofilesInput, geofilesFallback),
            automation: this._normalizeAutomation(automationInput, automationFallback),
            backup: this._normalizeBackup(backupInput, backupFallback),
            alerts: this._normalizeAlerts(alertsInput, alertsFallback),
            metrics: this._normalizeMetrics(metricsInput, metricsFallback),
            serverOrder: hasServerOrder ? serverOrderInput : (serverOrderInput.length > 0 ? serverOrderInput : serverOrderFallback),
            inboundOrder: hasInboundOrder ? inboundOrderInput : (Object.keys(inboundOrderInput).length > 0 ? inboundOrderInput : inboundOrderFallback),
            inboundRemarks: hasInboundRemarks ? inboundRemarksInput : (Object.keys(inboundRemarksInput).length > 0 ? inboundRemarksInput : inboundRemarksFallback),
            hiddenInbounds: hasHiddenInbounds ? hiddenInboundsInput : (Object.keys(hiddenInboundsInput).length > 0 ? hiddenInboundsInput : hiddenInboundsFallback),
            userOrder: hasUserOrder ? userOrderInput : (userOrderInput.length > 0 ? userOrderInput : userOrderFallback),
            updatedAt: String(input.updatedAt || '').trim() || new Date().toISOString(),
        };
    }

    _normalizeAutomation(input: any = {}, fallback: any = {}): any {
        const rawTz = String(input?.lifecycleTimezone || '').trim();
        let lifecycleTimezone = String(fallback?.lifecycleTimezone || 'Asia/Shanghai').trim() || 'Asia/Shanghai';
        if (rawTz) {
            try {
                Intl.DateTimeFormat('en-US', { timeZone: rawTz });
                lifecycleTimezone = rawTz;
            } catch {
                // Keep fallback timezone when invalid IANA identifier is supplied
            }
        }
        const rawRatio = Number(input?.failoverCircuitBreakerRatio);
        const fallbackRatio = Number(fallback?.failoverCircuitBreakerRatio);
        const resolvedRatio = Number.isFinite(rawRatio)
            ? Math.max(0.3, Math.min(1, rawRatio))
            : (Number.isFinite(fallbackRatio) ? Math.max(0.3, Math.min(1, fallbackRatio)) : 0.7);
        return {
            lifecycleEnabled: normalizeBoolean(input?.lifecycleEnabled, fallback?.lifecycleEnabled !== false),
            lifecycleDryRunOnly: normalizeBoolean(input?.lifecycleDryRunOnly, fallback?.lifecycleDryRunOnly !== false),
            lifecycleIntervalMinutes: normalizeInt(input?.lifecycleIntervalMinutes, fallback?.lifecycleIntervalMinutes ?? 15, { min: 1, max: 1440 }),
            lifecycleTimezone,
            enableTrafficReset: normalizeBoolean(input?.enableTrafficReset, fallback?.enableTrafficReset !== false),
            enableExpiryDisable: normalizeBoolean(input?.enableExpiryDisable, fallback?.enableExpiryDisable !== false),
            enableQuotaDisable: normalizeBoolean(input?.enableQuotaDisable, fallback?.enableQuotaDisable !== false),
            enableAutoRestore: normalizeBoolean(input?.enableAutoRestore, fallback?.enableAutoRestore !== false),
            failoverEnabled: normalizeBoolean(input?.failoverEnabled, fallback?.failoverEnabled !== false),
            failoverProbeIntervalSeconds: normalizeInt(input?.failoverProbeIntervalSeconds, fallback?.failoverProbeIntervalSeconds ?? 120, { min: 15, max: 3600 }),
            failoverProbeTimeoutMs: normalizeInt(input?.failoverProbeTimeoutMs, fallback?.failoverProbeTimeoutMs ?? 3000, { min: 500, max: 15000 }),
            failoverFailureThreshold: normalizeInt(input?.failoverFailureThreshold, fallback?.failoverFailureThreshold ?? 2, { min: 1, max: 10 }),
            failoverCircuitBreakerRatio: Number(resolvedRatio.toFixed(2)),
            failoverHideMaintenanceNodes: normalizeBoolean(input?.failoverHideMaintenanceNodes, fallback?.failoverHideMaintenanceNodes !== false),
        };
    }

    _encodeSecretInput(input: any, plainKey: string, encKey: string, clearKey: string, fallback: any): string {
        const encode = (val: unknown): string => {
            const raw = String(val ?? '').trim();
            if (!raw) return '';
            if (this._isEncryptedCredentialValue(raw)) return raw;
            return this._encryptWithPrefix(raw.slice(0, 1024), CREDENTIAL_ENC_PREFIX);
        };
        let encoded = encode(fallback?.[encKey] ?? fallback?.[plainKey] ?? '');
        if (input?.[clearKey] === true) {
            encoded = '';
        } else if (Object.prototype.hasOwnProperty.call(input || {}, plainKey)) {
            const candidate = String(input[plainKey] ?? '').trim();
            if (candidate !== WEBHOOK_MASKED_SENTINEL) {
                encoded = encode(candidate);
            }
        } else if (Object.prototype.hasOwnProperty.call(input || {}, encKey)) {
            encoded = encode(input[encKey]);
        }
        return encoded;
    }

    _normalizeBackup(input: any = {}, fallback: any = {}): any {
        return {
            localScheduledEnabled: normalizeBoolean(input?.localScheduledEnabled, fallback?.localScheduledEnabled === true),
            localScheduleTime: normalizeDailyBackupTime(input?.localScheduleTime, fallback?.localScheduleTime || '03:00'),
            localRetentionCount: normalizeInt(input?.localRetentionCount, fallback?.localRetentionCount ?? 14, { min: 1, max: 365 }),
            offsiteEnabled: normalizeBoolean(input?.offsiteEnabled, fallback?.offsiteEnabled === true),
            offsiteProvider: String(input?.offsiteProvider ?? fallback?.offsiteProvider ?? 's3').trim().toLowerCase() === 'webdav' ? 'webdav' : 's3',
            offsiteRetentionCount: normalizeInt(input?.offsiteRetentionCount, fallback?.offsiteRetentionCount ?? 14, { min: 1, max: 365 }),
            s3Endpoint: String(input?.s3Endpoint ?? fallback?.s3Endpoint ?? '').trim().slice(0, 512),
            s3Region: String(input?.s3Region ?? fallback?.s3Region ?? 'auto').trim().slice(0, 64) || 'auto',
            s3Bucket: String(input?.s3Bucket ?? fallback?.s3Bucket ?? '').trim().slice(0, 128),
            s3Prefix: String(input?.s3Prefix ?? fallback?.s3Prefix ?? 'nms-backups/').trim().slice(0, 256),
            s3AccessKeyIdEnc: this._encodeSecretInput(input, 's3AccessKeyId', 's3AccessKeyIdEnc', 'clearS3AccessKeyId', fallback),
            s3SecretAccessKeyEnc: this._encodeSecretInput(input, 's3SecretAccessKey', 's3SecretAccessKeyEnc', 'clearS3SecretAccessKey', fallback),
            s3ForcePathStyle: normalizeBoolean(input?.s3ForcePathStyle, fallback?.s3ForcePathStyle !== false),
            webdavUrl: String(input?.webdavUrl ?? fallback?.webdavUrl ?? '').trim().slice(0, 512),
            webdavUsername: String(input?.webdavUsername ?? fallback?.webdavUsername ?? '').trim().slice(0, 256),
            webdavPasswordEnc: this._encodeSecretInput(input, 'webdavPassword', 'webdavPasswordEnc', 'clearWebdavPassword', fallback),
            webdavPrefix: String(input?.webdavPrefix ?? fallback?.webdavPrefix ?? 'nms-backups/').trim().slice(0, 256),
        };
    }

    _normalizeAlerts(input: any = {}, fallback: any = {}): any {
        const rawRecipients = input?.emailRecipients !== undefined ? input.emailRecipients : fallback?.emailRecipients;
        const emailRecipients = Array.from(new Set(
            (Array.isArray(rawRecipients) ? rawRecipients : String(rawRecipients || '').split(/[\s,;]+/))
                .map((item: any) => String(item || '').trim().toLowerCase())
                .filter((item: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item))
        )).slice(0, 20);

        const existingDestById = new Map<string, any>(
            (Array.isArray(fallback?.destinations) ? fallback.destinations : [])
                .filter((d: any) => d && d.id)
                .map((d: any) => [String(d.id), d])
        );
        const rawDests = Array.isArray(input?.destinations) ? input.destinations : (Array.isArray(fallback?.destinations) ? fallback.destinations : []);
        const destinations = rawDests.slice(0, 20).map((dest: any) => {
            const id = String(dest?.id || '').trim() || crypto.randomUUID();
            const prev = existingDestById.get(id) || {};
            const channelRaw = String(dest?.channel || prev.channel || 'custom').trim().toLowerCase();
            const channel = WEBHOOK_CHANNELS.has(channelRaw) ? channelRaw : 'custom';
            const minSeverityRaw = String(dest?.minSeverity || prev.minSeverity || 'warning').trim().toLowerCase();
            const minSeverity = ['info', 'warning', 'critical'].includes(minSeverityRaw) ? minSeverityRaw : 'warning';
            const inputEvents = dest?.events && typeof dest.events === 'object' ? dest.events : {};
            const events: Record<string, boolean> = {};
            for (const key of WEBHOOK_EVENT_KEYS) {
                events[key] = normalizeBoolean(inputEvents[key], prev.events?.[key] !== false);
            }
            return {
                id,
                name: String(dest?.name ?? prev.name ?? channel).trim().slice(0, 80) || channel,
                enabled: normalizeBoolean(dest?.enabled, prev.enabled !== false),
                channel,
                url: String(dest?.url ?? prev.url ?? '').trim().slice(0, 1024),
                barkKeyEnc: this._encodeSecretInput(dest, 'barkKey', 'barkKeyEnc', 'clearBarkKey', prev),
                secretEnc: this._encodeSecretInput(dest, 'secret', 'secretEnc', 'clearSecret', prev),
                minSeverity,
                events,
            };
        });

        const rawTz = String(input?.quietHoursTimezone ?? fallback?.quietHoursTimezone ?? 'Asia/Shanghai').trim();
        let quietHoursTimezone = 'Asia/Shanghai';
        if (rawTz) {
            try {
                Intl.DateTimeFormat('en-US', { timeZone: rawTz });
                quietHoursTimezone = rawTz;
            } catch {
                quietHoursTimezone = 'Asia/Shanghai';
            }
        }

        return {
            emailEnabled: normalizeBoolean(input?.emailEnabled, fallback?.emailEnabled === true),
            emailRecipients,
            quietHoursEnabled: normalizeBoolean(input?.quietHoursEnabled, fallback?.quietHoursEnabled === true),
            quietHoursStart: normalizeDailyBackupTime(input?.quietHoursStart, fallback?.quietHoursStart || '23:00'),
            quietHoursEnd: normalizeDailyBackupTime(input?.quietHoursEnd, fallback?.quietHoursEnd || '07:00'),
            quietHoursTimezone,
            destinations,
        };
    }

    _normalizeMetrics(input: any = {}, fallback: any = {}): any {
        return {
            enabled: normalizeBoolean(input?.enabled, fallback?.enabled === true),
            bearerTokenEnc: this._encodeSecretInput(input, 'bearerToken', 'bearerTokenEnc', 'clearBearerToken', fallback),
            allowLoopbackWithoutToken: normalizeBoolean(input?.allowLoopbackWithoutToken, fallback?.allowLoopbackWithoutToken === true),
        };
    }

    _normalizeGeofiles(input: any = {}, fallback: any = {}): any {
        const sources = Array.isArray(input?.customSources) ? input.customSources : (fallback?.customSources || []);
        const seen = new Set<string>();
        const cleaned: Array<{ name: string; url: string; type: string }> = [];
        sources.forEach((entry: any) => {
            if (!entry || typeof entry !== 'object') return;
            const name = String(entry.name || '').trim();
            const url = String(entry.url || '').trim();
            const type = String(entry.type || 'geosite').trim().toLowerCase();
            if (!name || !url) return;
            if (!/^[a-z0-9_-]+$/.test(name)) return;
            if (!['geoip', 'geosite'].includes(type)) return;
            try {
                const parsed = new URL(url);
                if (!['http:', 'https:'].includes(parsed.protocol)) return;
            } catch { return; }
            const key = `${type}:${name}`;
            if (seen.has(key)) return;
            seen.add(key);
            cleaned.push({ name, url, type });
        });
        return { customSources: cleaned };
    }

    _save(): void {
        saveObjectAtomic(SETTINGS_FILE, this.settings);
        mirrorStoreSnapshot('system_settings', this.exportState());
    }

    _assertAllowedPayload(patch: any): void {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new Error('settings payload must be an object');
        }

        for (const [section, sectionValue] of Object.entries(patch)) {
            if (!ALLOWED_KEYS[section]) {
                throw new Error(`Unsupported settings section: ${section}`);
            }
            if (!sectionValue || typeof sectionValue !== 'object' || Array.isArray(sectionValue)) {
                throw new Error(`Section "${section}" must be an object`);
            }
            const allowed = ALLOWED_KEYS[section];
            for (const key of Object.keys(sectionValue as any)) {
                if (!allowed.has(key)) {
                    throw new Error(`Unsupported settings key: ${section}.${key}`);
                }
            }
        }
    }

    getAll(): any {
        const snapshot = safeClone(this.settings) || this._normalizeSettings();
        snapshot.telegram = this._buildPublicTelegram(this.settings?.telegram || {});
        snapshot.webhook = this._buildPublicWebhook(this.settings?.webhook || {});
        snapshot.backup = this._buildPublicBackup(this.settings?.backup || {});
        snapshot.alerts = this._buildPublicAlerts(this.settings?.alerts || {});
        snapshot.metrics = this._buildPublicMetrics(this.settings?.metrics || {});
        return snapshot;
    }

    getBackup(): any {
        const section = this.settings?.backup || this._defaults().backup;
        return {
            localScheduledEnabled: section.localScheduledEnabled === true,
            localScheduleTime: normalizeDailyBackupTime(section.localScheduleTime, '03:00'),
            localRetentionCount: Number(section.localRetentionCount || 14),
            offsiteEnabled: section.offsiteEnabled === true,
            offsiteProvider: section.offsiteProvider === 'webdav' ? 'webdav' : 's3',
            offsiteRetentionCount: Number(section.offsiteRetentionCount || 14),
            s3Endpoint: String(section.s3Endpoint || ''),
            s3Region: String(section.s3Region || 'auto'),
            s3Bucket: String(section.s3Bucket || ''),
            s3Prefix: String(section.s3Prefix || 'nms-backups/'),
            s3AccessKeyId: this._decryptCredentialDetailed(section.s3AccessKeyIdEnc || '').value,
            s3SecretAccessKey: this._decryptCredentialDetailed(section.s3SecretAccessKeyEnc || '').value,
            s3ForcePathStyle: section.s3ForcePathStyle !== false,
            webdavUrl: String(section.webdavUrl || ''),
            webdavUsername: String(section.webdavUsername || ''),
            webdavPassword: this._decryptCredentialDetailed(section.webdavPasswordEnc || '').value,
            webdavPrefix: String(section.webdavPrefix || 'nms-backups/'),
        };
    }

    getAlerts(): any {
        const section = this.settings?.alerts || this._defaults().alerts;
        return {
            emailEnabled: section.emailEnabled === true,
            emailRecipients: Array.isArray(section.emailRecipients) ? [...section.emailRecipients] : [],
            quietHoursEnabled: section.quietHoursEnabled === true,
            quietHoursStart: String(section.quietHoursStart || '23:00'),
            quietHoursEnd: String(section.quietHoursEnd || '07:00'),
            quietHoursTimezone: String(section.quietHoursTimezone || 'Asia/Shanghai'),
            destinations: (Array.isArray(section.destinations) ? section.destinations : []).map((d: any) => ({
                id: String(d.id || ''),
                name: String(d.name || ''),
                enabled: d.enabled !== false,
                channel: String(d.channel || 'custom'),
                url: String(d.url || ''),
                barkKey: this._decryptCredentialDetailed(d.barkKeyEnc || '').value,
                secret: this._decryptCredentialDetailed(d.secretEnc || '').value,
                minSeverity: String(d.minSeverity || 'warning'),
                events: { ...(d.events || {}) },
            })),
        };
    }

    getMetrics(): any {
        const section = this.settings?.metrics || this._defaults().metrics;
        return {
            enabled: section.enabled === true,
            bearerToken: this._decryptCredentialDetailed(section.bearerTokenEnc || '').value,
            allowLoopbackWithoutToken: section.allowLoopbackWithoutToken === true,
        };
    }

    getSettings(): any {
        return this.getAll();
    }

    getAutomation(): any {
        return { ...(this.settings?.automation || this._defaults().automation) };
    }

    getSecurity(): any {
        return { ...this.settings.security };
    }

    getSite(): any {
        return { ...this.settings.site };
    }

    getRegistration(): any {
        return { ...this.settings.registration };
    }

    getJobs(): any {
        return { ...this.settings.jobs };
    }

    getAudit(): any {
        return { ...this.settings.audit };
    }

    getSubscription(): any {
        return { ...this.settings.subscription };
    }

    getGeofiles(): any {
        const fallback = this._defaults().geofiles;
        const section = this.settings?.geofiles || fallback;
        return {
            customSources: Array.isArray(section.customSources)
                ? section.customSources.map((item: any) => ({ ...item }))
                : [],
        };
    }

    getAuditIpGeo(): any {
        return { ...this.settings.auditIpGeo };
    }

    getTelegram(sectionOverride?: any): any {
        const section = sectionOverride || this.settings?.telegram || this._defaults().telegram;
        const decrypted = this._decryptTelegramTokenDetailed(section.botTokenEnc);
        const botToken = String(decrypted.value || '').trim();
        return {
            enabled: section.enabled === true,
            botToken,
            botTokenStatus: decrypted.status,
            botTokenConfigured: !!botToken,
            botTokenPreview: maskTelegramTokenPreview(botToken),
            chatId: String(section.chatId || '').trim(),
            allowedUserIds: Array.isArray(section.allowedUserIds) ? [...section.allowedUserIds] : [],
            locale: section.locale === 'en-US' ? 'en-US' : 'zh-CN',
            commandMenuEnabled: section.commandMenuEnabled === true,
            opsDigestIntervalMinutes: Number(section.opsDigestIntervalMinutes || 0),
            dailyDigestIntervalHours: Number(section.dailyDigestIntervalHours || 0),
            dailyBackupTime: normalizeDailyBackupTime(section.dailyBackupTime, DEFAULT_DAILY_BACKUP_TIME),
            sendDailyBackup: section.sendDailyBackup === true,
            sendSystemStatus: section.sendSystemStatus !== false,
            sendSecurityAudit: section.sendSecurityAudit !== false,
            sendEmergencyAlerts: section.sendEmergencyAlerts !== false,
            alertMutedUntil: String(section.alertMutedUntil || ''),
        };
    }

    getWebhook(): any {
        const webhook = this.settings?.webhook || this._defaults().webhook;
        const barkKey = this._decryptCredentialDetailed(webhook.barkKey || webhook.barkKeyEnc || '').value;
        const secret = this._decryptCredentialDetailed(webhook.secret || webhook.secretEnc || '').value;
        return {
            enabled: webhook.enabled === true,
            channel: String(webhook.channel || 'bark'),
            url: String(webhook.url || ''),
            barkKey,
            secret,
            events: { ...(webhook.events || {}) },
        };
    }

    getInboundOrder(serverId: string = ''): any {
        const all = this.getAll().inboundOrder || {};
        const normalizedServerId = normalizeId(serverId);
        if (!normalizedServerId) return all;
        return Array.isArray(all[normalizedServerId]) ? [...all[normalizedServerId]] : [];
    }

    getServerOrder(): string[] {
        return [...(this.getAll().serverOrder || [])];
    }

    getUserOrder(): string[] {
        return [...(this.getAll().userOrder || [])];
    }

    sortInboundList(serverId: string, inbounds: any[] = []): any[] {
        const rows = Array.isArray(inbounds) ? [...inbounds] : [];
        const order = this.getInboundOrder(serverId);
        const orderIndex = new Map(order.map((id: string, index: number) => [normalizeId(id), index]));

        return rows.sort((left, right) => {
            const leftIndex = orderIndex.get(normalizeId(left?.id));
            const rightIndex = orderIndex.get(normalizeId(right?.id));
            const leftKnown = Number.isInteger(leftIndex);
            const rightKnown = Number.isInteger(rightIndex);

            if (leftKnown && rightKnown) return (leftIndex as number) - (rightIndex as number);
            if (leftKnown) return -1;
            if (rightKnown) return 1;
            return compareInboundFallback(left, right);
        });
    }

    setInboundOrder(serverId: string, inboundIds: string[] = []): string[] {
        const normalizedServerId = normalizeId(serverId);
        if (!normalizedServerId) {
            throw new Error('serverId is required');
        }
        if (!Array.isArray(inboundIds)) {
            throw new Error('inboundIds must be an array');
        }

        const nextOrder = Array.from(new Set(
            inboundIds
                .map((item) => normalizeId(item))
                .filter(Boolean)
        ));
        const nextInboundOrder: Record<string, string[]> = {
            ...(this.settings.inboundOrder || {}),
        };

        if (nextOrder.length > 0) {
            nextInboundOrder[normalizedServerId] = nextOrder;
        } else {
            delete nextInboundOrder[normalizedServerId];
        }

        this.settings = this._normalizeSettings({
            ...this.settings,
            inboundOrder: nextInboundOrder,
            updatedAt: new Date().toISOString(),
        }, this.settings);
        this._save();
        return this.getInboundOrder(normalizedServerId);
    }

    getInboundRemarks(serverId: string = ''): any {
        const normalizedServerId = normalizeId(serverId);
        const all = safeClone(this.settings?.inboundRemarks || {}) || {};
        if (!normalizedServerId) return all;
        const perServer = all[normalizedServerId];
        return perServer && typeof perServer === 'object' ? { ...perServer } : {};
    }

    getInboundRemark(serverId: string, inboundId: string | number): string {
        const normalizedServerId = normalizeId(serverId);
        const normalizedInboundId = normalizeId(inboundId);
        if (!normalizedServerId || !normalizedInboundId) return '';
        return String(this.settings?.inboundRemarks?.[normalizedServerId]?.[normalizedInboundId] || '').trim();
    }

    setInboundRemark(
        serverId: string,
        inboundId: string | number,
        remark: unknown
    ): { serverId: string; inboundId: string; remark: string; hasCustomRemark: boolean } {
        const normalizedServerId = normalizeId(serverId);
        const normalizedInboundId = normalizeId(inboundId);
        if (!normalizedServerId) {
            throw new Error('serverId is required');
        }
        if (!normalizedInboundId) {
            throw new Error('inboundId is required');
        }

        const cleaned = sanitizeInboundRemark(remark);
        const nextInboundRemarks = normalizeInboundRemarksMap(this.settings?.inboundRemarks || {});
        const nextServerMap = { ...(nextInboundRemarks[normalizedServerId] || {}) };

        if (cleaned) {
            nextServerMap[normalizedInboundId] = cleaned;
            nextInboundRemarks[normalizedServerId] = nextServerMap;
        } else {
            delete nextServerMap[normalizedInboundId];
            if (Object.keys(nextServerMap).length > 0) {
                nextInboundRemarks[normalizedServerId] = nextServerMap;
            } else {
                delete nextInboundRemarks[normalizedServerId];
            }
        }

        this.settings = this._normalizeSettings({
            ...this.settings,
            inboundRemarks: nextInboundRemarks,
            updatedAt: new Date().toISOString(),
        }, this.settings);
        this._save();

        return {
            serverId: normalizedServerId,
            inboundId: normalizedInboundId,
            remark: cleaned,
            hasCustomRemark: Boolean(cleaned),
        };
    }

    removeInboundRemark(serverId: string, inboundId?: string | number): boolean {
        const normalizedServerId = normalizeId(serverId);
        if (!normalizedServerId) return false;

        const nextInboundRemarks = normalizeInboundRemarksMap(this.settings?.inboundRemarks || {});
        if (!nextInboundRemarks[normalizedServerId]) return false;

        if (inboundId !== undefined && inboundId !== null && String(inboundId).trim() !== '') {
            const normalizedInboundId = normalizeId(inboundId);
            if (!normalizedInboundId || !Object.prototype.hasOwnProperty.call(nextInboundRemarks[normalizedServerId], normalizedInboundId)) {
                return false;
            }
            const nextServerMap = { ...nextInboundRemarks[normalizedServerId] };
            delete nextServerMap[normalizedInboundId];
            if (Object.keys(nextServerMap).length > 0) {
                nextInboundRemarks[normalizedServerId] = nextServerMap;
            } else {
                delete nextInboundRemarks[normalizedServerId];
            }
        } else {
            delete nextInboundRemarks[normalizedServerId];
        }

        this.settings = this._normalizeSettings({
            ...this.settings,
            inboundRemarks: nextInboundRemarks,
            updatedAt: new Date().toISOString(),
        }, this.settings);
        this._save();
        return true;
    }

    getHiddenInbounds(serverId: string = ''): any {
        const normalizedServerId = normalizeId(serverId);
        const all = normalizeInboundOrderMap(this.settings?.hiddenInbounds || {});
        if (!normalizedServerId) return all;
        return Array.isArray(all[normalizedServerId]) ? [...all[normalizedServerId]] : [];
    }

    isInboundHidden(serverId: string, inboundId: string | number): boolean {
        const normalizedServerId = normalizeId(serverId);
        const normalizedInboundId = normalizeId(inboundId);
        if (!normalizedServerId || !normalizedInboundId) return false;
        const list = this.settings?.hiddenInbounds?.[normalizedServerId];
        return Array.isArray(list) && list.includes(normalizedInboundId);
    }

    setInboundHidden(
        serverId: string,
        inboundId: string | number,
        hidden: boolean
    ): { serverId: string; inboundId: string; hidden: boolean } {
        const normalizedServerId = normalizeId(serverId);
        const normalizedInboundId = normalizeId(inboundId);
        if (!normalizedServerId) {
            throw new Error('serverId is required');
        }
        if (!normalizedInboundId) {
            throw new Error('inboundId is required');
        }
        const nextHidden = hidden === true;
        const nextMap = normalizeInboundOrderMap(this.settings?.hiddenInbounds || {});
        const currentSet = new Set<string>(nextMap[normalizedServerId] || []);

        if (nextHidden) {
            currentSet.add(normalizedInboundId);
            nextMap[normalizedServerId] = Array.from(currentSet);
        } else {
            currentSet.delete(normalizedInboundId);
            if (currentSet.size > 0) {
                nextMap[normalizedServerId] = Array.from(currentSet);
            } else {
                delete nextMap[normalizedServerId];
            }
        }

        this.settings = this._normalizeSettings({
            ...this.settings,
            hiddenInbounds: nextMap,
            updatedAt: new Date().toISOString(),
        }, this.settings);
        this._save();

        return {
            serverId: normalizedServerId,
            inboundId: normalizedInboundId,
            hidden: nextHidden,
        };
    }

    setInboundsHidden(
        targets: Array<{ serverId: string; inboundId: string | number }> = [],
        hidden: boolean = true
    ): { updated: Array<{ serverId: string; inboundId: string; hidden: boolean }>; hidden: boolean } {
        if (!Array.isArray(targets) || targets.length === 0) {
            throw new Error('targets must be a non-empty array');
        }
        const nextHidden = hidden === true;
        const nextMap = normalizeInboundOrderMap(this.settings?.hiddenInbounds || {});
        const updated: Array<{ serverId: string; inboundId: string; hidden: boolean }> = [];
        const seenKeys = new Set<string>();

        for (const target of targets) {
            const normalizedServerId = normalizeId(target?.serverId);
            const normalizedInboundId = normalizeId(target?.inboundId);
            if (!normalizedServerId || !normalizedInboundId) {
                throw new Error('Each target requires serverId and inboundId');
            }
            const dedupKey = `${normalizedServerId}:${normalizedInboundId}`;
            if (seenKeys.has(dedupKey)) continue;
            seenKeys.add(dedupKey);

            const currentSet = new Set<string>(nextMap[normalizedServerId] || []);
            if (nextHidden) {
                currentSet.add(normalizedInboundId);
                nextMap[normalizedServerId] = Array.from(currentSet);
            } else {
                currentSet.delete(normalizedInboundId);
                if (currentSet.size > 0) {
                    nextMap[normalizedServerId] = Array.from(currentSet);
                } else {
                    delete nextMap[normalizedServerId];
                }
            }

            updated.push({
                serverId: normalizedServerId,
                inboundId: normalizedInboundId,
                hidden: nextHidden,
            });
        }

        this.settings = this._normalizeSettings({
            ...this.settings,
            hiddenInbounds: nextMap,
            updatedAt: new Date().toISOString(),
        }, this.settings);
        this._save();

        return {
            updated,
            hidden: nextHidden,
        };
    }

    removeInboundHidden(serverId: string, inboundId?: string | number): boolean {
        const normalizedServerId = normalizeId(serverId);
        if (!normalizedServerId) return false;

        const nextMap = normalizeInboundOrderMap(this.settings?.hiddenInbounds || {});
        if (!nextMap[normalizedServerId]) return false;

        if (inboundId !== undefined && inboundId !== null && String(inboundId).trim() !== '') {
            const normalizedInboundId = normalizeId(inboundId);
            const currentList = nextMap[normalizedServerId];
            if (!normalizedInboundId || !currentList.includes(normalizedInboundId)) {
                return false;
            }
            const filtered = currentList.filter((item) => item !== normalizedInboundId);
            if (filtered.length > 0) {
                nextMap[normalizedServerId] = filtered;
            } else {
                delete nextMap[normalizedServerId];
            }
        } else {
            delete nextMap[normalizedServerId];
        }

        this.settings = this._normalizeSettings({
            ...this.settings,
            hiddenInbounds: nextMap,
            updatedAt: new Date().toISOString(),
        }, this.settings);
        this._save();
        return true;
    }

    applyInboundRemark(serverId: string, inbound: any): any {
        if (!inbound || typeof inbound !== 'object') return inbound;
        const inboundId = inbound.id ?? inbound.inboundId ?? '';
        const panelRemark = String(inbound.panelRemark !== undefined ? inbound.panelRemark : (inbound.remark ?? '')).trim();
        const customRemark = this.getInboundRemark(serverId, inboundId);
        const hiddenFromUsers = this.isInboundHidden(serverId, inboundId);
        return {
            ...inbound,
            panelRemark,
            nmsRemark: customRemark,
            hasCustomRemark: Boolean(customRemark),
            remark: customRemark || panelRemark,
            hiddenFromUsers,
        };
    }

    applyInboundRemarks(serverId: string, inbounds: any[] = []): any[] {
        return (Array.isArray(inbounds) ? inbounds : []).map((inbound) => this.applyInboundRemark(serverId, inbound));
    }

    setUserOrder(userIds: string[] = []): string[] {
        if (!Array.isArray(userIds)) {
            throw new Error('userIds must be an array');
        }

        this.settings = this._normalizeSettings({
            ...this.settings,
            userOrder: normalizeIdList(userIds),
            updatedAt: new Date().toISOString(),
        }, this.settings);
        this._save();
        return this.getUserOrder();
    }

    setServerOrder(serverIds: string[] = []): string[] {
        if (!Array.isArray(serverIds)) {
            throw new Error('serverIds must be an array');
        }

        this.settings = this._normalizeSettings({
            ...this.settings,
            serverOrder: normalizeIdList(serverIds),
            updatedAt: new Date().toISOString(),
        }, this.settings);
        this._save();
        return this.getServerOrder();
    }

    update(patch: any = {}): any {
        const sanitizedPatch = (patch && typeof patch === 'object' && !Array.isArray(patch))
            ? { ...patch }
            : patch;
        if (sanitizedPatch?.telegram && typeof sanitizedPatch.telegram === 'object' && !Array.isArray(sanitizedPatch.telegram)) {
            const { botTokenConfigured: _c, botTokenPreview: _p, botTokenStatus: _s, ...restTelegram } = sanitizedPatch.telegram;
            sanitizedPatch.telegram = restTelegram;
        }
        if (sanitizedPatch?.webhook && typeof sanitizedPatch.webhook === 'object' && !Array.isArray(sanitizedPatch.webhook)) {
            const { secretConfigured: _sc, barkKeyConfigured: _bc, ...restWebhook } = sanitizedPatch.webhook;
            sanitizedPatch.webhook = restWebhook;
        }
        if (sanitizedPatch?.backup && typeof sanitizedPatch.backup === 'object' && !Array.isArray(sanitizedPatch.backup)) {
            const {
                s3AccessKeyIdConfigured: _a,
                s3SecretAccessKeyConfigured: _b,
                webdavPasswordConfigured: _c,
                ...restBackup
            } = sanitizedPatch.backup;
            sanitizedPatch.backup = restBackup;
        }
        if (sanitizedPatch?.metrics && typeof sanitizedPatch.metrics === 'object' && !Array.isArray(sanitizedPatch.metrics)) {
            const { bearerTokenConfigured: _bt, ...restMetrics } = sanitizedPatch.metrics;
            sanitizedPatch.metrics = restMetrics;
        }
        this._assertAllowedPayload(sanitizedPatch);
        if (sanitizedPatch.site && Object.prototype.hasOwnProperty.call(sanitizedPatch.site, 'accessPath')) {
            const normalizedAccessPath = normalizeSiteAccessPath(sanitizedPatch.site.accessPath, '');
            if (!normalizedAccessPath) {
                throw new Error('site.accessPath must be a valid path');
            }
            if (isReservedSiteAccessPath(normalizedAccessPath)) {
                throw new Error('site.accessPath cannot use reserved system or public camouflage paths');
            }
        }
        const candidate = {
            site: mergeSection(this.settings.site, sanitizedPatch.site),
            registration: mergeSection(this.settings.registration, sanitizedPatch.registration),
            security: mergeSection(this.settings.security, sanitizedPatch.security),
            jobs: mergeSection(this.settings.jobs, sanitizedPatch.jobs),
            audit: mergeSection(this.settings.audit, sanitizedPatch.audit),
            subscription: mergeSection(this.settings.subscription, sanitizedPatch.subscription),
            auditIpGeo: mergeSection(this.settings.auditIpGeo, sanitizedPatch.auditIpGeo),
            telegram: mergeSection(this.settings.telegram, sanitizedPatch.telegram),
            webhook: mergeSection(this.settings.webhook, sanitizedPatch.webhook),
            geofiles: mergeSection(this.settings.geofiles, sanitizedPatch.geofiles),
            automation: mergeSection(this.settings.automation, sanitizedPatch.automation),
            backup: mergeSection(this.settings.backup, sanitizedPatch.backup),
            alerts: mergeSection(this.settings.alerts, sanitizedPatch.alerts),
            metrics: mergeSection(this.settings.metrics, sanitizedPatch.metrics),
            serverOrder: this.settings.serverOrder,
            inboundOrder: this.settings.inboundOrder,
            inboundRemarks: this.settings.inboundRemarks,
            hiddenInbounds: this.settings.hiddenInbounds,
            userOrder: this.settings.userOrder,
            updatedAt: new Date().toISOString(),
        };
        const candidateSiteAccessPath = normalizeSiteAccessPath(candidate.site?.accessPath, '/');
        const candidateCamouflageEnabled = normalizeBoolean(candidate.site?.camouflageEnabled, false);
        if (candidateCamouflageEnabled && candidateSiteAccessPath === '/') {
            throw new Error('site.camouflageEnabled requires a non-root site.accessPath');
        }
        // Validate the candidate BEFORE committing it to this.settings. Mutating
        // this.settings first and then throwing would leave in-memory state poisoned
        // (e.g. telegram.enabled=true with no token), diverging from disk and making
        // every subsequent update() re-merge from — and re-throw on — the bad state.
        const nextSettings = this._normalizeSettings(candidate, this.settings);
        if (nextSettings.telegram?.enabled === true) {
            const telegram = this.getTelegram(nextSettings.telegram);
            if (!telegram.botTokenConfigured) {
                throw new Error('telegram.botToken is required when Telegram alerts are enabled');
            }
            if (!telegram.chatId) {
                throw new Error('telegram.chatId is required when Telegram alerts are enabled');
            }
        }
        this.settings = nextSettings;
        this._save();
        return this.getAll();
    }

    rotateCredentials(options: any = {}): any {
        const dryRun = options?.dryRun === true;
        let scannedFields = 0;
        let rotatedFields = 0;
        let migratedPlaintext = 0;
        let failedFields = 0;

        const nextSettings = safeClone(this.settings) || this._normalizeSettings();
        const rotateField = (rawValue: unknown, encryptFn: (plain: string) => string): string => {
            const raw = String(rawValue || '').trim();
            if (!raw) return '';
            scannedFields += 1;

            if (!this._isEncryptedCredentialValue(raw)) {
                migratedPlaintext += 1;
                rotatedFields += 1;
                return encryptFn(raw);
            }

            const decrypted = this._decryptCredentialDetailed(raw);
            if (decrypted.status === 'unreadable' || !decrypted.value) {
                failedFields += 1;
                return raw;
            }

            const reEncrypted = encryptFn(decrypted.value);
            if (reEncrypted !== raw) {
                rotatedFields += 1;
            }
            return reEncrypted;
        };

        if (nextSettings.telegram) {
            nextSettings.telegram.botTokenEnc = rotateField(
                nextSettings.telegram.botTokenEnc,
                (plain) => this._encryptWithPrefixForce(plain, TELEGRAM_TOKEN_ENC_PREFIX)
            );
        }
        if (nextSettings.webhook) {
            nextSettings.webhook.barkKey = rotateField(
                nextSettings.webhook.barkKey || nextSettings.webhook.barkKeyEnc,
                (plain) => this._encryptWithPrefixForce(plain, CREDENTIAL_ENC_PREFIX)
            );
            nextSettings.webhook.secret = rotateField(
                nextSettings.webhook.secret || nextSettings.webhook.secretEnc,
                (plain) => this._encryptWithPrefixForce(plain, CREDENTIAL_ENC_PREFIX)
            );
            delete nextSettings.webhook.barkKeyEnc;
            delete nextSettings.webhook.secretEnc;
        }
        if (nextSettings.backup) {
            nextSettings.backup.s3AccessKeyIdEnc = rotateField(
                nextSettings.backup.s3AccessKeyIdEnc,
                (plain) => this._encryptWithPrefixForce(plain, CREDENTIAL_ENC_PREFIX)
            );
            nextSettings.backup.s3SecretAccessKeyEnc = rotateField(
                nextSettings.backup.s3SecretAccessKeyEnc,
                (plain) => this._encryptWithPrefixForce(plain, CREDENTIAL_ENC_PREFIX)
            );
            nextSettings.backup.webdavPasswordEnc = rotateField(
                nextSettings.backup.webdavPasswordEnc,
                (plain) => this._encryptWithPrefixForce(plain, CREDENTIAL_ENC_PREFIX)
            );
        }
        if (nextSettings.alerts && Array.isArray(nextSettings.alerts.destinations)) {
            nextSettings.alerts.destinations = nextSettings.alerts.destinations.map((dest: any) => ({
                ...dest,
                barkKeyEnc: rotateField(dest?.barkKeyEnc, (plain) => this._encryptWithPrefixForce(plain, CREDENTIAL_ENC_PREFIX)),
                secretEnc: rotateField(dest?.secretEnc, (plain) => this._encryptWithPrefixForce(plain, CREDENTIAL_ENC_PREFIX)),
            }));
        }
        if (nextSettings.metrics) {
            nextSettings.metrics.bearerTokenEnc = rotateField(
                nextSettings.metrics.bearerTokenEnc,
                (plain) => this._encryptWithPrefixForce(plain, CREDENTIAL_ENC_PREFIX)
            );
        }

        if (!dryRun && rotatedFields > 0) {
            nextSettings.updatedAt = new Date().toISOString();
            this.settings = nextSettings;
            this._save();
        }

        return {
            dryRun,
            scannedFields,
            rotatedFields,
            migratedPlaintext,
            failedFields,
        };
    }

    _encryptWithPrefixForce(value: string, prefix: string): string {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv(TELEGRAM_TOKEN_ENC_ALGO, this._credentialKey(), iv);
        const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return `${prefix}:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
    }

    exportState(): any {
        return {
            settings: this.settings,
        };
    }

    importState(snapshot: any = {}): void {
        if (!snapshot || !snapshot.settings || typeof snapshot.settings !== 'object' || Array.isArray(snapshot.settings)) {
            throw new Error('Invalid snapshot format for SystemSettingsStore: settings object is missing');
        }
        this.settings = this._normalizeSettings(snapshot.settings, this.settings);
    }
}

const systemSettingsStore = new SystemSettingsStore();
export default systemSettingsStore;
