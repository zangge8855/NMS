import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { promisify } from 'util';
import config from '../config.js';
import { timingSafeStringEqual } from '../lib/safeCompare.js';
import { checkAccountPassword } from '../lib/passwordValidator.js';
import { validateSubscriptionAliasPath } from '../lib/subscriptionAlias.js';
import { isWeakAdminPassword } from '../lib/startupPreflight.js';
import { KNOWN_PUBLIC_SECRETS } from '../lib/runtimeEnv.js';
import { mirrorStoreSnapshot } from './dbMirror.js';
import { saveObjectAtomic } from './fileUtils.js';
import type { User, SanitizedUser, UserExtraClientBinding } from '../types/index.js';

const USERS_FILE = path.join(config.dataDir, 'users.json');
const TWO_FACTOR_ENC_ALGO = 'aes-256-gcm';
const TWO_FACTOR_ENC_PREFIX = 'nms-2fa:v1';

/**
 * 用户角色定义
 *   admin    — 全部权限（超级管理员）
 *   operator — 运维管理员（管理节点、入站、客户端、策略）
 *   auditor  — 安全审计员（只读查看节点、入站、日志、审计流）
 *   user     — 普通用户（仅可查看个人订阅及账户资料）
 */
export const ROLES = {
    admin: 'admin',
    operator: 'operator',
    auditor: 'auditor',
    user: 'user',
} as const;

export type RoleType = (typeof ROLES)[keyof typeof ROLES];
const ROLE_LIST = Object.values(ROLES);

function normalizeRole(role: unknown, options: { strict?: boolean } = {}): string {
    const strict = options.strict === true;
    const text = String(role || '').trim().toLowerCase();
    if (text === ROLES.admin) return ROLES.admin;
    if (text === ROLES.operator) return ROLES.operator;
    if (text === ROLES.auditor || text === 'viewer') return ROLES.auditor;
    if (text === ROLES.user) return ROLES.user;
    return strict ? '' : ROLES.user;
}

const PBKDF2_ITERATIONS = 210_000;
const PBKDF2_LEGACY_ITERATIONS = 10_000;

function hashPassword(password: string, salt?: string): { hash: string; salt: string; iterations: number } {
    if (!salt) salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, 64, 'sha512').toString('hex');
    return { hash, salt, iterations: PBKDF2_ITERATIONS };
}

const pbkdf2Async = promisify(crypto.pbkdf2);

// Login runs PBKDF2 on libuv's thread pool so a burst of sign-in attempts
// cannot stall the event loop for every other request.
async function hashPasswordAsync(password: string): Promise<{ hash: string; salt: string; iterations: number }> {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = (await pbkdf2Async(password, salt, PBKDF2_ITERATIONS, 64, 'sha512')).toString('hex');
    return { hash, salt, iterations: PBKDF2_ITERATIONS };
}

async function verifyPasswordAsync(password: string | Buffer, hash: string, salt: string, iterations: number = 0): Promise<boolean> {
    const iter = Number(iterations) > 0 ? Number(iterations) : PBKDF2_LEGACY_ITERATIONS;
    const result = (await pbkdf2Async(password, String(salt || ''), iter, 64, 'sha512')).toString('hex');
    const expected = String(hash || '');
    if (result.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(result, 'hex'), Buffer.from(expected, 'hex'));
}

// Unknown accounts still pay for one PBKDF2 run so response time does not
// reveal which usernames exist.
const DUMMY_PASSWORD_SALT = crypto.randomBytes(16).toString('hex');
const DUMMY_PASSWORD_HASH = '0'.repeat(128);

function normalizeEmailValue(value: unknown): string {
    return String(value || '').trim().toLowerCase();
}

function normalizeUsernameValue(value: unknown): string {
    return String(value || '').trim();
}

function hasSubscriptionBindingField(user: unknown): boolean {
    return !!user && typeof user === 'object' && Boolean(normalizeEmailValue((user as any).subscriptionEmail));
}

function resolveSubscriptionEmail(user: unknown): string {
    if (!user || typeof user !== 'object') return '';
    const explicit = normalizeEmailValue((user as any).subscriptionEmail);
    if (explicit) {
        return explicit;
    }
    return normalizeEmailValue((user as any).email);
}

function resolveSubscriptionAliasPath(user: unknown): string {
    if (!user || typeof user !== 'object') return '';
    return String((user as any).subscriptionAliasPath || '').trim().toLowerCase();
}

function normalizeOptionalText(value: unknown): string | null {
    const text = String(value || '').trim();
    return text || null;
}

function normalizeGroupId(value: unknown): string {
    return String(value || '').trim();
}

function normalizeExtraClients(input: unknown): UserExtraClientBinding[] {
    if (!Array.isArray(input)) return [];
    const seen = new Set<string>();
    const out: UserExtraClientBinding[] = [];
    for (const item of input) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const serverId = String((item as any).serverId || '').trim().slice(0, 128);
        const inboundId = String((item as any).inboundId || '').trim().slice(0, 128);
        const clientEmail = String((item as any).clientEmail || '').trim().slice(0, 160);
        if (!serverId || !inboundId || !clientEmail) continue;
        const dedupeKey = `${serverId}::${inboundId}::${clientEmail.toLowerCase()}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        const id = String((item as any).id || '').trim().slice(0, 128) || crypto.randomUUID();
        const nodeLabel = String((item as any).nodeLabel || '').trim().slice(0, 64);
        const sourceClientEmail = String((item as any).sourceClientEmail || '').trim().slice(0, 160);
        const createdAt = String((item as any).createdAt || new Date().toISOString()).trim().slice(0, 64);
        out.push({
            id,
            serverId,
            inboundId,
            clientEmail,
            nodeLabel,
            ...(sourceClientEmail ? { sourceClientEmail } : {}),
            createdAt,
        });
        if (out.length >= 64) break;
    }
    return out;
}

class UserStore {
    users: any[];

    constructor() {
        this._ensureDataDir();
        this.users = this._load();
        this._ensureDefaultAdmin();
    }

    _ensureDataDir(): void {
        if (!fs.existsSync(config.dataDir)) {
            fs.mkdirSync(config.dataDir, { recursive: true });
        }
    }

    _load(): any[] {
        if (!fs.existsSync(USERS_FILE)) return [];
        try {
            const parsed = JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8'));
            if (!Array.isArray(parsed)) {
                throw new Error('Data in users.json is not a JSON array');
            }
            return parsed.map((item: any) => {
                const email = normalizeEmailValue(item?.email);
                const subscriptionEmail = hasSubscriptionBindingField(item)
                    ? normalizeEmailValue(item?.subscriptionEmail)
                    : email;
                const aliasCheck = validateSubscriptionAliasPath(item?.subscriptionAliasPath);
                const enabled = normalizeRole(item?.role) === ROLES.admin
                    ? true
                    : (item?.enabled !== undefined ? !!item.enabled : true);
                return {
                    ...item,
                    role: normalizeRole(item?.role),
                    email,
                    subscriptionEmail,
                    subscriptionAliasPath: aliasCheck.ok ? aliasCheck.value : '',
                    enabled,
                    profileVerifyCode: normalizeOptionalText(item?.profileVerifyCode),
                    profileVerifyCodeExpiresAt: normalizeOptionalText(item?.profileVerifyCodeExpiresAt),
                    profileVerifyTargetEmail: normalizeEmailValue(item?.profileVerifyTargetEmail),
                    profileVerifyUsername: normalizeUsernameValue(item?.profileVerifyUsername),
                    profileVerifyEmail: normalizeEmailValue(item?.profileVerifyEmail),
                    groupId: normalizeGroupId(item?.groupId),
                    tgId: String(item?.tgId || '').trim(),
                    tokenVersion: Number.isInteger(Number(item?.tokenVersion)) && Number(item?.tokenVersion) >= 1
                        ? Number(item.tokenVersion)
                        : 1,
                    verifyCodeAttempts: Math.max(0, Number(item?.verifyCodeAttempts || 0) || 0),
                    resetCodeAttempts: Math.max(0, Number(item?.resetCodeAttempts || 0) || 0),
                    profileVerifyAttempts: Math.max(0, Number(item?.profileVerifyAttempts || 0) || 0),
                    passkeys: Array.isArray(item.passkeys) ? item.passkeys : [],
                    extraClients: normalizeExtraClients(item?.extraClients),
                };
            });
        } catch (e: any) {
            console.error('CRITICAL: Failed to load users.json:', e.message);
            throw e;
        }
    }

    _save(): void {
        saveObjectAtomic(USERS_FILE, this.users);
        mirrorStoreSnapshot('users', this.exportState());
    }

    /** 确保至少有一个 admin 用户 (使用 config 中的 ADMIN_PASSWORD) */
    _ensureDefaultAdmin(): void {
        const hasAdmin = this.users.some(u => u.role === ROLES.admin);
        if (!hasAdmin) {
            const adminUsername = String(config.auth.adminUsername || 'admin').trim() || 'admin';
            const adminPassword = config.auth.adminPassword;
            // Even with ENFORCE_STRICT_SECURITY=false, production must not bootstrap
            // an internet-facing admin account with a guessable password such as admin/admin.
            if (config.nodeEnv === 'production' && isWeakAdminPassword(adminPassword)) {
                throw new Error(
                    'Refusing to create the initial admin account with a weak ADMIN_PASSWORD in production. '
                    + 'Set ADMIN_PASSWORD (at least 8 characters spanning 3 of: lowercase, uppercase, digits, symbols) and restart.'
                );
            }
            const { hash, salt, iterations } = hashPassword(adminPassword);
            this.users.push({
                id: crypto.randomUUID(),
                username: adminUsername,
                email: '',
                subscriptionEmail: '',
                subscriptionAliasPath: '',
                groupId: '',
                emailVerified: false,
                enabled: true,
                verifyCode: null,
                verifyCodeExpiresAt: null,
                verifyCodeAttempts: 0,
                resetCode: null,
                resetCodeExpiresAt: null,
                resetCodeAttempts: 0,
                profileVerifyCode: null,
                profileVerifyCodeExpiresAt: null,
                profileVerifyTargetEmail: '',
                profileVerifyUsername: '',
                profileVerifyEmail: '',
                profileVerifyAttempts: 0,
                tokenVersion: 1,
                passwordHash: hash,
                passwordSalt: salt,
                pbkdf2Iterations: iterations,
                role: ROLES.admin,
                createdAt: new Date().toISOString(),
                lastLoginAt: null,
                passkeys: [],
                extraClients: [],
            });
            this._save();
            console.log(`  👤 Default admin user created (username: ${adminUsername})`);
        }
    }

    getAll(): SanitizedUser[] {
        return this.users.map(u => ({
            id: u.id,
            username: u.username,
            email: normalizeEmailValue(u.email),
            subscriptionEmail: resolveSubscriptionEmail(u),
            subscriptionAliasPath: resolveSubscriptionAliasPath(u),
            extraClients: normalizeExtraClients(u.extraClients),
            groupId: normalizeGroupId(u.groupId),
            tgId: String(u.tgId || '').trim(),
            emailVerified: !!u.emailVerified,
            role: u.role,
            enabled: u.enabled !== false,
            createdAt: u.createdAt,
            lastLoginAt: u.lastLoginAt || null,
            ...(u.isGuest ? { isGuest: true, guestExpiresAt: u.guestExpiresAt || null } : {}),
        })) as SanitizedUser[];
    }

    getById(id: string): any {
        return this.users.find(u => u.id === id) || null;
    }

    getByUsername(username: string): any {
        const normalized = normalizeUsernameValue(username);
        if (!normalized) return null;
        return this.users.find(u => normalizeUsernameValue(u.username) === normalized) || null;
    }

    getByEmail(email: string): any {
        const normalized = normalizeEmailValue(email);
        if (!normalized) return null;
        return this.users.find(u => normalizeEmailValue(u.email) === normalized) || null;
    }

    getByLoginIdentifier(identifier: string): any {
        const normalizedIdentifier = normalizeUsernameValue(identifier);
        if (!normalizedIdentifier) return null;

        const normalizedEmail = normalizeEmailValue(identifier);
        if (normalizedEmail && normalizedEmail.includes('@')) {
            const userByEmail = this.getByEmail(normalizedEmail);
            if (userByEmail) return userByEmail;
        }

        return this.getByUsername(normalizedIdentifier);
    }

    getBySubscriptionEmail(subscriptionEmail: string): any {
        const normalized = normalizeEmailValue(subscriptionEmail);
        if (!normalized) return null;
        return this.users.find(u => resolveSubscriptionEmail(u) === normalized) || null;
    }

    getByTgId(tgId: string | number): any {
        const normalized = String(tgId ?? '').trim();
        if (!normalized) return null;
        return this.users.find(u => String(u.tgId || '').trim() === normalized) || null;
    }

    setTelegramBinding(userId: string, tgId: string | number | null): any {
        const idx = this.users.findIndex(u => u.id === userId);
        if (idx === -1) return null;
        const normalized = tgId === null || tgId === undefined ? '' : String(tgId).trim();
        if (normalized) {
            const conflict = this.users.find(u => u.id !== userId && String(u.tgId || '').trim() === normalized);
            if (conflict) {
                throw new Error('This Telegram account is already bound to another user');
            }
        }
        this.users[idx].tgId = normalized;
        this._save();
        return {
            id: this.users[idx].id,
            username: this.users[idx].username,
            tgId: normalized,
        };
    }

    _telegramBindCodes: Map<string, { userId: string; expiresAt: number }> = new Map();

    issueTelegramBindCode(userId: string, ttlMs: number = 10 * 60 * 1000): { code: string; expiresAt: string } {
        const user = this.getById(userId);
        if (!user) throw new Error('User not found');
        const now = Date.now();
        for (const [k, v] of this._telegramBindCodes.entries()) {
            if (v.expiresAt <= now || v.userId === userId) {
                this._telegramBindCodes.delete(k);
            }
        }
        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let code = '';
        for (let i = 0; i < 8; i += 1) {
            code += alphabet[crypto.randomInt(0, alphabet.length)];
        }
        const expiresAt = now + Math.max(60_000, Math.min(3600_000, Number(ttlMs) || 600_000));
        this._telegramBindCodes.set(code, { userId: user.id, expiresAt });
        return {
            code,
            expiresAt: new Date(expiresAt).toISOString(),
        };
    }

    consumeTelegramBindCode(rawCode: unknown): { userId: string } | null {
        const code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!code) return null;
        const entry = this._telegramBindCodes.get(code);
        if (!entry) return null;
        this._telegramBindCodes.delete(code);
        if (entry.expiresAt <= Date.now()) return null;
        return { userId: entry.userId };
    }

    getBySubscriptionAliasPath(subscriptionAliasPath: string): any {
        const normalized = String(subscriptionAliasPath || '').trim().toLowerCase();
        if (!normalized) return null;
        return this.users.find((user) => resolveSubscriptionAliasPath(user) === normalized) || null;
    }

    /**
     * 验证用户凭据
     * @returns 用户对象 (不含密码) 或 null
     */
    async authenticate(identifier: string, password: string): Promise<{ id: string; username: string; role: string } | null> {
        const normalizedIdentifier = normalizeUsernameValue(identifier);
        const hasPassword = typeof password === 'string' || Buffer.isBuffer(password);

        // 兼容旧版单密码登录: 无用户名时用 config.auth.adminPassword
        if (
            config.auth.allowLegacyPasswordLogin
            && !normalizedIdentifier
            && typeof password === 'string'
            && timingSafeStringEqual(password, config.auth.adminPassword)
        ) {
            const admin = this.users.find(u => u.role === ROLES.admin);
            if (admin) {
                admin.lastLoginAt = new Date().toISOString();
                this._save();
                return { id: admin.id, username: admin.username, role: admin.role };
            }
        }

        if (!hasPassword) return null;

        const user = this.getByLoginIdentifier(normalizedIdentifier);
        if (!user) {
            await verifyPasswordAsync(password, DUMMY_PASSWORD_HASH, DUMMY_PASSWORD_SALT, PBKDF2_ITERATIONS);
            return null;
        }
        const storedHash = user.passwordHash;
        const verified = await verifyPasswordAsync(password, storedHash, user.passwordSalt, user.pbkdf2Iterations);
        // The password may have been changed while PBKDF2 was running.
        if (!verified || user.passwordHash !== storedHash) return null;
        user.lastLoginAt = new Date().toISOString();
        // Auto-upgrade hash to current iteration count on successful login
        if (!user.pbkdf2Iterations || user.pbkdf2Iterations < PBKDF2_ITERATIONS) {
            const { hash, salt, iterations } = await hashPasswordAsync(String(password));
            if (user.passwordHash === storedHash) {
                user.passwordHash = hash;
                user.passwordSalt = salt;
                user.pbkdf2Iterations = iterations;
            }
        }
        this._save();
        return { id: user.id, username: user.username, role: user.role };
    }

    add(payload: any = {}): any {
        const {
            username,
            password,
            role = ROLES.user,
            email = '',
            emailVerified = false,
            enabled = true,
            groupId = '',
        } = payload;
        const normalizedUsername = normalizeUsernameValue(username);
        if (!normalizedUsername || !password) throw new Error('用户名和密码不能为空');
        const normalizedRole = normalizeRole(role, { strict: true });
        if (!ROLE_LIST.includes(normalizedRole as any)) throw new Error(`无效角色: ${role}`);
        if (this.getByUsername(normalizedUsername)) throw new Error(`用户名 "${normalizedUsername}" 已存在`);
        const normalizedEmail = normalizeEmailValue(email);
        if (normalizedEmail && this.getByEmail(normalizedEmail)) throw new Error(`邮箱 "${normalizedEmail}" 已被注册`);
        const rawSubscriptionEmail = Object.prototype.hasOwnProperty.call(payload, 'subscriptionEmail')
            ? payload.subscriptionEmail
            : normalizedEmail;
        const normalizedSubscriptionEmail = normalizeEmailValue(rawSubscriptionEmail);
        const aliasCheck = validateSubscriptionAliasPath(payload.subscriptionAliasPath, {
            findByPath: (path: string) => this.getBySubscriptionAliasPath(path),
        });
        if (normalizedSubscriptionEmail) {
            const existingBinding = this.getBySubscriptionEmail(normalizedSubscriptionEmail);
            if (existingBinding) throw new Error(`订阅绑定邮箱 "${normalizedSubscriptionEmail}" 已被其他账号占用`);
        }
        if (!aliasCheck.ok) throw new Error(aliasCheck.message);

        const passwordCheck = checkAccountPassword(password);
        if (!passwordCheck.valid) throw new Error(passwordCheck.reason);

        const { hash, salt, iterations } = hashPassword(password);
        const user = {
            id: crypto.randomUUID(),
            username: normalizedUsername,
            email: normalizedEmail,
            subscriptionEmail: normalizedSubscriptionEmail,
            subscriptionAliasPath: aliasCheck.value,
            groupId: normalizeGroupId(groupId),
            emailVerified: !!emailVerified,
            enabled: !!enabled,
            verifyCode: null,
            verifyCodeExpiresAt: null,
            verifyCodeAttempts: 0,
            resetCode: null,
            resetCodeExpiresAt: null,
            resetCodeAttempts: 0,
            profileVerifyCode: null,
            profileVerifyCodeExpiresAt: null,
            profileVerifyTargetEmail: '',
            profileVerifyUsername: '',
            profileVerifyEmail: '',
            profileVerifyAttempts: 0,
            tokenVersion: 1,
            passwordHash: hash,
            passwordSalt: salt,
            pbkdf2Iterations: iterations,
            role: normalizedRole,
            createdAt: new Date().toISOString(),
            passkeys: [],
            extraClients: normalizeExtraClients(payload.extraClients),
            // Guest passes: auth refuses panel login and the public subscription
            // route stops serving once guestExpiresAt has passed.
            ...(payload.isGuest === true ? {
                isGuest: true,
                guestExpiresAt: String(payload.guestExpiresAt || '').trim(),
            } : {}),
        };
        this.users.push(user);
        this._save();
        return {
            id: user.id,
            username: user.username,
            email: user.email,
            subscriptionEmail: resolveSubscriptionEmail(user),
            subscriptionAliasPath: resolveSubscriptionAliasPath(user),
            extraClients: normalizeExtraClients(user.extraClients),
            groupId: normalizeGroupId(user.groupId),
            emailVerified: user.emailVerified,
            enabled: user.enabled !== false,
            role: user.role,
            createdAt: user.createdAt,
            ...(user.isGuest ? { isGuest: true, guestExpiresAt: user.guestExpiresAt || null } : {}),
        };
    }

    update(id: string, data: any): any {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return null;

        if (Object.prototype.hasOwnProperty.call(data, 'username')) {
            const nextUsername = normalizeUsernameValue(data.username);
            if (!nextUsername) throw new Error('用户名不能为空');
            const existing = this.getByUsername(nextUsername);
            if (existing && existing.id !== id) throw new Error(`用户名 "${nextUsername}" 已存在`);
            this.users[idx].username = nextUsername;
        }
        if (Object.prototype.hasOwnProperty.call(data, 'email')) {
            const nextEmail = normalizeEmailValue(data.email);
            if (nextEmail) {
                const existing = this.getByEmail(nextEmail);
                if (existing && existing.id !== id) throw new Error(`邮箱 "${nextEmail}" 已被注册`);
            }
            this.users[idx].email = nextEmail;
        }
        if (Object.prototype.hasOwnProperty.call(data, 'emailVerified')) {
            this.users[idx].emailVerified = data.emailVerified === true;
            if (this.users[idx].emailVerified) {
                this.users[idx].verifyCode = null;
                this.users[idx].verifyCodeExpiresAt = null;
            }
        }
        if (Object.prototype.hasOwnProperty.call(data, 'subscriptionEmail')) {
            const nextBinding = normalizeEmailValue(data.subscriptionEmail);
            if (nextBinding) {
                const existing = this.getBySubscriptionEmail(nextBinding);
                if (existing && existing.id !== id) throw new Error(`订阅绑定邮箱 "${nextBinding}" 已被其他账号占用`);
            }
            this.users[idx].subscriptionEmail = nextBinding;
        }
        if (Object.prototype.hasOwnProperty.call(data, 'subscriptionAliasPath')) {
            const aliasCheck = validateSubscriptionAliasPath(data.subscriptionAliasPath, {
                findByPath: (path: string) => this.getBySubscriptionAliasPath(path),
                excludeUserId: id,
            });
            if (!aliasCheck.ok) throw new Error(aliasCheck.message);
            this.users[idx].subscriptionAliasPath = aliasCheck.value;
        }
        if (Object.prototype.hasOwnProperty.call(data, 'groupId')) {
            this.users[idx].groupId = normalizeGroupId(data.groupId);
        }
        if (data.password) {
            const passwordCheck = checkAccountPassword(data.password);
            if (!passwordCheck.valid) throw new Error(passwordCheck.reason);
            const { hash, salt, iterations } = hashPassword(data.password);
            this.users[idx].passwordHash = hash;
            this.users[idx].passwordSalt = salt;
            this.users[idx].pbkdf2Iterations = iterations;
            this.users[idx].resetCode = null;
            this.users[idx].resetCodeExpiresAt = null;
            this.users[idx].resetCodeAttempts = 0;
            this.users[idx].tokenVersion = Math.max(1, Number(this.users[idx].tokenVersion || 1)) + 1;
        }
        if (data.role) {
            const normalizedRole = normalizeRole(data.role, { strict: true });
            if (ROLE_LIST.includes(normalizedRole as any)) {
                if (this.users[idx].role !== normalizedRole) {
                    this.users[idx].tokenVersion = Math.max(1, Number(this.users[idx].tokenVersion || 1)) + 1;
                }
                this.users[idx].role = normalizedRole;
            } else {
                throw new Error(`无效角色: ${data.role}`);
            }
        }

        this._save();
        return {
            id: this.users[idx].id,
            username: this.users[idx].username,
            email: normalizeEmailValue(this.users[idx].email),
            subscriptionEmail: resolveSubscriptionEmail(this.users[idx]),
            subscriptionAliasPath: resolveSubscriptionAliasPath(this.users[idx]),
            groupId: normalizeGroupId(this.users[idx].groupId),
            emailVerified: !!this.users[idx].emailVerified,
            enabled: this.users[idx].enabled !== false,
            role: this.users[idx].role,
            createdAt: this.users[idx].createdAt,
            ...(this.users[idx].isGuest ? { isGuest: true, guestExpiresAt: this.users[idx].guestExpiresAt || null } : {}),
        };
    }

    setSubscriptionEmail(id: string, subscriptionEmail: string = ''): any {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return null;
        const nextBinding = normalizeEmailValue(subscriptionEmail);
        if (nextBinding) {
            const existing = this.getBySubscriptionEmail(nextBinding);
            if (existing && existing.id !== id) throw new Error(`订阅绑定邮箱 "${nextBinding}" 已被其他账号占用`);
        }
        this.users[idx].subscriptionEmail = nextBinding;
        this._save();
        return {
            id: this.users[idx].id,
            username: this.users[idx].username,
            email: normalizeEmailValue(this.users[idx].email),
            subscriptionEmail: resolveSubscriptionEmail(this.users[idx]),
            subscriptionAliasPath: resolveSubscriptionAliasPath(this.users[idx]),
            groupId: normalizeGroupId(this.users[idx].groupId),
            emailVerified: !!this.users[idx].emailVerified,
            enabled: this.users[idx].enabled !== false,
            role: this.users[idx].role,
            createdAt: this.users[idx].createdAt,
            ...(this.users[idx].isGuest ? { isGuest: true, guestExpiresAt: this.users[idx].guestExpiresAt || null } : {}),
        };
    }

    setProfileUpdateVerification(id: string, payload: any = {}): any {
        const idx = this.users.findIndex((u) => u.id === id);
        if (idx === -1) return null;

        this.users[idx].profileVerifyCode = normalizeOptionalText(payload.code);
        this.users[idx].profileVerifyCodeExpiresAt = normalizeOptionalText(payload.expiresAt);
        this.users[idx].profileVerifyTargetEmail = normalizeEmailValue(payload.targetEmail);
        this.users[idx].profileVerifyUsername = normalizeUsernameValue(payload.username);
        this.users[idx].profileVerifyEmail = normalizeEmailValue(payload.email);
        this.users[idx].profileVerifyAttempts = 0;
        this._save();
        return {
            id: this.users[idx].id,
            profileVerifyTargetEmail: this.users[idx].profileVerifyTargetEmail,
            profileVerifyUsername: this.users[idx].profileVerifyUsername,
            profileVerifyEmail: this.users[idx].profileVerifyEmail,
        };
    }

    clearProfileUpdateVerification(id: string): any {
        const idx = this.users.findIndex((u) => u.id === id);
        if (idx === -1) return null;

        this.users[idx].profileVerifyCode = null;
        this.users[idx].profileVerifyCodeExpiresAt = null;
        this.users[idx].profileVerifyTargetEmail = '';
        this.users[idx].profileVerifyUsername = '';
        this.users[idx].profileVerifyEmail = '';
        this.users[idx].profileVerifyAttempts = 0;
        this._save();
        return {
            id: this.users[idx].id,
            username: this.users[idx].username,
            email: normalizeEmailValue(this.users[idx].email),
        };
    }

    setEnabled(id: string, enabled: boolean): any {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return null;
        this.users[idx].enabled = !!enabled;
        if (!enabled) {
            this.users[idx].tokenVersion = Math.max(1, Number(this.users[idx].tokenVersion || 1)) + 1;
        }
        this._save();
        return {
            id: this.users[idx].id,
            username: this.users[idx].username,
            email: normalizeEmailValue(this.users[idx].email),
            subscriptionEmail: resolveSubscriptionEmail(this.users[idx]),
            subscriptionAliasPath: resolveSubscriptionAliasPath(this.users[idx]),
            groupId: normalizeGroupId(this.users[idx].groupId),
            emailVerified: !!this.users[idx].emailVerified,
            enabled: this.users[idx].enabled !== false,
            role: this.users[idx].role,
            createdAt: this.users[idx].createdAt,
            ...(this.users[idx].isGuest ? { isGuest: true, guestExpiresAt: this.users[idx].guestExpiresAt || null } : {}),
        };
    }

    /** 设置邮箱验证码 */
    setVerifyCode(id: string, code: string, expiresAt: number | string): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return false;
        this.users[idx].verifyCode = code;
        this.users[idx].verifyCodeExpiresAt = expiresAt;
        this.users[idx].verifyCodeAttempts = 0;
        this._save();
        return true;
    }

    /** 标记邮箱已验证 */
    setEmailVerified(id: string): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return false;
        this.users[idx].emailVerified = true;
        this.users[idx].verifyCode = null;
        this.users[idx].verifyCodeExpiresAt = null;
        this.users[idx].verifyCodeAttempts = 0;
        this._save();
        return true;
    }

    /** 设置密码重置验证码 */
    setPasswordResetCode(id: string, code: string, expiresAt: number | string): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return false;
        this.users[idx].resetCode = code;
        this.users[idx].resetCodeExpiresAt = expiresAt;
        this.users[idx].resetCodeAttempts = 0;
        this._save();
        return true;
    }

    /** 清除密码重置验证码 */
    clearPasswordResetCode(id: string): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return false;
        this.users[idx].resetCode = null;
        this.users[idx].resetCodeExpiresAt = null;
        this.users[idx].resetCodeAttempts = 0;
        this._save();
        return true;
    }

    _recordCodeFailure(
        id: string,
        countField: 'verifyCodeAttempts' | 'resetCodeAttempts' | 'profileVerifyAttempts',
        codeField: 'verifyCode' | 'resetCode' | 'profileVerifyCode',
        expiresField: 'verifyCodeExpiresAt' | 'resetCodeExpiresAt' | 'profileVerifyCodeExpiresAt',
        clearExtras: string[] = [],
        maxAttempts: number = 5
    ): { attempts: number; invalidated: boolean } {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return { attempts: 0, invalidated: false };
        const limit = Math.max(1, Number(maxAttempts) || 5);
        const nextAttempts = Math.max(0, Number(this.users[idx][countField] || 0) || 0) + 1;
        this.users[idx][countField] = nextAttempts;
        const invalidated = nextAttempts >= limit;
        if (invalidated) {
            this.users[idx][codeField] = null;
            this.users[idx][expiresField] = null;
            for (const extraField of clearExtras) {
                this.users[idx][extraField] = '';
            }
        }
        this._save();
        return { attempts: nextAttempts, invalidated };
    }

    recordVerifyCodeFailure(id: string, maxAttempts: number = 5): { attempts: number; invalidated: boolean } {
        return this._recordCodeFailure(id, 'verifyCodeAttempts', 'verifyCode', 'verifyCodeExpiresAt', [], maxAttempts);
    }

    recordResetCodeFailure(id: string, maxAttempts: number = 5): { attempts: number; invalidated: boolean } {
        return this._recordCodeFailure(id, 'resetCodeAttempts', 'resetCode', 'resetCodeExpiresAt', [], maxAttempts);
    }

    recordProfileVerifyFailure(id: string, maxAttempts: number = 5): { attempts: number; invalidated: boolean } {
        return this._recordCodeFailure(
            id,
            'profileVerifyAttempts',
            'profileVerifyCode',
            'profileVerifyCodeExpiresAt',
            ['profileVerifyTargetEmail', 'profileVerifyUsername', 'profileVerifyEmail'],
            maxAttempts
        );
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

    _isEncryptedTwoFactorSecret(value: unknown): boolean {
        return typeof value === 'string' && value.startsWith(`${TWO_FACTOR_ENC_PREFIX}:`);
    }

    _encryptTwoFactorSecret(plainText: string): string {
        const text = String(plainText || '').trim();
        if (!text) return '';
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv(TWO_FACTOR_ENC_ALGO, this._credentialKey(), iv);
        const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return `${TWO_FACTOR_ENC_PREFIX}:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
    }

    _decryptTwoFactorSecret(rawValue: unknown): { value: string; status: 'missing' | 'plaintext' | 'ok' | 'unreadable' } {
        const text = String(rawValue || '').trim();
        if (!text) return { value: '', status: 'missing' };
        if (!this._isEncryptedTwoFactorSecret(text)) {
            return { value: text, status: 'plaintext' };
        }
        const parts = text.split(':');
        if (parts.length < 5) return { value: '', status: 'unreadable' };
        const ivHex = parts[2];
        const tagHex = parts[3];
        const encryptedHex = parts.slice(4).join(':');
        for (const key of this._credentialKeys()) {
            try {
                const decipher = crypto.createDecipheriv(TWO_FACTOR_ENC_ALGO, key, Buffer.from(ivHex, 'hex'));
                decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
                const decrypted = Buffer.concat([
                    decipher.update(Buffer.from(encryptedHex, 'hex')),
                    decipher.final(),
                ]);
                return { value: decrypted.toString('utf8'), status: 'ok' };
            } catch {
                // try next key
            }
        }
        return { value: '', status: 'unreadable' };
    }

    /** 启用/更新二步验证 */
    setTwoFactor(
        id: string,
        { secret, backupCodeHashes, lastUsedStep = 0 }: { secret: string; backupCodeHashes?: string[]; lastUsedStep?: number }
    ): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return false;
        const trimmedSecret = String(secret || '').trim();
        if (!trimmedSecret) return false;
        this.users[idx].twoFactor = {
            enabled: true,
            secretEnc: this._encryptTwoFactorSecret(trimmedSecret),
            backupCodeHashes: Array.isArray(backupCodeHashes) ? backupCodeHashes.slice() : [],
            enabledAt: new Date().toISOString(),
            lastUsedStep: Math.max(0, Math.floor(Number(lastUsedStep) || 0)),
        };
        this._save();
        return true;
    }

    /** 重新生成二步验证备用码 */
    setTwoFactorBackupCodes(id: string, backupCodeHashes: string[]): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1 || !this.users[idx].twoFactor || this.users[idx].twoFactor.enabled !== true) return false;
        this.users[idx].twoFactor.backupCodeHashes = Array.isArray(backupCodeHashes) ? backupCodeHashes.slice() : [];
        this._save();
        return true;
    }

    /**
     * Remember the newest TOTP time step accepted for this account so the same
     * code cannot be replayed within its validity window.
     */
    recordTwoFactorStep(id: string, step: number): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1 || !this.users[idx].twoFactor) return false;
        const next = Math.max(0, Math.floor(Number(step) || 0));
        const current = Math.max(0, Math.floor(Number(this.users[idx].twoFactor.lastUsedStep) || 0));
        if (next <= current) return false;
        this.users[idx].twoFactor.lastUsedStep = next;
        this._save();
        return true;
    }

    /** 关闭二步验证（并递增 tokenVersion 吊销既有会话） */
    clearTwoFactor(id: string): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return false;
        if (!this.users[idx].twoFactor) return true;
        this.users[idx].twoFactor = null;
        this.users[idx].tokenVersion = Math.max(1, Number(this.users[idx].tokenVersion || 1)) + 1;
        this._save();
        return true;
    }

    /** 读取二步验证状态(含解密后的 secret 供登录校验) */
    getTwoFactor(id: string): any {
        const user = this.users.find(u => u.id === id);
        if (!user || !user.twoFactor || user.twoFactor.enabled !== true) return null;
        const rawSecret = user.twoFactor.secretEnc || user.twoFactor.secret || '';
        const decrypted = this._decryptTwoFactorSecret(rawSecret);
        return {
            enabled: true,
            secret: decrypted.value,
            secretUnreadable: decrypted.status === 'unreadable',
            backupCodeHashes: Array.isArray(user.twoFactor.backupCodeHashes) ? user.twoFactor.backupCodeHashes.slice() : [],
            enabledAt: user.twoFactor.enabledAt || '',
            lastUsedStep: Math.max(0, Math.floor(Number(user.twoFactor.lastUsedStep) || 0)),
        };
    }

    /** 轮换/迁移用户二步验证静态加密密钥 */
    rotateCredentials(options: { dryRun?: boolean } = {}): {
        dryRun: boolean;
        totalUsers: number;
        scannedFields: number;
        rotatedFields: number;
        migratedPlaintext: number;
        failedFields: number;
    } {
        const dryRun = options?.dryRun === true;
        let scannedFields = 0;
        let rotatedFields = 0;
        let migratedPlaintext = 0;
        let failedFields = 0;

        const nextUsers = this.users.map((user) => {
            if (!user?.twoFactor || user.twoFactor.enabled !== true) return user;
            const rawSecret = String(user.twoFactor.secretEnc || user.twoFactor.secret || '').trim();
            if (!rawSecret) return user;
            scannedFields += 1;

            const decrypted = this._decryptTwoFactorSecret(rawSecret);
            if (decrypted.status === 'unreadable' || !decrypted.value) {
                failedFields += 1;
                return user;
            }
            if (decrypted.status === 'plaintext') {
                migratedPlaintext += 1;
            }
            rotatedFields += 1;
            const nextTwoFactor = { ...user.twoFactor };
            delete nextTwoFactor.secret;
            nextTwoFactor.secretEnc = this._encryptTwoFactorSecret(decrypted.value);
            return {
                ...user,
                twoFactor: nextTwoFactor,
            };
        });

        if (!dryRun && rotatedFields > 0) {
            this.users = nextUsers;
            this._save();
        }

        return {
            dryRun,
            totalUsers: this.users.length,
            scannedFields,
            rotatedFields,
            migratedPlaintext,
            failedFields,
        };
    }

    /** 消耗一个备用码,返回剩余的 hash 列表 */
    consumeTwoFactorBackupCode(id: string, remainingHashes: string[]): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return false;
        if (!this.users[idx].twoFactor) return false;
        this.users[idx].twoFactor.backupCodeHashes = Array.isArray(remainingHashes) ? remainingHashes.slice() : [];
        this._save();
        return true;
    }

    /** 获取用户的 Passkey 列表 */
    getPasskeys(id: string): any[] {
        const user = this.users.find(u => u.id === id);
        if (!user || !Array.isArray(user.passkeys)) return [];
        return user.passkeys;
    }

    /** 查找拥有指定 Passkey Credential ID 的用户 */
    findUserByPasskeyId(credentialId: string): any {
        const targetId = String(credentialId || '').trim();
        if (!targetId) return null;
        return this.users.find(u => Array.isArray(u.passkeys) && u.passkeys.some((pk: any) => pk.id === targetId || pk.credentialID === targetId)) || null;
    }

    /** 添加 Passkey */
    addPasskey(id: string, passkey: any): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return false;
        if (!Array.isArray(this.users[idx].passkeys)) {
            this.users[idx].passkeys = [];
        }
        const passkeyId = passkey.id || passkey.credentialID;
        // 检查是否已存在相同 ID
        const existingIdx = this.users[idx].passkeys.findIndex((pk: any) => (pk.id && pk.id === passkeyId) || (pk.credentialID && pk.credentialID === passkeyId));
        if (existingIdx !== -1) {
            this.users[idx].passkeys[existingIdx] = passkey;
        } else {
            this.users[idx].passkeys.push(passkey);
        }
        this._save();
        return true;
    }

    /** 移除 Passkey（并递增 tokenVersion 吊销既有会话） */
    removePasskey(userId: string, passkeyId: string): boolean {
        const idx = this.users.findIndex(u => u.id === userId);
        if (idx === -1) return false;
        if (!Array.isArray(this.users[idx].passkeys)) return false;
        const initialLen = this.users[idx].passkeys.length;
        this.users[idx].passkeys = this.users[idx].passkeys.filter((pk: any) => pk.id !== passkeyId && pk.credentialID !== passkeyId);
        if (this.users[idx].passkeys.length !== initialLen) {
            this.users[idx].tokenVersion = Math.max(1, Number(this.users[idx].tokenVersion || 1)) + 1;
            this._save();
            return true;
        }
        return false;
    }

    /** 重命名 Passkey 设备名称 */
    renamePasskey(userId: string, passkeyId: string, deviceName: string): boolean {
        const idx = this.users.findIndex(u => u.id === userId);
        if (idx === -1) return false;
        if (!Array.isArray(this.users[idx].passkeys)) return false;
        const pk = this.users[idx].passkeys.find((p: any) => p.id === passkeyId || p.credentialID === passkeyId);
        if (!pk) return false;
        pk.deviceName = String(deviceName || 'Passkey 密钥').trim().slice(0, 50);
        this._save();
        return true;
    }

    /** 更新 Passkey 计数器与最后使用时间 */
    updatePasskeyCounter(userId: string, credentialId: string, newCounter: number): boolean {
        const idx = this.users.findIndex(u => u.id === userId);
        if (idx === -1) return false;
        if (!Array.isArray(this.users[idx].passkeys)) return false;
        const pk = this.users[idx].passkeys.find((p: any) => p.id === credentialId || p.credentialID === credentialId);
        if (!pk) return false;
        pk.counter = newCounter;
        pk.lastUsedAt = new Date().toISOString();
        this.users[idx].lastLoginAt = new Date().toISOString();
        this._save();
        return true;
    }

    remove(id: string): boolean {
        const idx = this.users.findIndex(u => u.id === id);
        if (idx === -1) return false;
        // 不允许删除最后一个 admin
        if (this.users[idx].role === ROLES.admin) {
            const adminCount = this.users.filter(u => u.role === ROLES.admin).length;
            if (adminCount <= 1) throw new Error('不能删除最后一个管理员');
        }
        this.users.splice(idx, 1);
        this._save();
        return true;
    }

    exportState(): any {
        return {
            users: this.users,
        };
    }

    importState(snapshot: any = {}): void {
        if (!snapshot || !Array.isArray(snapshot?.users)) {
            throw new Error('Invalid snapshot format for UserStore: users array is missing');
        }
        const MAX_IMPORT_USERS = 50_000;
        const rawUsers = snapshot.users.slice(0, MAX_IMPORT_USERS);
        this.users = rawUsers
            .filter((item: any) => item && typeof item === 'object' && !Array.isArray(item))
            .map((item: any) => {
                const role = normalizeRole(item.role);
                const email = normalizeEmailValue(item.email);
                const subscriptionEmail = Object.prototype.hasOwnProperty.call(item, 'subscriptionEmail')
                    ? normalizeEmailValue(item.subscriptionEmail)
                    : email;
                const aliasCheck = validateSubscriptionAliasPath(item.subscriptionAliasPath);
                const enabled = role === ROLES.admin
                    ? true
                    : (item.enabled !== undefined ? !!item.enabled : true);
                const twoFactor = item.twoFactor && typeof item.twoFactor === 'object' && item.twoFactor.enabled === true
                    ? {
                        enabled: true,
                        secret: String(item.twoFactor.secret || '').trim().slice(0, 256),
                        backupCodeHashes: Array.isArray(item.twoFactor.backupCodeHashes)
                            ? item.twoFactor.backupCodeHashes
                                .slice(0, 32)
                                .map((entry: any) => String(entry || '').trim().slice(0, 256))
                                .filter(Boolean)
                            : [],
                        enabledAt: String(item.twoFactor.enabledAt || '').trim().slice(0, 64),
                        lastUsedStep: Math.max(0, Math.floor(Number(item.twoFactor.lastUsedStep) || 0)),
                    }
                    : null;
                const passkeys = Array.isArray(item.passkeys)
                    ? item.passkeys
                        .filter((pk: any) => pk && typeof pk === 'object' && !Array.isArray(pk))
                        .slice(0, 64)
                        .map((pk: any) => ({
                            ...(pk.id !== undefined ? { id: String(pk.id).slice(0, 512) } : {}),
                            ...(pk.credentialID !== undefined ? { credentialID: String(pk.credentialID).slice(0, 512) } : {}),
                            ...(pk.credentialPublicKey !== undefined ? { credentialPublicKey: pk.credentialPublicKey } : {}),
                            ...(pk.publicKey !== undefined ? { publicKey: pk.publicKey } : {}),
                            counter: Math.max(0, Number(pk.counter || 0) || 0),
                            ...(pk.deviceName !== undefined ? { deviceName: String(pk.deviceName || '').trim().slice(0, 50) } : {}),
                            ...(pk.aaguid !== undefined ? { aaguid: String(pk.aaguid).slice(0, 128) } : {}),
                            ...(Array.isArray(pk.transports)
                                ? { transports: pk.transports.slice(0, 16).map((t: any) => String(t || '').slice(0, 32)).filter(Boolean) }
                                : {}),
                            ...(pk.credentialDeviceType !== undefined ? { credentialDeviceType: String(pk.credentialDeviceType).slice(0, 64) } : {}),
                            ...(pk.credentialBackedUp !== undefined ? { credentialBackedUp: !!pk.credentialBackedUp } : {}),
                            ...(pk.createdAt !== undefined ? { createdAt: String(pk.createdAt).slice(0, 64) } : {}),
                            ...(pk.lastUsedAt !== undefined ? { lastUsedAt: String(pk.lastUsedAt).slice(0, 64) } : {}),
                        }))
                    : [];

                return {
                    id: String(item.id || '').trim().slice(0, 128) || crypto.randomUUID(),
                    username: normalizeUsernameValue(item.username).slice(0, 128),
                    email,
                    subscriptionEmail,
                    subscriptionAliasPath: aliasCheck.ok ? aliasCheck.value : '',
                    groupId: normalizeGroupId(item.groupId).slice(0, 128),
                    emailVerified: !!item.emailVerified,
                    enabled,
                    verifyCode: normalizeOptionalText(item.verifyCode),
                    verifyCodeExpiresAt: normalizeOptionalText(item.verifyCodeExpiresAt),
                    verifyCodeAttempts: Math.max(0, Number(item.verifyCodeAttempts || 0) || 0),
                    resetCode: normalizeOptionalText(item.resetCode),
                    resetCodeExpiresAt: normalizeOptionalText(item.resetCodeExpiresAt),
                    resetCodeAttempts: Math.max(0, Number(item.resetCodeAttempts || 0) || 0),
                    profileVerifyCode: normalizeOptionalText(item.profileVerifyCode),
                    profileVerifyCodeExpiresAt: normalizeOptionalText(item.profileVerifyCodeExpiresAt),
                    profileVerifyTargetEmail: normalizeEmailValue(item.profileVerifyTargetEmail),
                    profileVerifyUsername: normalizeUsernameValue(item.profileVerifyUsername).slice(0, 128),
                    profileVerifyEmail: normalizeEmailValue(item.profileVerifyEmail),
                    profileVerifyAttempts: Math.max(0, Number(item.profileVerifyAttempts || 0) || 0),
                    tokenVersion: Number.isInteger(Number(item.tokenVersion)) && Number(item.tokenVersion) >= 1
                        ? Number(item.tokenVersion)
                        : 1,
                    passwordHash: String(item.passwordHash || '').slice(0, 512),
                    passwordSalt: String(item.passwordSalt || '').slice(0, 256),
                    pbkdf2Iterations: Math.max(0, Number(item.pbkdf2Iterations || 0) || 0),
                    role,
                    createdAt: String(item.createdAt || new Date().toISOString()).slice(0, 64),
                    lastLoginAt: item.lastLoginAt ? String(item.lastLoginAt).slice(0, 64) : null,
                    ...(twoFactor ? { twoFactor } : {}),
                    passkeys,
                    extraClients: normalizeExtraClients(item.extraClients),
                    ...(item.isGuest === true ? {
                        isGuest: true,
                        guestExpiresAt: String(item.guestExpiresAt || '').trim().slice(0, 64),
                    } : {}),
                };
            });
        this._ensureDefaultAdmin();
    }

    listExtraClients(userId: string): UserExtraClientBinding[] {
        const user = this.getById(userId);
        return normalizeExtraClients(user?.extraClients);
    }

    addExtraClient(userId: string, binding: Partial<UserExtraClientBinding>): UserExtraClientBinding | null {
        const idx = this.users.findIndex((u) => u.id === userId);
        if (idx === -1) return null;
        const serverId = String(binding?.serverId || '').trim().slice(0, 128);
        const inboundId = String(binding?.inboundId || '').trim().slice(0, 128);
        const clientEmail = String(binding?.clientEmail || '').trim().slice(0, 160);
        if (!serverId || !inboundId || !clientEmail) {
            throw new Error('serverId, inboundId and clientEmail are required');
        }
        const existing = normalizeExtraClients(this.users[idx].extraClients);
        const duplicate = existing.find(
            (item) => item.serverId === serverId
                && item.inboundId === inboundId
                && item.clientEmail.toLowerCase() === clientEmail.toLowerCase()
        );
        if (duplicate) return duplicate;

        const nextBinding: UserExtraClientBinding = {
            id: String(binding?.id || '').trim().slice(0, 128) || crypto.randomUUID(),
            serverId,
            inboundId,
            clientEmail,
            nodeLabel: String(binding?.nodeLabel || '').trim().slice(0, 64),
            ...(binding?.sourceClientEmail
                ? { sourceClientEmail: String(binding.sourceClientEmail).trim().slice(0, 160) }
                : {}),
            createdAt: String(binding?.createdAt || new Date().toISOString()).trim().slice(0, 64),
        };
        this.users[idx].extraClients = normalizeExtraClients([...existing, nextBinding]);
        this._save();
        return nextBinding;
    }

    updateExtraClient(
        userId: string,
        bindingId: string,
        patch: { nodeLabel?: string } = {}
    ): UserExtraClientBinding | null {
        const idx = this.users.findIndex((u) => u.id === userId);
        if (idx === -1) return null;
        const normalizedBindingId = String(bindingId || '').trim();
        if (!normalizedBindingId) return null;
        const list = normalizeExtraClients(this.users[idx].extraClients);
        const targetIdx = list.findIndex((item) => item.id === normalizedBindingId);
        if (targetIdx === -1) return null;

        const updated: UserExtraClientBinding = {
            ...list[targetIdx],
            ...(patch.nodeLabel !== undefined
                ? { nodeLabel: String(patch.nodeLabel || '').trim().slice(0, 64) }
                : {}),
        };
        list[targetIdx] = updated;
        this.users[idx].extraClients = list;
        this._save();
        return updated;
    }

    removeExtraClient(userId: string, bindingId: string): UserExtraClientBinding | null {
        const idx = this.users.findIndex((u) => u.id === userId);
        if (idx === -1) return null;
        const normalizedBindingId = String(bindingId || '').trim();
        if (!normalizedBindingId) return null;
        const list = normalizeExtraClients(this.users[idx].extraClients);
        const targetIdx = list.findIndex((item) => item.id === normalizedBindingId);
        if (targetIdx === -1) return null;
        const [removed] = list.splice(targetIdx, 1);
        this.users[idx].extraClients = list;
        this._save();
        return removed;
    }

    removeExtraClientsByServerId(serverId: string): number {
        const normalizedServerId = String(serverId || '').trim();
        if (!normalizedServerId) return 0;
        let removedCount = 0;
        for (const user of this.users) {
            const list = normalizeExtraClients(user.extraClients);
            const next = list.filter((item) => item.serverId !== normalizedServerId);
            if (next.length !== list.length) {
                removedCount += list.length - next.length;
                user.extraClients = next;
            }
        }
        if (removedCount > 0) {
            this._save();
        }
        return removedCount;
    }

    findByExtraClientEmail(serverId: string, clientEmail: string): any {
        const normalizedServerId = String(serverId || '').trim();
        const normalizedClientEmail = normalizeEmailValue(clientEmail);
        if (!normalizedClientEmail) return null;
        return this.users.find((u) => normalizeExtraClients(u.extraClients).some((item) => (
            (!normalizedServerId || item.serverId === normalizedServerId)
            && item.clientEmail.toLowerCase() === normalizedClientEmail
        ))) || null;
    }
}

const userStore = new UserStore();
export default userStore;
