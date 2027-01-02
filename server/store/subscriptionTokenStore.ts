import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import config from '../config.js';
import { mirrorStoreSnapshot } from './dbMirror.js';
import { saveObjectAtomic } from './fileUtils.js';
import { KNOWN_PUBLIC_SECRETS, isKnownPublicSecret } from '../lib/runtimeEnv.js';

const TOKENS_FILE = path.join(config.dataDir, 'subscription_tokens.json');
const TOKEN_ENC_PREFIX = 'subtok:v1';
const TOKEN_ENC_ALGO = 'aes-256-gcm';

function normalizeEmail(email: unknown): string {
    return String(email || '').trim().toLowerCase();
}

function toIsoOrNull(value: unknown): string | null {
    if (!value) return null;
    const date = new Date(value as any);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function resolvePrimarySubscriptionSecret(): string {
    return String(
        config.subscription?.tokenSecret
        || config.credentials?.secret
        || config.jwt?.secret
        || ''
    ).trim();
}

/**
 * Candidate keys for matching stored token hashes and decrypting stored token
 * secrets. Including old or even publicly known keys here is safe: a token hash
 * is HMAC(key, randomTokenSecret), so knowing the key does not let anyone
 * produce a matching token. It keeps tokens issued before a secret change (or
 * before the built-in fallback secrets were removed) working.
 */
export function resolveSubscriptionTokenSecrets(): string[] {
    const jwtSecret = String(config.jwt?.secret || '').trim();
    return Array.from(new Set([
        config.subscription?.tokenSecret,
        ...(Array.isArray(config.subscription?.legacySecrets) ? config.subscription.legacySecrets : []),
        config.credentials?.secret,
        ...(Array.isArray(config.credentials?.legacySecrets) ? config.credentials.legacySecrets : []),
        jwtSecret,
        jwtSecret ? `${jwtSecret}-credentials` : '',
        ...KNOWN_PUBLIC_SECRETS,
        ...KNOWN_PUBLIC_SECRETS.map((item) => `${item}-credentials`),
    ].map((item) => String(item || '').trim()).filter(Boolean)));
}

function isPublicDerivedSecret(value: string): boolean {
    if (isKnownPublicSecret(value)) return true;
    return value.endsWith('-credentials') && isKnownPublicSecret(value.slice(0, -'-credentials'.length));
}

/**
 * Candidate keys for the legacy email signature, HMAC(key, email). Unlike a
 * token hash, this signature is computable by anyone who knows the key, so a
 * publicly known key would let anyone mint a valid subscription URL for any
 * email. Only private keys are accepted.
 */
export function resolveLegacySignatureSecrets(): string[] {
    return resolveSubscriptionTokenSecrets().filter((item) => !isPublicDerivedSecret(item));
}

function hashTokenSecret(secret: unknown, keySecret: string = resolvePrimarySubscriptionSecret()): string {
    return crypto
        .createHmac('sha256', keySecret)
        .update(String(secret || ''))
        .digest('hex');
}

function matchesTokenSecretHash(expectedHash: unknown, tokenSecret: unknown): boolean {
    if (typeof expectedHash !== 'string' || expectedHash.length === 0) {
        return false;
    }
    const expectedBuf = Buffer.from(expectedHash, 'utf8');
    for (const candidateSecret of resolveSubscriptionTokenSecrets()) {
        const actualHash = hashTokenSecret(tokenSecret, candidateSecret);
        const actualBuf = Buffer.from(actualHash, 'utf8');
        if (
            expectedBuf.length === actualBuf.length
            && crypto.timingSafeEqual(expectedBuf, actualBuf)
        ) {
            return true;
        }
    }
    return false;
}

export function signLegacySubscriptionEmail(email: string, keySecret: string = resolvePrimarySubscriptionSecret()): string {
    return crypto
        .createHmac('sha256', keySecret)
        .update(normalizeEmail(email))
        .digest('hex');
}

export function verifyLegacyEmailSignature(email: string, signature: unknown): boolean {
    const normalizedEmail = normalizeEmail(email);
    const sigText = typeof signature === 'string' ? signature.trim() : '';
    if (!normalizedEmail || !sigText) return false;
    for (const candidateSecret of resolveLegacySignatureSecrets()) {
        try {
            const expected = signLegacySubscriptionEmail(normalizedEmail, candidateSecret);
            if (sigText.length !== expected.length) continue;
            if (crypto.timingSafeEqual(Buffer.from(sigText, 'utf8'), Buffer.from(expected, 'utf8'))) {
                return true;
            }
        } catch {
            // Try next candidate secret
        }
    }
    return false;
}

function generatePublicTokenId(): string {
    return crypto.randomBytes(16).toString('hex');
}

const TOUCH_SAVE_DEBOUNCE_MS = 30_000;

class SubscriptionTokenStore {
    tokens: any[];
    _touchDirty: boolean;
    _touchSaveTimer: NodeJS.Timeout | null;

    constructor() {
        this._ensureDataDir();
        this._touchDirty = false;
        this._touchSaveTimer = null;
        this.tokens = this._load();
        if (this._ensurePublicIds()) {
            this._save();
        }
    }

    _ensureDataDir(): void {
        if (!fs.existsSync(config.dataDir)) {
            fs.mkdirSync(config.dataDir, { recursive: true });
        }
    }

    _load(): any[] {
        if (!fs.existsSync(TOKENS_FILE)) return [];
        try {
            const parsed = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'));
            if (!Array.isArray(parsed)) {
                throw new Error('Data in subscription_tokens.json is not a JSON array');
            }
            return parsed;
        } catch (error: any) {
            console.error('Failed to load subscription_tokens.json:', error.message);
            throw error;
        }
    }

    _resolvePublicId(record: any): string {
        const explicit = String(record?.publicId || '').trim();
        if (explicit) return explicit;
        return String(record?.id || '').trim();
    }

    _ensurePublicIds(): boolean {
        let changed = false;
        const used = new Set<string>(
            this.tokens
                .map((item) => String(item?.publicId || '').trim())
                .filter(Boolean)
        );
        for (const record of this.tokens) {
            const current = String(record?.publicId || '').trim();
            if (current) {
                used.add(current);
                continue;
            }
            let next = generatePublicTokenId();
            while (used.has(next)) {
                next = generatePublicTokenId();
            }
            record.publicId = next;
            used.add(next);
            changed = true;
        }
        return changed;
    }

    _clearTouchSaveTimer(): void {
        if (this._touchSaveTimer) {
            clearTimeout(this._touchSaveTimer);
            this._touchSaveTimer = null;
        }
    }

    _scheduleTouchSave(): void {
        this._touchDirty = true;
        if (this._touchSaveTimer) return;
        this._touchSaveTimer = setTimeout(() => {
            this._touchSaveTimer = null;
            if (!this._touchDirty) return;
            this._save();
        }, TOUCH_SAVE_DEBOUNCE_MS);
        if (typeof this._touchSaveTimer?.unref === 'function') {
            this._touchSaveTimer.unref();
        }
    }

    flush(): void {
        this._clearTouchSaveTimer();
        if (this._touchDirty) {
            this._save();
        }
    }

    _save(): void {
        this._clearTouchSaveTimer();
        this._touchDirty = false;
        saveObjectAtomic(TOKENS_FILE, this.tokens);
        mirrorStoreSnapshot('subscription_tokens', this.exportState());
    }

    _encryptionKey(keySecret: string = resolvePrimarySubscriptionSecret()): Buffer {
        return crypto.createHash('sha256').update(keySecret).digest();
    }

    _encryptSecret(secret: unknown): string {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv(TOKEN_ENC_ALGO, this._encryptionKey(), iv);
        const encrypted = Buffer.concat([cipher.update(String(secret), 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return `${TOKEN_ENC_PREFIX}:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
    }

    _decryptSecret(payload: unknown): string {
        if (typeof payload !== 'string' || !payload.startsWith(`${TOKEN_ENC_PREFIX}:`)) return '';
        const parts = payload.split(':');
        if (parts.length < 5) return '';
        const ivHex = parts[2];
        const tagHex = parts[3];
        const dataHex = parts.slice(4).join(':');
        for (const candidateSecret of resolveSubscriptionTokenSecrets()) {
            try {
                const decipher = crypto.createDecipheriv(
                    TOKEN_ENC_ALGO,
                    this._encryptionKey(candidateSecret),
                    Buffer.from(ivHex, 'hex')
                );
                decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
                const output = Buffer.concat([
                    decipher.update(Buffer.from(dataHex, 'hex')),
                    decipher.final(),
                ]);
                return output.toString('utf8');
            } catch {
                // Try next candidate secret.
            }
        }
        return '';
    }

    _isRevoked(record: any): boolean {
        return Boolean(record?.revokedAt);
    }

    _isExpired(record: any): boolean {
        if (!record?.expiresAt) return false;
        return new Date(record.expiresAt).getTime() <= Date.now();
    }

    _sanitize(record: any): any {
        const expired = this._isExpired(record);
        const revoked = this._isRevoked(record);
        let status = 'active';
        if (revoked) status = 'revoked';
        else if (expired) status = 'expired';

        return {
            id: record.id,
            publicTokenId: this._resolvePublicId(record),
            email: record.email,
            name: record.name || '',
            createdAt: record.createdAt,
            createdBy: record.createdBy || '',
            expiresAt: record.expiresAt || null,
            lastUsedAt: record.lastUsedAt || null,
            revokedAt: record.revokedAt || null,
            revokedReason: record.revokedReason || null,
            status,
        };
    }

    listByEmail(email: string, options: any = {}): any[] {
        const normalizedEmail = normalizeEmail(email);
        const includeRevoked = options.includeRevoked !== false;
        const includeExpired = options.includeExpired !== false;

        return this.tokens
            .filter((record) => record.email === normalizedEmail)
            .filter((record) => includeRevoked || !this._isRevoked(record))
            .filter((record) => includeExpired || !this._isExpired(record))
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
            .map((record) => this._sanitize(record));
    }

    countActiveByEmail(email: string): number {
        const normalizedEmail = normalizeEmail(email);
        return this.tokens.filter((record) => {
            if (record.email !== normalizedEmail) return false;
            if (this._isRevoked(record)) return false;
            if (this._isExpired(record)) return false;
            return true;
        }).length;
    }

    issue(email: string, options: any = {}): any {
        const normalizedEmail = normalizeEmail(email);
        if (!normalizedEmail) {
            throw new Error('Email is required');
        }

        const requestedTtl = Number(options.ttlDays);
        // Only the explicit noExpiry flag may mint a never-expiring token.
        // A zero/negative/invalid ttlDays falls back to the default TTL, so a
        // caller typo cannot silently create a permanent credential.
        const noExpiry = options.noExpiry === true;
        const ttlDays = noExpiry
            ? 0
            : (Number.isFinite(requestedTtl) && requestedTtl > 0
                ? Math.min(requestedTtl, config.subscription.maxTtlDays)
                : config.subscription.defaultTtlDays);

        if (options.ignoreActiveLimit !== true) {
            const activeCount = this.countActiveByEmail(normalizedEmail);
            if (activeCount >= config.subscription.maxActiveTokensPerUser) {
                throw new Error(`Active token limit reached (${config.subscription.maxActiveTokensPerUser})`);
            }
        }

        const secret = crypto.randomBytes(32).toString('hex');
        const now = new Date();
        const expiresAt = noExpiry
            ? null
            : new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000);

        const record = {
            id: crypto.randomUUID(),
            publicId: generatePublicTokenId(),
            email: normalizedEmail,
            name: String(options.name || '').trim(),
            tokenSecretHash: hashTokenSecret(secret),
            tokenSecretEnc: this._encryptSecret(secret),
            createdAt: now.toISOString(),
            createdBy: String(options.createdBy || ''),
            expiresAt: expiresAt ? expiresAt.toISOString() : null,
            lastUsedAt: null,
            revokedAt: null,
            revokedReason: null,
        };

        this.tokens.unshift(record);
        this._save();

        return {
            tokenId: record.id,
            publicTokenId: this._resolvePublicId(record),
            tokenSecret: secret,
            token: `${this._resolvePublicId(record)}.${secret}`,
            ttlDays,
            metadata: this._sanitize(record),
        };
    }

    verify(email: string, tokenId: string, tokenSecret: string): { ok: boolean; reason: string; record: any } {
        const normalizedEmail = normalizeEmail(email);
        const lookupTokenId = String(tokenId || '').trim();
        const record = this.tokens.find(
            (item) => (
                item.email === normalizedEmail
                && (item.id === lookupTokenId || this._resolvePublicId(item) === lookupTokenId)
            )
        );

        if (!record) return { ok: false, reason: 'not-found', record: null };
        if (this._isRevoked(record)) return { ok: false, reason: 'revoked', record };
        if (this._isExpired(record)) return { ok: false, reason: 'expired', record };

        if (!matchesTokenSecretHash(record.tokenSecretHash, tokenSecret)) {
            return { ok: false, reason: 'invalid-secret', record };
        }

        return { ok: true, reason: 'ok', record };
    }

    touchLastUsed(email: string, tokenId: string): boolean {
        const normalizedEmail = normalizeEmail(email);
        const lookupTokenId = String(tokenId || '').trim();
        const record = this.tokens.find(
            (item) => (
                item.email === normalizedEmail
                && (item.id === lookupTokenId || this._resolvePublicId(item) === lookupTokenId)
            )
        );
        if (!record) return false;
        record.lastUsedAt = new Date().toISOString();
        this._save();
        return true;
    }

    revoke(email: string, tokenId: string, reason: string = 'manual-revoke'): any {
        const normalizedEmail = normalizeEmail(email);
        const record = this.tokens.find(
            (item) => item.email === normalizedEmail && item.id === String(tokenId || '').trim()
        );
        if (!record) return null;
        if (record.revokedAt) return this._sanitize(record);

        record.revokedAt = new Date().toISOString();
        record.revokedReason = String(reason || 'manual-revoke');
        this._save();
        return this._sanitize(record);
    }

    revokeAllByEmail(email: string, reason: string = 'manual-revoke-all'): number {
        const normalizedEmail = normalizeEmail(email);
        const nowIso = new Date().toISOString();
        let count = 0;
        this.tokens.forEach((record) => {
            if (record.email !== normalizedEmail) return;
            if (record.revokedAt) return;
            record.revokedAt = nowIso;
            record.revokedReason = String(reason || 'manual-revoke-all');
            count += 1;
        });
        if (count > 0) this._save();
        return count;
    }

    reassignEmail(sourceEmail: string, targetEmail: string, options: any = {}): any {
        const normalizedSource = normalizeEmail(sourceEmail);
        const normalizedTarget = normalizeEmail(targetEmail);
        if (!normalizedSource || !normalizedTarget || normalizedSource === normalizedTarget) {
            return {
                moved: 0,
                fromEmail: normalizedSource,
                toEmail: normalizedTarget,
                tokenIds: [],
                publicTokenIds: [],
            };
        }

        const scopedIds = Array.isArray(options.tokenIds) && options.tokenIds.length > 0
            ? new Set<string>(options.tokenIds.map((item: any) => String(item || '').trim()).filter(Boolean))
            : null;

        const movedRecords: any[] = [];
        this.tokens.forEach((record) => {
            if (record.email !== normalizedSource) return;
            const tokenId = String(record.id || '').trim();
            const publicTokenId = this._resolvePublicId(record);
            if (scopedIds && !scopedIds.has(tokenId) && !scopedIds.has(publicTokenId)) {
                return;
            }
            record.email = normalizedTarget;
            movedRecords.push(record);
        });

        if (movedRecords.length > 0) {
            this._save();
        }

        return {
            moved: movedRecords.length,
            fromEmail: normalizedSource,
            toEmail: normalizedTarget,
            tokenIds: movedRecords.map((record) => String(record.id || '').trim()).filter(Boolean),
            publicTokenIds: movedRecords.map((record) => this._resolvePublicId(record)).filter(Boolean),
        };
    }

    getByEmailAndId(email: string, tokenId: string): any {
        const normalizedEmail = normalizeEmail(email);
        const record = this.tokens.find(
            (item) => item.email === normalizedEmail && item.id === String(tokenId || '').trim()
        );
        if (!record) return null;
        return this._sanitize(record);
    }

    getTokenById(email: string, tokenId: string): any {
        const normalizedEmail = normalizeEmail(email);
        return this.tokens.find(
            (item) => item.email === normalizedEmail && item.id === String(tokenId || '').trim()
        ) || null;
    }

    getTokenByPublicId(tokenId: string): any {
        const lookupTokenId = String(tokenId || '').trim();
        if (!lookupTokenId) return null;
        return this.tokens.find(
            (item) => item.id === lookupTokenId || this._resolvePublicId(item) === lookupTokenId
        ) || null;
    }

    verifyByTokenId(tokenId: string, tokenSecret: string): { ok: boolean; reason: string; record: any; email: string } {
        const record = this.getTokenByPublicId(tokenId);
        if (!record) return { ok: false, reason: 'not-found', record: null, email: '' };
        if (this._isRevoked(record)) return { ok: false, reason: 'revoked', record, email: record.email };
        if (this._isExpired(record)) return { ok: false, reason: 'expired', record, email: record.email };

        if (!matchesTokenSecretHash(record.tokenSecretHash, tokenSecret)) {
            return { ok: false, reason: 'invalid-secret', record, email: record.email };
        }

        return { ok: true, reason: 'ok', record, email: record.email };
    }

    touchLastUsedByTokenId(tokenId: string): boolean {
        const record = this.getTokenByPublicId(tokenId);
        if (!record) return false;
        record.lastUsedAt = new Date().toISOString();
        this._scheduleTouchSave();
        return true;
    }

    getRawTokenById(email: string, tokenId: string): string | null {
        const record = this.getTokenById(email, tokenId);
        if (!record) return null;
        const secret = this._decryptSecret(record.tokenSecretEnc);
        if (!secret) return null;
        return `${this._resolvePublicId(record)}.${secret}`;
    }

    getFirstActiveToken(email: string): { metadata: any; token: string } | null {
        const normalizedEmail = normalizeEmail(email);
        const record = this.tokens.find((item) => (
            item.email === normalizedEmail
            && !this._isRevoked(item)
            && !this._isExpired(item)
        ));
        if (!record) return null;
        const secret = this._decryptSecret(record.tokenSecretEnc);
        if (!secret) return null;
        return {
            metadata: this._sanitize(record),
            token: `${this._resolvePublicId(record)}.${secret}`,
        };
    }

    getFirstActiveTokenByName(email: string, name: string = ''): { metadata: any; token: string } | null {
        const normalizedEmail = normalizeEmail(email);
        const targetName = String(name || '').trim();
        const record = this.tokens.find((item) => (
            item.email === normalizedEmail
            && String(item.name || '').trim() === targetName
            && !this._isRevoked(item)
            && !this._isExpired(item)
        ));
        if (!record) return null;
        const secret = this._decryptSecret(record.tokenSecretEnc);
        if (!secret) return null;
        return {
            metadata: this._sanitize(record),
            token: `${this._resolvePublicId(record)}.${secret}`,
        };
    }

    rotateSecrets(): { total: number; rotated: number; skipped: number } {
        const result = this.rotateCredentials({ dryRun: false });
        return {
            total: result.total,
            rotated: result.rotated,
            skipped: result.skipped,
        };
    }

    rotateCredentials(options: any = {}): {
        dryRun: boolean;
        total: number;
        scannedFields: number;
        rotatedFields: number;
        migratedPlaintext: number;
        failedFields: number;
        rotated: number;
        skipped: number;
    } {
        const dryRun = options?.dryRun === true;
        let scannedFields = 0;
        let rotated = 0;
        let failedFields = 0;
        let skipped = 0;

        const nextTokens = this.tokens.map((record) => {
            const rawEnc = String(record?.tokenSecretEnc || '').trim();
            if (!rawEnc) {
                skipped += 1;
                return record;
            }
            scannedFields += 1;
            const plainSecret = this._decryptSecret(rawEnc);
            if (!plainSecret) {
                skipped += 1;
                failedFields += 1;
                return record;
            }
            const nextEnc = this._encryptSecret(plainSecret);
            const nextHash = hashTokenSecret(plainSecret);
            rotated += 1;
            return {
                ...record,
                tokenSecretHash: nextHash,
                tokenSecretEnc: nextEnc,
            };
        });

        if (!dryRun && rotated > 0) {
            this.tokens = nextTokens;
            this._save();
        }
        return {
            dryRun,
            total: this.tokens.length,
            scannedFields,
            rotatedFields: rotated,
            migratedPlaintext: 0,
            failedFields,
            rotated,
            skipped,
        };
    }

    migrateLegacySigToken(email: string, signature: string, options: any = {}): any {
        const normalizedEmail = normalizeEmail(email);
        const sigText = typeof signature === 'string' ? signature.trim() : '';
        if (!normalizedEmail || !sigText) return null;
        if (!verifyLegacyEmailSignature(normalizedEmail, sigText)) {
            return null;
        }
        const existing = this.tokens.find((item) => (
            item.email === normalizedEmail
            && item.name === 'legacy-signature'
            && !this._isRevoked(item)
            && !this._isExpired(item)
        ));
        if (existing) {
            return {
                tokenId: existing.id,
                publicTokenId: this._resolvePublicId(existing),
                tokenSecret: sigText,
                token: `${this._resolvePublicId(existing)}.${sigText}`,
                metadata: this._sanitize(existing),
            };
        }

        const now = new Date();
        const expiresAt = new Date(now.getTime() + 3650 * 24 * 60 * 60 * 1000);
        const record = {
            id: crypto.randomUUID(),
            publicId: generatePublicTokenId(),
            email: normalizedEmail,
            name: 'legacy-signature',
            tokenSecretHash: hashTokenSecret(sigText),
            tokenSecretEnc: this._encryptSecret(sigText),
            createdAt: now.toISOString(),
            createdBy: String(options.createdBy || 'system'),
            expiresAt: expiresAt.toISOString(),
            lastUsedAt: null,
            revokedAt: null,
            revokedReason: null,
        };
        this.tokens.unshift(record);
        this._save();
        return {
            tokenId: record.id,
            publicTokenId: this._resolvePublicId(record),
            tokenSecret: signature,
            token: `${this._resolvePublicId(record)}.${signature}`,
            metadata: this._sanitize(record),
        };
    }

    parseToken(rawToken: unknown): { tokenId: string; tokenSecret: string } {
        const text = String(rawToken || '').trim();
        const dotIndex = text.indexOf('.');
        if (!text || dotIndex <= 0 || dotIndex >= text.length - 1) {
            return { tokenId: '', tokenSecret: '' };
        }
        return {
            tokenId: text.slice(0, dotIndex),
            tokenSecret: text.slice(dotIndex + 1),
        };
    }

    normalizeDateInput(value: unknown): string | null {
        return toIsoOrNull(value);
    }

    exportState(): any {
        return {
            tokens: this.tokens,
        };
    }

    importState(snapshot: any = {}): void {
        if (!snapshot || !Array.isArray(snapshot?.tokens)) {
            throw new Error('Invalid snapshot format for SubscriptionTokenStore: tokens array is missing');
        }
        this.tokens = snapshot.tokens;
    }
}

const subscriptionTokenStore = new SubscriptionTokenStore();
export default subscriptionTokenStore;
