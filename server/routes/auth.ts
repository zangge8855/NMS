import { Router } from 'express';
import config from '../config.js';
import { toHttpError } from '../lib/httpError.js';
import { appendSecurityAudit } from '../lib/securityAudit.js';
import { resolveClientIp } from '../lib/requestIp.js';
import { LoginThrottle } from '../lib/loginThrottle.js';
import { pickLocalizedText, resolveRequestLocale } from '../lib/requestLocale.js';
import jobStore from '../store/jobStore.js';
import systemSettingsStore from '../store/systemSettingsStore.js';
import {
    isValidEmail,
    normalizeEmailInput,
    registerUser,
    resendVerificationCode,
    requestPasswordReset,
    resetPasswordWithCode,
    verifyEmailCode,
} from '../services/emailAuthService.js';
import {
    changeOwnPassword,
    createLoginSession,
    createDirectUserSession,
    requestOwnProfileUpdateVerification,
    updateOwnProfile,
    validateSession,
    completeTwoFactorLogin,
    beginTwoFactorEnrollment,
    enableTwoFactor,
    disableTwoFactor,
    regenerateTwoFactorBackupCodes,
    getTwoFactorStatus,
} from '../services/authSessionService.js';
import lifecycleStateStore from '../store/lifecycleStateStore.js';
import userStore from '../store/userStore.js';
import {
    createPasskeyRegistrationOptions,
    verifyPasskeyRegistration,
    createPasskeyLoginOptions,
    verifyPasskeyLogin,
} from '../lib/webauthnService.js';
import { buildAppBootstrapPayload } from '../lib/appBootstrapService.js';
import {
    adminResetUserPassword,
    buildManagedUserSyncJobPayload,
    buildUsersCsv,
    buildUsersExportFilename,
    bulkSetUsersEnabled,
    bulkUpdateUsers,
    createManagedUser,
    deleteManagedUser,
    listUsers,
    provisionManagedUserSubscription,
    setManagedUserEnabled,
    updateManagedUser,
    updateManagedUserExpiry,
    updateUserSubscriptionBinding,
} from '../services/userAdminService.js';
import { authMiddleware, auditorOrAbove, operatorOrAbove, anyRole } from '../middleware/auth.js';
import { invalidatePublicSubCache } from './subscriptions.js';

const router = Router();

function startCleanupInterval(fn, delayMs) {
    const timer = setInterval(fn, delayMs);
    if (typeof timer?.unref === 'function') {
        timer.unref();
    }
    return timer;
}

// --- Simple in-memory rate limiter for login ---
const LOGIN_RATE_WINDOW = config.nodeEnv === 'development' ? 3 * 60 * 1000 : 15 * 60 * 1000;
const LOGIN_RATE_WINDOW_MINUTES = Math.max(1, Math.round(LOGIN_RATE_WINDOW / 60_000));
const isDevelopment = config.nodeEnv === 'development';
const LOGIN_RATE_MAX = isDevelopment ? 300 : 20;
// Failures against one account from any number of addresses (slows distributed
// guessing). Kept well above the per-address limit because a block here also
// locks the real user out for one window.
const LOGIN_ACCOUNT_RATE_MAX = isDevelopment ? 1000 : 50;
// Failures from one address across all accounts (slows credential stuffing).
const LOGIN_IP_RATE_MAX = isDevelopment ? 3000 : 100;
const LOGIN_RATE_MAP_LIMIT = 10000;
// `${ip}|${identifier}` → failures for one account from one address.
const loginPairThrottle = new LoginThrottle({ windowMs: LOGIN_RATE_WINDOW, maxFailures: LOGIN_RATE_MAX, maxEntries: LOGIN_RATE_MAP_LIMIT });
const loginAccountThrottle = new LoginThrottle({ windowMs: LOGIN_RATE_WINDOW, maxFailures: LOGIN_ACCOUNT_RATE_MAX, maxEntries: LOGIN_RATE_MAP_LIMIT });
const loginIpThrottle = new LoginThrottle({ windowMs: LOGIN_RATE_WINDOW, maxFailures: LOGIN_IP_RATE_MAX, maxEntries: LOGIN_RATE_MAP_LIMIT });
const PASSWORD_SELF_SERVICE_DISABLED_MESSAGE = '密码由管理员统一维护，请联系管理员重置';
const PASSWORD_RESET_REQUEST_ACCEPTED_MESSAGE = '如果邮箱已注册，验证码已发送，请查收邮箱';

startCleanupInterval(() => {
    const now = Date.now();
    loginPairThrottle.sweep(now);
    loginAccountThrottle.sweep(now);
    loginIpThrottle.sweep(now);
}, 60_000);

function normalizeRateUsername(username) {
    const normalized = String(username || '').trim().toLowerCase();
    return normalized || '*';
}

function resolveLoginIdentifier(body: any = {}) {
    return String(body?.identifier || body?.username || body?.email || '').trim();
}

function rejectPasswordSelfService(res, locale: unknown = 'zh-CN') {
    return res.status(403).json({
        success: false,
        msg: pickLocalizedText(
            locale,
            PASSWORD_SELF_SERVICE_DISABLED_MESSAGE,
            'Passwords are managed by your administrator; please contact an administrator to reset your password'
        ),
    });
}

export function isPasswordSelfServiceEnabled() {
    return config.registration.passwordResetEnabled !== false;
}

function buildLoginRateKey(ip, username = '') {
    return `${String(ip || 'unknown')}|${normalizeRateUsername(username)}`;
}

function safeClone(value) {
    if (value === undefined) return undefined;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

function appendManagedSyncHistory(req, payload: any = {}) {
    return jobStore.appendBatch({
        type: 'user_sync',
        action: String(payload.action || 'managed_sync'),
        output: safeClone(payload.output || {}) || { summary: { total: 0, success: 0, failed: 0 }, results: [] },
        actor: req.user?.username || req.user?.role || 'unknown',
        requestSnapshot: safeClone(payload.requestSnapshot || {}) || {},
    });
}

function buildLoginIpKey(ip) {
    return String(ip || 'unknown');
}

/** Address + account, and address-wide, buckets (password, 2FA and passkey flows). */
function getLoginRateState(ip, username = '') {
    const now = Date.now();
    const pair = loginPairThrottle.state(buildLoginRateKey(ip, username), now);
    const address = loginIpThrottle.state(buildLoginIpKey(ip), now);
    return {
        blocked: pair.blocked || address.blocked,
        retryAfterMs: Math.max(pair.retryAfterMs, address.retryAfterMs),
    };
}

function recordLoginFailure(ip, username = '') {
    const now = Date.now();
    loginPairThrottle.recordFailure(buildLoginRateKey(ip, username), now);
    loginIpThrottle.recordFailure(buildLoginIpKey(ip), now);
}

function clearLoginRate(ip, username = '') {
    loginPairThrottle.clear(buildLoginRateKey(ip, username));
    // Also clear fallback bucket to avoid stale lock from legacy-password login attempts.
    if (normalizeRateUsername(username) !== '*') {
        loginPairThrottle.clear(buildLoginRateKey(ip, ''));
    }
    // The address-wide bucket is deliberately kept: one valid account must not
    // reset the counter for guesses against other accounts.
}

/** Account-wide bucket, applied to password sign-in only (passkeys cannot be guessed). */
function getAccountLoginRateState(username = '') {
    return loginAccountThrottle.state(normalizeRateUsername(username));
}

function recordAccountLoginFailure(username = '') {
    return loginAccountThrottle.recordFailure(normalizeRateUsername(username));
}

function clearAccountLoginRate(username = '') {
    loginAccountThrottle.clear(normalizeRateUsername(username));
}

function pruneBoundedRateMap(
    attempts: Map<string, { count: number; firstAttempt: number }>,
    windowMs: number,
    now: number
): void {
    for (const [key, entry] of attempts) {
        if (now - entry.firstAttempt > windowMs) {
            attempts.delete(key);
        }
    }
}

export function checkBoundedRateLimit(
    attempts: Map<string, { count: number; firstAttempt: number }>,
    windowMs: number,
    maxAttempts: number,
    mapLimit: number,
    key: string,
    now: number = Date.now()
): boolean {
    const normalizedKey = String(key || 'unknown');
    const data = attempts.get(normalizedKey);
    if (!data || now - data.firstAttempt > windowMs) {
        if (data) {
            attempts.delete(normalizedKey);
        }
        if (attempts.size >= mapLimit) {
            pruneBoundedRateMap(attempts, windowMs, now);
        }
        while (attempts.size >= mapLimit) {
            const oldestKey = attempts.keys().next().value;
            if (oldestKey === undefined) break;
            attempts.delete(oldestKey);
        }
        if (attempts.size >= mapLimit) {
            return false;
        }
        attempts.set(normalizedKey, { count: 1, firstAttempt: now });
        return true;
    }
    attempts.delete(normalizedKey);
    data.count += 1;
    attempts.set(normalizedKey, data);
    return data.count <= maxAttempts;
}

// --- Register rate limiter ---
const REGISTER_RATE_WINDOW = 60 * 60 * 1000; // 1 hour
const REGISTER_RATE_MAX = 5;
const REGISTER_RATE_MAP_LIMIT = 10000;
const registerAttempts = new Map<string, { count: number; firstAttempt: number }>();

startCleanupInterval(() => {
    pruneBoundedRateMap(registerAttempts, REGISTER_RATE_WINDOW, Date.now());
}, 60_000);

function checkRegisterRate(ip) {
    return checkBoundedRateLimit(registerAttempts, REGISTER_RATE_WINDOW, REGISTER_RATE_MAX, REGISTER_RATE_MAP_LIMIT, ip);
}
// --- End rate limiters ---

// --- Password reset rate limiter ---
const RESET_RATE_WINDOW = 60 * 60 * 1000; // 1 hour
const RESET_RATE_MAX = 8;
const RESET_RATE_MAP_LIMIT = 10000;
const resetAttempts = new Map<string, { count: number; firstAttempt: number }>();

startCleanupInterval(() => {
    pruneBoundedRateMap(resetAttempts, RESET_RATE_WINDOW, Date.now());
}, 60_000);

function checkResetRate(ip) {
    return checkBoundedRateLimit(resetAttempts, RESET_RATE_WINDOW, RESET_RATE_MAX, RESET_RATE_MAP_LIMIT, ip);
}

// --- Verification code rate limiter ---
const VERIFY_RATE_WINDOW = 15 * 60 * 1000; // 15 minutes
const VERIFY_RATE_MAX = 10;
const VERIFY_RATE_MAP_LIMIT = 10000;
const verifyAttempts = new Map<string, { count: number; firstAttempt: number }>();

startCleanupInterval(() => {
    pruneBoundedRateMap(verifyAttempts, VERIFY_RATE_WINDOW, Date.now());
}, 60_000);

function checkVerifyRate(ip) {
    return checkBoundedRateLimit(verifyAttempts, VERIFY_RATE_WINDOW, VERIFY_RATE_MAX, VERIFY_RATE_MAP_LIMIT, ip);
}

function buildUserAuditDetails(target, extra: any = {}) {
    const fallbackEmail = normalizeEmailInput(target?.email);
    const fallbackSubscriptionEmail = normalizeEmailInput(
        Object.prototype.hasOwnProperty.call(target || {}, 'subscriptionEmail')
            ? target?.subscriptionEmail
            : target?.email
    );
    const email = normalizeEmailInput(
        Object.prototype.hasOwnProperty.call(extra, 'email')
            ? extra.email
            : (fallbackEmail || fallbackSubscriptionEmail)
    ) || fallbackEmail || fallbackSubscriptionEmail;
    const subscriptionEmail = normalizeEmailInput(
        Object.prototype.hasOwnProperty.call(extra, 'subscriptionEmail')
            ? extra.subscriptionEmail
            : (fallbackSubscriptionEmail || email)
    );

    return {
        ...extra,
        targetUserId: extra.targetUserId || target?.id || '',
        targetUsername: extra.targetUsername || target?.username || '',
        email,
        subscriptionEmail,
    };
}

export function getRegistrationStatus() {
    return {
        enabled: config.registration.enabled === true,
        inviteOnlyEnabled: systemSettingsStore.getRegistration().inviteOnlyEnabled === true,
        passwordResetEnabled: isPasswordSelfServiceEnabled(),
    };
}

/**
 * POST /api/auth/login
 * 支持两种模式:
 *   1. username/email + password (新版多用户)
 *   2. password only (向后兼容旧版单密码)
 */
router.post('/login', async (req, res) => {
    const locale = resolveRequestLocale(req);
    const clientIp = resolveClientIp(req);
    const loginIdentifier = resolveLoginIdentifier(req.body);
    const normalizedLoginEmail = normalizeEmailInput(loginIdentifier);
    const auditBase = {
        ip: clientIp,
        username: loginIdentifier || '(none)',
        ...(normalizedLoginEmail && isValidEmail(normalizedLoginEmail) ? { email: normalizedLoginEmail } : {}),
    };
    const rateState = getLoginRateState(clientIp, loginIdentifier);
    const accountRateState = getAccountLoginRateState(loginIdentifier);
    if (rateState.blocked || accountRateState.blocked) {
        appendSecurityAudit('login_rate_limited', req, {
            ...auditBase,
            ...(accountRateState.blocked ? { scope: 'account' } : {}),
        });
        return res.status(429).json({
            success: false,
            msg: pickLocalizedText(
                locale,
                `登录尝试过于频繁，请 ${LOGIN_RATE_WINDOW_MINUTES} 分钟后再试`,
                `Too many sign-in attempts. Try again in ${LOGIN_RATE_WINDOW_MINUTES} minutes.`
            ),
        });
    }

    let result;
    try {
        result = await createLoginSession(req.body);
    } catch (error) {
        console.error('[Auth] Login failed unexpectedly:', error);
        return res.status(500).json({
            success: false,
            msg: pickLocalizedText(locale, '登录失败，请稍后再试', 'Sign-in failed. Please try again later.'),
        });
    }
    if (!result.success) {
        recordLoginFailure(clientIp, loginIdentifier);
        if (result.reason === 'invalid_credentials' && recordAccountLoginFailure(loginIdentifier)) {
            appendSecurityAudit('login_account_locked', req, {
                ...auditBase,
                ...(result.audit || {}),
                windowMinutes: LOGIN_RATE_WINDOW_MINUTES,
            });
        }
        const failState = getLoginRateState(clientIp, loginIdentifier);
        if (failState.blocked || getAccountLoginRateState(loginIdentifier).blocked) {
            appendSecurityAudit('login_rate_limited', req, {
                ...auditBase,
                ...(result.audit || {}),
            });
            return res.status(429).json({
                success: false,
                msg: pickLocalizedText(
                    locale,
                    `登录尝试过于频繁，请 ${LOGIN_RATE_WINDOW_MINUTES} 分钟后再试`,
                    `Too many sign-in attempts. Try again in ${LOGIN_RATE_WINDOW_MINUTES} minutes.`
                ),
            });
        }

        if (result.reason === 'email_not_verified') {
            appendSecurityAudit('login_denied_email_unverified', req, {
                ...auditBase,
                ...(result.audit || {}),
            });
            return res.status(403).json({
                success: false,
                msg: pickLocalizedText(locale, '邮箱尚未验证，请先完成邮箱验证', 'Email not verified. Verify your email address first.'),
                needVerify: true,
                email: result.email,
            });
        }
        if (result.reason === 'two_factor_required') {
            clearLoginRate(clientIp, loginIdentifier);
            appendSecurityAudit('login_two_factor_challenge_issued', req, {
                ...auditBase,
                ...(result.audit || {}),
            });
            return res.status(200).json({
                success: false,
                msg: pickLocalizedText(locale, '请输入 2FA 验证码完成登录', 'Enter your 2FA verification code to complete sign-in'),
                needTwoFactor: true,
                challengeToken: result.challengeToken,
                email: result.email,
            });
        }
        if (result.reason === 'user_disabled') {
            appendSecurityAudit('login_denied_user_disabled', req, {
                ...auditBase,
                ...(result.audit || {}),
            });
            return res.status(403).json({
                success: false,
                msg: pickLocalizedText(locale, '账号待审核，请等待管理员审核通过后再登录', 'Account pending approval. Wait for administrator review before signing in.'),
            });
        }
        if (result.reason === 'guest_login_forbidden') {
            appendSecurityAudit('login_denied_guest_account', req, {
                ...auditBase,
                ...(result.audit || {}),
            });
            return res.status(403).json({
                success: false,
                msg: pickLocalizedText(locale, '访客体验账号仅限节点订阅使用，禁止登录 Web 管理后台', 'Guest accounts are restricted to node subscriptions and cannot sign in to the web console.'),
            });
        }

        appendSecurityAudit('login_failed', req, {
            ...auditBase,
            ...(result.audit || {}),
        });
        return res.status(401).json({
            success: false,
            msg: pickLocalizedText(locale, '用户名、邮箱或密码错误', 'Invalid username, email, or password'),
        });
    }

    req.user = {
        userId: result.audit?.userId || '',
        username: result.audit?.username || result.user?.username || loginIdentifier || '',
        role: result.audit?.role || result.user?.role || 'user',
    };
    appendSecurityAudit('login_success', req, { ip: clientIp, ...result.audit });
    const clearIdentifiers = new Set([
        loginIdentifier,
        result.audit?.username,
        result.audit?.email,
    ].map((value) => String(value || '').trim()).filter(Boolean));
    clearIdentifiers.forEach((value) => {
        clearLoginRate(clientIp, value);
        clearAccountLoginRate(value);
    });
    res.json({
        success: true,
        token: result.token,
        persistent: result.persistent === true,
        user: result.user,
    });
});

/**
 * GET /api/auth/check
 * 验证 JWT 是否有效, 返回用户信息（持久化登录在活跃访问时自动续期）
 */
router.get('/check', (req, res) => {
    try {
        const result = validateSession(req.headers.authorization, { locale: resolveRequestLocale(req) });
        res.json({
            success: true,
            user: result.user,
            ...(result.refreshedToken ? { token: result.refreshedToken } : {}),
            ...(result.persistent === true ? { persistent: true } : {}),
        });
    } catch {
        res.status(401).json({ success: false });
    }
});

router.get('/bootstrap', authMiddleware, anyRole, async (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        return res.json({
            success: true,
            obj: await buildAppBootstrapPayload(req.user || null, {
                profile: req.query?.profile,
            }),
        });
    } catch (error) {
        const httpError = toHttpError(
            error,
            500,
            pickLocalizedText(locale, '加载应用首包失败', 'Failed to load application bootstrap payload')
        );
        return res.status(httpError.status).json({
            success: false,
            msg: httpError.message,
        });
    }
});

// ── Registration Routes ─────────────────────────────────────

router.get('/registration-status', (req, res) => {
    return res.json({
        success: true,
        obj: getRegistrationStatus(),
    });
});

/**
 * POST /api/auth/register — 用户自助注册
 */
router.post('/register', async (req, res) => {
    const locale = resolveRequestLocale(req);
    const registrationStatus = getRegistrationStatus();
    if (!registrationStatus.enabled) {
        return res.status(403).json({
            success: false,
            msg: pickLocalizedText(locale, '注册功能已关闭', 'Registration is currently disabled'),
        });
    }

    const clientIp = resolveClientIp(req);
    if (!checkRegisterRate(clientIp)) {
        appendSecurityAudit('register_rate_limited', req, { ip: clientIp });
        return res.status(429).json({
            success: false,
            msg: pickLocalizedText(locale, '注册尝试过于频繁，请稍后再试', 'Too many registration attempts, please try again later'),
        });
    }

    try {
        const result = await registerUser(req.body, {
            inviteOnlyEnabled: registrationStatus.inviteOnlyEnabled,
            locale,
        });

        if (result.requireEmailVerification !== false) {
            appendSecurityAudit('verification_email_sent', req, {
                ip: clientIp,
                username: result.username,
                email: result.email,
                type: 'register',
            });
        }
        appendSecurityAudit('user_registered', req, {
            ip: clientIp,
            username: result.username,
            email: result.email,
            inviteOnlyEnabled: registrationStatus.inviteOnlyEnabled,
            invitePreview: result.invite?.preview || '',
            inviteUsageLimit: Number(result.invite?.usageLimit || 0),
            inviteSubscriptionDays: Number(result.invite?.subscriptionDays || 0),
            subscriptionProvisioned: result.subscriptionProvisioned === true,
            provisionError: result.provisionError || '',
        });
        res.json({
            success: true,
            msg: result.requireEmailVerification === false
                ? (result.subscriptionProvisioned === false
                    ? pickLocalizedText(
                        locale,
                        '注册成功，现在可以直接登录。如订阅未显示，请联系管理员检查。',
                        'Registration successful; you can sign in now. If your subscription does not appear, contact an administrator.'
                    )
                    : pickLocalizedText(locale, '注册成功，现在可以直接登录。', 'Registration successful; you can sign in now.'))
                : pickLocalizedText(
                    locale,
                    '注册成功，请查收邮箱验证码。验证后需等待管理员审核通过才能登录。',
                    'Registration successful. Check your email for the verification code; after verification, wait for administrator approval.'
                ),
            email: result.user.email,
            requireEmailVerification: result.requireEmailVerification !== false,
            subscriptionProvisioned: result.subscriptionProvisioned === true,
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '注册失败', 'Registration failed'));
        if (error.code === 'VERIFICATION_EMAIL_SEND_FAILED') {
            appendSecurityAudit('verification_email_failed', req, {
                ip: clientIp,
                username: error.details?.username || String(req.body?.username || '').trim(),
                email: error.details?.email || normalizeEmailInput(req.body?.email),
                type: error.details?.type || 'register',
                error: error.details?.error || error.message,
            });
        }
        res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/verify-email — 邮箱验证
 */
router.post('/verify-email', (req, res) => {
    const locale = resolveRequestLocale(req);
    const clientIp = resolveClientIp(req);
    if (!checkVerifyRate(clientIp)) {
        appendSecurityAudit('verify_email_rate_limited', req, { ip: clientIp });
        return res.status(429).json({
            success: false,
            msg: pickLocalizedText(locale, '验证尝试过于频繁，请稍后再试', 'Too many verification attempts, please try again later'),
        });
    }
    try {
        const result = verifyEmailCode(req.body, { locale });
        if (result.alreadyVerified) {
            return res.json({ success: true, msg: pickLocalizedText(locale, '邮箱已验证', 'Email is already verified') });
        }

        appendSecurityAudit('email_verified', req, {
            email: result.email,
            username: result.user.username,
        });
        res.json({ success: true, msg: pickLocalizedText(locale, '邮箱验证成功，请登录', 'Email verified successfully, please sign in') });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '邮箱验证失败', 'Email verification failed'));
        res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/resend-code — 重发验证码
 */
router.post('/resend-code', async (req, res) => {
    const locale = resolveRequestLocale(req);
    const clientIp = resolveClientIp(req);
    if (!checkRegisterRate(clientIp)) {
        return res.status(429).json({
            success: false,
            msg: pickLocalizedText(locale, '请求过于频繁，请稍后再试', 'Too many requests, please try again later'),
        });
    }

    try {
        const result = await resendVerificationCode(req.body, { locale });
        if (result.alreadyVerified) {
            return res.status(400).json({
                success: false,
                msg: pickLocalizedText(
                    locale,
                    '当前无需重发验证码，请确认是否已发起注册',
                    'Verification code cannot be resent; please check if registration was initiated'
                ),
            });
        }

        appendSecurityAudit('verification_email_sent', req, {
            ip: clientIp,
            username: result.user.username,
            email: result.email,
            type: 'resend',
        });
        return res.json({
            success: true,
            msg: pickLocalizedText(locale, '验证码已重新发送', 'Verification code resent'),
        });
    } catch (err) {
        const error = toHttpError(err, 500, pickLocalizedText(locale, '验证码重发失败', 'Failed to resend verification code'));
        if (error.code === 'VERIFICATION_EMAIL_SEND_FAILED') {
            appendSecurityAudit('verification_email_failed', req, {
                ip: clientIp,
                username: error.details?.username || '',
                email: error.details?.email || normalizeEmailInput(req.body?.email),
                type: error.details?.type || 'resend',
                error: error.details?.error || error.message,
            });
        }
        res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/forgot-password — 发送密码重置验证码
 */
router.post('/forgot-password', async (req, res) => {
    const locale = resolveRequestLocale(req);
    if (!isPasswordSelfServiceEnabled()) {
        return rejectPasswordSelfService(res, locale);
    }
    const clientIp = resolveClientIp(req);
    if (!checkResetRate(clientIp)) {
        appendSecurityAudit('password_reset_request_rate_limited', req, { ip: clientIp });
        return res.status(429).json({
            success: false,
            msg: pickLocalizedText(locale, '请求过于频繁，请稍后再试', 'Too many requests, please try again later'),
        });
    }

    const acceptedMessage = pickLocalizedText(
        locale,
        PASSWORD_RESET_REQUEST_ACCEPTED_MESSAGE,
        'If the email is registered, a verification code has been sent'
    );
    try {
        const result = await requestPasswordReset(req.body, { locale });
        if (!result.hidden) {
            appendSecurityAudit('password_reset_email_sent', req, {
                email: result.email,
                username: result.user.username,
            });
            appendSecurityAudit('password_reset_code_sent', req, {
                email: result.email,
                username: result.user.username,
            });
        }
        return res.json({ success: true, msg: acceptedMessage });
    } catch (err) {
        const fallbackError = pickLocalizedText(locale, '发送失败', 'Failed to send');
        const error = toHttpError(err, 500, fallbackError);
        if (error.code === 'PASSWORD_RESET_EMAIL_SEND_FAILED') {
            appendSecurityAudit('password_reset_email_failed', req, {
                email: error.details?.email || normalizeEmailInput(req.body?.email),
                username: error.details?.username || '',
                error: error.details?.error || error.message,
            });
            // Keep the public response identical so the endpoint cannot be used to enumerate emails.
            return res.json({ success: true, msg: acceptedMessage });
        }
        return res.status(error.status).json({ success: false, msg: error.message || fallbackError });
    }
});

/**
 * POST /api/auth/reset-password — 使用邮箱验证码重置密码
 */
router.post('/reset-password', (req, res) => {
    const locale = resolveRequestLocale(req);
    if (!isPasswordSelfServiceEnabled()) {
        return rejectPasswordSelfService(res, locale);
    }
    const clientIp = resolveClientIp(req);
    if (!checkVerifyRate(clientIp)) {
        appendSecurityAudit('password_reset_verify_rate_limited', req, { ip: clientIp });
        return res.status(429).json({
            success: false,
            msg: pickLocalizedText(locale, '重置尝试过于频繁，请稍后再试', 'Too many reset attempts, please try again later'),
        });
    }
    try {
        const result = resetPasswordWithCode(req.body, { locale });
        appendSecurityAudit('password_reset_completed', req, {
            email: result.email,
            username: result.user.username,
        });
        return res.json({
            success: true,
            msg: pickLocalizedText(locale, '密码重置成功，请使用新密码登录', 'Password reset successful; sign in with your new password'),
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '密码重置失败', 'Password reset failed'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

// ── User Management Routes (operator+ for regular users, admin for staff) ──

function assertOperatorCanManageUserTargets(
    req: any,
    res: any,
    options: {
        requestedRole?: unknown;
        targetIds?: unknown[];
    } = {},
): boolean {
    if (req.user?.role === 'admin') {
        return true;
    }

    const locale = resolveRequestLocale(req);
    if (options.requestedRole !== undefined && options.requestedRole !== null) {
        const requestedRole = String(options.requestedRole).trim().toLowerCase();
        if (requestedRole && requestedRole !== 'user') {
            res.status(403).json({
                success: false,
                msg: pickLocalizedText(
                    locale,
                    '仅超级管理员可创建或修改管理角色账号',
                    'Only administrators can assign or modify staff account roles'
                ),
            });
            return false;
        }
    }

    const targetIds = Array.isArray(options.targetIds) ? options.targetIds : [];
    for (const rawId of targetIds) {
        const idText = String(rawId || '');
        const target = (idText ? userStore.getById(idText) : null)
            || (idText.trim() ? userStore.getById(idText.trim()) : null);
        if (target && target.role !== 'user') {
            res.status(403).json({
                success: false,
                msg: pickLocalizedText(
                    locale,
                    '仅超级管理员可管理非普通用户账号（admin / operator / auditor）',
                    'Only administrators can manage staff accounts (admin, operator, or auditor)'
                ),
            });
            return false;
        }
    }

    return true;
}

/**
 * GET /api/auth/users — 获取用户列表（支持服务端筛选与分页）
 * Query: page (default 1), pageSize (default 50, max 200), search, status, groupId, role
 */
router.get('/users', authMiddleware, auditorOrAbove, (req, res) => {
    const allUsers = listUsers();
    const search = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
    const groupFilter = String(req.query.groupId || 'all').trim();
    const roleFilter = String(req.query.role || 'all').trim().toLowerCase();

    const lifecycleStates = lifecycleStateStore.getAllUserStates?.() || {};
    const enriched = allUsers.map((u: any) => {
        const subEmail = String(u?.subscriptionEmail || u?.email || '').trim().toLowerCase();
        const ls = subEmail ? lifecycleStates[subEmail] : null;
        return {
            ...u,
            autoSuspendedReason: ls?.autoSuspendedReason || null,
        };
    });

    const filtered = enriched.filter((u: any) => {
        if (roleFilter === 'user' && String(u.role || 'user') !== 'user') return false;
        if (roleFilter === 'staff' && String(u.role || 'user') === 'user') return false;
        if (search) {
            const hay = `${u.username || ''} ${u.email || ''} ${u.subscriptionEmail || ''}`.toLowerCase();
            if (!hay.includes(search)) return false;
        }
        if (statusFilter === 'enabled' && u.enabled === false) return false;
        if (statusFilter === 'disabled' && u.enabled !== false) return false;
        if (statusFilter === 'pending' && (u.enabled !== false || u.emailVerified === true)) return false;
        if (statusFilter === 'auto_suspended' && !u.autoSuspendedReason) return false;
        if (statusFilter === 'guest' && u.isGuest !== true) return false;
        if (groupFilter && groupFilter !== 'all') {
            if (groupFilter === 'ungrouped' && String(u.groupId || '').trim() !== '') return false;
            if (groupFilter !== 'ungrouped' && String(u.groupId || '').trim() !== groupFilter) return false;
        }
        return true;
    });

    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const pageSize = Math.min(200, Math.max(1, Math.floor(Number(req.query.pageSize) || 50)));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const start = (page - 1) * pageSize;
    const obj = filtered.slice(start, start + pageSize);

    const nonStaff = enriched.filter((u: any) => String(u.role || 'user') === 'user');
    const summaryCounts = {
        totalUsers: nonStaff.length,
        enabled: nonStaff.filter((u: any) => u.enabled !== false).length,
        disabled: nonStaff.filter((u: any) => u.enabled === false).length,
        pending: nonStaff.filter((u: any) => u.enabled === false && !u.emailVerified).length,
        autoSuspended: nonStaff.filter((u: any) => Boolean(u.autoSuspendedReason)).length,
        guest: nonStaff.filter((u: any) => u.isGuest === true).length,
    };

    res.json({ success: true, obj, total, page, pageSize, totalPages, summaryCounts });
});

/**
 * POST /api/auth/users — 创建新用户
 */
router.post('/users', authMiddleware, operatorOrAbove, (req, res) => {
    if (!assertOperatorCanManageUserTargets(req, res, { requestedRole: req.body?.role })) {
        return;
    }
    const locale = resolveRequestLocale(req);
    try {
        const result = createManagedUser(req.body, { locale });
        appendSecurityAudit('user_created', req, result.audit);
        res.json({ success: true, obj: result.user });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '创建用户失败', 'Failed to create user'));
        res.status(error.status).json({ success: false, msg: error.message });
    }
});

// ── Bulk enable/disable users ──
router.post('/users/bulk-set-enabled', authMiddleware, operatorOrAbove, async (req, res) => {
    if (!assertOperatorCanManageUserTargets(req, res, {
        targetIds: Array.isArray(req.body?.userIds) ? req.body.userIds : [],
    })) {
        return;
    }
    const locale = resolveRequestLocale(req);
    try {
        const result = await bulkSetUsersEnabled(
            req.body,
            String(req.user?.username || 'admin'),
            { locale }
        );
        invalidatePublicSubCache();
        const syncHistoryIds = [];
        result.results = result.results.map((item) => {
            if (!item?.success || item?.partialFailure !== true || !item.target) return item;
            const jobPayload = buildManagedUserSyncJobPayload({
                operation: 'set_enabled',
                target: item.target,
                subscriptionEmail: item.subscriptionEmail,
                enabled: item.enabled,
                clientSync: item.clientSync,
                deployment: item.deployment,
            });
            if (Number(jobPayload.output?.summary?.failed || 0) <= 0) return item;
            const historyEntry = appendManagedSyncHistory(req, jobPayload);
            syncHistoryIds.push(historyEntry.id);
            return {
                ...item,
                syncHistoryId: historyEntry.id,
            };
        });
        result.results.forEach((item) => {
            if (!item?.success || !item.target) return;
            const syncFailureCount = Number(item.clientSync?.failed || 0) + Number(item.deployment?.failed || 0);
            appendSecurityAudit(item.enabled ? 'user_enabled' : 'user_disabled', req, buildUserAuditDetails(item.target, {
                targetUserId: item.target.id,
                targetUsername: item.target.username,
                enabled: item.enabled,
                subscriptionEmail: item.subscriptionEmail,
                syncFailureCount,
                syncHistoryId: item.syncHistoryId || '',
                viaBulkAction: true,
            }));
        });
        const zhAction = result.enabled ? '启用' : '停用';
        const enAction = result.enabled ? 'Enabled' : 'Disabled';
        const summaryMessage = result.partialFailureCount > 0
            ? pickLocalizedText(
                locale,
                `已${zhAction} ${result.successCount}/${result.total} 个用户，其中 ${result.partialFailureCount} 个用户存在节点同步异常，可在任务历史中重试`,
                `${enAction} ${result.successCount}/${result.total} users; ${result.partialFailureCount} had node sync failures (retry in task history)`
            )
            : pickLocalizedText(
                locale,
                `已${zhAction} ${result.successCount}/${result.total} 个用户`,
                `${enAction} ${result.successCount}/${result.total} users`
            );
        return res.json({
            success: true,
            msg: summaryMessage,
            obj: {
                items: result.results,
                syncHistoryIds,
            },
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '批量更新用户状态失败', 'Failed to bulk update user status'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

// ── Bulk update users (group / expiry / traffic quota) ──
router.post('/users/bulk-update', authMiddleware, operatorOrAbove, async (req, res) => {
    if (!assertOperatorCanManageUserTargets(req, res, {
        targetIds: Array.isArray(req.body?.userIds) ? req.body.userIds : [],
    })) {
        return;
    }
    const locale = resolveRequestLocale(req);
    try {
        const result = await bulkUpdateUsers(
            req.body || {},
            String(req.user?.username || 'admin'),
            { locale, actorRole: req.user?.role }
        );
        invalidatePublicSubCache();
        appendSecurityAudit('users_bulk_updated', req, {
            total: result.total,
            successCount: result.successCount,
            failedCount: result.failedCount,
            fields: result.appliedFields,
        });
        return res.json({
            success: true,
            msg: pickLocalizedText(
                locale,
                `批量更新完成：成功 ${result.successCount}/${result.total}`,
                `Bulk update completed: ${result.successCount}/${result.total} succeeded`
            ),
            obj: result,
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '批量更新用户失败', 'Failed to bulk update users'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

// ── CSV export users ──
router.get('/users/export', authMiddleware, auditorOrAbove, (req, res) => {
    const csv = buildUsersCsv();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${buildUsersExportFilename()}"`);
    return res.send(csv);
});

/**
 * PUT /api/auth/users/:id — 更新用户信息
 */
router.put('/users/:id', authMiddleware, operatorOrAbove, async (req, res) => {
    if (!assertOperatorCanManageUserTargets(req, res, {
        requestedRole: req.body?.role,
        targetIds: [req.params.id],
    })) {
        return;
    }
    const locale = resolveRequestLocale(req);
    try {
        const result = await updateManagedUser(
            req.params.id,
            req.body,
            String(req.user?.username || 'admin'),
            { locale }
        );
        invalidatePublicSubCache();
        appendSecurityAudit('user_updated', req, buildUserAuditDetails(result.user, {
            targetUser: result.user.username,
            previousSubscriptionEmail: result.target?.subscriptionEmail || '',
            subscriptionMigrationChanged: result.subscriptionMigration?.fromEmail !== result.subscriptionMigration?.toEmail,
        }));
        res.json({ success: true, obj: result.user });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '更新用户失败', 'Failed to update user'));
        res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * PUT /api/auth/users/:id/subscription-binding — 管理员绑定用户订阅邮箱
 */
router.put('/users/:id/subscription-binding', authMiddleware, operatorOrAbove, async (req, res) => {
    if (!assertOperatorCanManageUserTargets(req, res, { targetIds: [req.params.id] })) {
        return;
    }
    const locale = resolveRequestLocale(req);
    try {
        const result = await updateUserSubscriptionBinding(
            req.params.id,
            req.body,
            String(req.user?.username || 'admin'),
            { locale }
        );
        invalidatePublicSubCache();
        appendSecurityAudit('user_subscription_binding_updated', req, buildUserAuditDetails(result.updated, {
            targetUserId: result.target.id,
            targetUsername: result.target.username,
            subscriptionEmail: result.updated?.subscriptionEmail || '',
            previousSubscriptionEmail: result.target?.subscriptionEmail || '',
        }));
        return res.json({
            success: true,
            obj: result.updated,
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '更新订阅绑定失败', 'Failed to update subscription binding'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * PUT /api/auth/users/:id/set-enabled — 启用/停用用户
 */
router.put('/users/:id/set-enabled', authMiddleware, operatorOrAbove, async (req, res) => {
    if (!assertOperatorCanManageUserTargets(req, res, { targetIds: [req.params.id] })) {
        return;
    }
    const locale = resolveRequestLocale(req);
    try {
        const result = await setManagedUserEnabled(
            req.params.id,
            req.body,
            String(req.user?.username || 'admin'),
            { locale }
        );
        const syncFailureCount = Number(result.clientSync?.failed || 0) + Number(result.deployment?.failed || 0);
        const syncJobPayload = buildManagedUserSyncJobPayload({
            operation: 'set_enabled',
            target: result.target,
            subscriptionEmail: result.subscriptionEmail,
            enabled: result.enabled,
            clientSync: result.clientSync,
            deployment: result.deployment,
        });
        const syncHistory = syncFailureCount > 0
            ? appendManagedSyncHistory(req, syncJobPayload)
            : null;
        const syncMessage = syncFailureCount > 0
            ? pickLocalizedText(
                locale,
                `用户已${result.enabled ? '启用' : '停用'}，但有 ${syncFailureCount} 项节点同步失败，可在任务历史中重试`,
                `User ${result.enabled ? 'enabled' : 'disabled'}, with ${syncFailureCount} node sync failures (retry in task history)`
            )
            : pickLocalizedText(
                locale,
                `用户已${result.enabled ? '启用' : '停用'}`,
                `User ${result.enabled ? 'enabled' : 'disabled'}`
            );
        appendSecurityAudit(result.enabled ? 'user_enabled' : 'user_disabled', req, buildUserAuditDetails(result.updated, {
            targetUserId: result.target.id,
            targetUsername: result.target.username,
            enabled: result.enabled,
            syncFailureCount,
            syncHistoryId: syncHistory?.id || '',
        }));
        invalidatePublicSubCache();
        return res.json({
            success: true,
            msg: syncMessage,
            obj: {
                ...result.updated,
                partialFailure: result.partialFailure,
                clientSync: result.clientSync,
                deployment: result.deployment,
                syncHistoryId: syncHistory?.id || '',
            },
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '更新用户状态失败', 'Failed to update user status'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * PUT /api/auth/users/:id/update-expiry — 更新用户所有客户端的到期时间
 */
router.put('/users/:id/update-expiry', authMiddleware, operatorOrAbove, async (req, res) => {
    if (!assertOperatorCanManageUserTargets(req, res, { targetIds: [req.params.id] })) {
        return;
    }
    const locale = resolveRequestLocale(req);
    try {
        const result = await updateManagedUserExpiry(
            req.params.id,
            req.body,
            String(req.user?.username || 'admin'),
            { locale }
        );
        invalidatePublicSubCache();
        const syncJobPayload = buildManagedUserSyncJobPayload({
            operation: 'update_expiry',
            target: result.target,
            subscriptionEmail: result.subscriptionEmail,
            enabled: result.target?.enabled !== false,
            clientSync: null,
            deployment: result.deployment,
        });
        const syncHistory = Number(result.deployment?.failed || 0) > 0
            ? appendManagedSyncHistory(req, syncJobPayload)
            : null;
        appendSecurityAudit('user_expiry_updated', req, buildUserAuditDetails(result.target, {
            subscriptionEmail: result.subscriptionEmail,
            expiryTime: result.expiryTime,
            updated: result.deployment.updated,
            failed: result.deployment.failed,
            syncHistoryId: syncHistory?.id || '',
        }));
        return res.json({
            success: true,
            msg: Number(result.deployment?.failed || 0) > 0
                ? pickLocalizedText(
                    locale,
                    '到期时间已更新，但部分节点同步失败，可在任务历史中重试',
                    'Expiry updated, but some nodes failed to sync (retry in task history)'
                )
                : pickLocalizedText(locale, '到期时间已更新', 'Expiry updated'),
            obj: {
                ...result.deployment,
                syncHistoryId: syncHistory?.id || '',
            },
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '更新到期时间失败', 'Failed to update expiry'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/users/:id/provision-subscription
 * 一键开通订阅：绑定订阅邮箱 + 写入节点/协议策略 + 预生成持久 token。
 */
router.post('/users/:id/provision-subscription', authMiddleware, operatorOrAbove, async (req, res) => {
    if (!assertOperatorCanManageUserTargets(req, res, { targetIds: [req.params.id] })) {
        return;
    }
    const locale = resolveRequestLocale(req);
    try {
        const actor = String(req.user?.username || req.user?.role || 'admin');
        const result = await provisionManagedUserSubscription(req.params.id, req.body, actor, { locale });
        invalidatePublicSubCache();
        const { user, policy, subscription, deployment, context, target } = result;
        const syncJobPayload = buildManagedUserSyncJobPayload({
            operation: 'provision_subscription',
            target,
            subscriptionEmail: context.subscriptionEmail,
            enabled: user?.enabled !== false,
            clientSync: null,
            deployment,
        });
        const syncHistory = Number(deployment?.failed || 0) > 0
            ? appendManagedSyncHistory(req, syncJobPayload)
            : null;

        appendSecurityAudit('user_subscription_provisioned', req, buildUserAuditDetails(target, {
            subscriptionEmail: context.subscriptionEmail,
            allowedServerCount: context.allowedServerIds.length,
            allowedProtocolCount: context.allowedProtocols.length,
            expiryTime: context.expiryTime,
            limitIp: context.limitIp,
            trafficLimitBytes: context.trafficLimitBytes,
            tokenAutoIssued: context.tokenState.autoIssued,
            tokenIssueError: context.tokenState.issueError || '',
            deploymentCreated: deployment.created,
            deploymentUpdated: deployment.updated,
            deploymentSkipped: deployment.skipped,
            deploymentFailed: deployment.failed,
            syncHistoryId: syncHistory?.id || '',
        }));

        return res.json({
            success: true,
            msg: Number(deployment?.failed || 0) > 0
                ? pickLocalizedText(
                    locale,
                    '订阅已开通，但部分节点同步失败，可在任务历史中重试',
                    'Subscription provisioned, but some nodes failed to sync (retry in task history)'
                )
                : pickLocalizedText(locale, '订阅已开通', 'Subscription provisioned'),
            obj: {
                user,
                policy,
                subscription,
                deployment,
                syncHistoryId: syncHistory?.id || '',
            },
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '开通订阅失败', 'Failed to provision subscription'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * PUT /api/auth/users/:id/reset-password — 管理员重置指定用户密码
 */
router.put('/users/:id/reset-password', authMiddleware, operatorOrAbove, (req, res) => {
    if (!assertOperatorCanManageUserTargets(req, res, { targetIds: [req.params.id] })) {
        return;
    }
    const locale = resolveRequestLocale(req);
    try {
        const result = adminResetUserPassword(req.params.id, req.body, { locale });
        appendSecurityAudit('user_password_reset_by_admin', req, buildUserAuditDetails(result.target));
        return res.json({ success: true, msg: pickLocalizedText(locale, '密码已重置', 'Password reset') });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '管理员重置密码失败', 'Failed to reset user password'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * DELETE /api/auth/users/:id — 删除用户
 */
router.delete('/users/:id', authMiddleware, operatorOrAbove, async (req, res) => {
    if (!assertOperatorCanManageUserTargets(req, res, { targetIds: [req.params.id] })) {
        return;
    }
    const locale = resolveRequestLocale(req);
    try {
        const result = await deleteManagedUser(req.params.id, { locale });
        invalidatePublicSubCache();
        appendSecurityAudit('user_deleted', req, buildUserAuditDetails(result.targetUser, {
            targetUser: result.targetUser.username,
            cleanupEmails: result.cleanupEmails,
            revokedTokenCount: result.revokedTokenCount,
            removedPolicyEmails: result.removedPolicyEmails,
            cleanupError: result.cleanupError,
            clientCleanup: result.clientCleanup,
        }));
        res.json({
            success: true,
            obj: {
                revokedTokenCount: result.revokedTokenCount,
                removedPolicyEmails: result.removedPolicyEmails,
                cleanupError: result.cleanupError || null,
                clientCleanup: result.clientCleanup,
            },
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '删除用户失败', 'Failed to delete user'));
        res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * PUT /api/auth/change-password — 修改自己的密码
 */
router.put('/change-password', authMiddleware, async (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const result = await changeOwnPassword(req.body, req.user, { locale });
        const refreshedRecord = userStore.getById(result.user.id) || result.user;
        const session = createDirectUserSession(refreshedRecord, {
            rememberMe: Boolean((req as any).user?.persistent),
        });
        appendSecurityAudit('password_changed', req, buildUserAuditDetails(result.user, {
            username: result.user.username,
        }));
        res.json({
            success: true,
            msg: pickLocalizedText(locale, '密码修改成功', 'Password changed successfully'),
            token: session.token,
            persistent: session.persistent === true,
            user: session.user,
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '修改密码失败', 'Failed to change password'));
        res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/profile/send-code — 发送账户资料更新验证码
 */
router.post('/profile/send-code', authMiddleware, async (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const result = await requestOwnProfileUpdateVerification(req.body, req.user, { locale });
        return res.json({
            success: true,
            msg: pickLocalizedText(locale, '验证码已发送到当前登录邮箱', 'Verification code sent to your current login email'),
            obj: {
                email: result.verificationEmail,
                expiresAt: result.expiresAt,
            },
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '发送账户验证码失败', 'Failed to send verification code'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * PUT /api/auth/profile — 修改自己的账号资料
 */
router.put('/profile', authMiddleware, (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const result = updateOwnProfile(req.body, req.user, { locale });
        appendSecurityAudit('account_email_updated', req, buildUserAuditDetails(result.user, {
            username: result.user.username,
            previousUsername: result.previousUsername,
            previousEmail: result.previousEmail,
            previousSubscriptionEmail: result.previousSubscriptionEmail,
            subscriptionEmailSynced: result.subscriptionEmailSynced,
        }));
        res.json({
            success: true,
            msg: pickLocalizedText(locale, '账号信息已更新', 'Account information updated'),
            obj: result.user,
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '更新账号信息失败', 'Failed to update account information'));
        res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/login/2fa — 完成 2FA 登录
 */
router.post('/login/2fa', (req, res) => {
    const locale = resolveRequestLocale(req);
    const clientIp = resolveClientIp(req);
    const rateState = getLoginRateState(clientIp, '2fa_challenge');
    if (rateState.blocked) {
        appendSecurityAudit('login_rate_limited', req, { ip: clientIp, action: '2fa_verify' });
        return res.status(429).json({
            success: false,
            msg: pickLocalizedText(
                locale,
                `2FA 验证尝试过于频繁，请 ${LOGIN_RATE_WINDOW_MINUTES} 分钟后再试`,
                `Too many 2FA verification attempts. Try again in ${LOGIN_RATE_WINDOW_MINUTES} minutes.`
            ),
        });
    }

    try {
        const result = completeTwoFactorLogin(req.body, { locale });
        if (!result.success) {
            recordLoginFailure(clientIp, '2fa_challenge');
            appendSecurityAudit('login_two_factor_failed', req, result.audit || {});
            return res.status(401).json({
                success: false,
                msg: pickLocalizedText(locale, '2FA 验证码不正确或已过期', 'Invalid or expired 2FA verification code'),
            });
        }
        clearLoginRate(clientIp, '2fa_challenge');
        if (result.user?.username) {
            clearLoginRate(clientIp, result.user.username);
        }
        (req as any).user = {
            userId: result.user?.id || result.audit?.userId || '',
            username: result.user?.username || result.audit?.username || '',
            role: result.user?.role || result.audit?.role || 'user',
        };
        appendSecurityAudit('login_two_factor_success', req, result.audit || {});
        return res.json({
            success: true,
            token: result.token,
            persistent: result.persistent === true,
            user: result.user,
        });
    } catch (err) {
        recordLoginFailure(clientIp, '2fa_challenge');
        const error = toHttpError(err, 401, pickLocalizedText(locale, '2FA 验证失败', '2FA verification failed'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * GET /api/auth/2fa/status — 查询当前账号 2FA 状态
 */
router.get('/2fa/status', authMiddleware, (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        return res.json({ success: true, obj: getTwoFactorStatus(req.user, { locale }) });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '获取 2FA 状态失败', 'Failed to get 2FA status'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/2fa/setup — 生成新的 2FA 密钥(尚未启用)
 */
router.post('/2fa/setup', authMiddleware, (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const result = beginTwoFactorEnrollment(req.user, { locale });
        appendSecurityAudit('account_2fa_setup_started', req, { username: req.user?.username || '' });
        return res.json({ success: true, obj: result });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '生成 2FA 密钥失败', 'Failed to generate 2FA secret'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/2fa/enable — 校验首个验证码并启用 2FA
 */
router.post('/2fa/enable', authMiddleware, (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const result = enableTwoFactor(req.body, req.user, { locale });
        appendSecurityAudit('account_2fa_enabled', req, {
            username: req.user?.username || '',
            ...(result.audit || {}),
        });
        return res.json({
            success: true,
            msg: pickLocalizedText(locale, '2FA 已启用,请妥善保存备用码', '2FA enabled; please store your backup codes safely'),
            obj: { enabled: true, backupCodes: result.backupCodes },
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '启用 2FA 失败', 'Failed to enable 2FA'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/2fa/disable — 关闭 2FA
 */
router.post('/2fa/disable', authMiddleware, async (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const result = await disableTwoFactor(req.body, req.user, { locale });
        appendSecurityAudit('account_2fa_disabled', req, {
            username: req.user?.username || '',
            ...(result.audit || {}),
        });
        return res.json({
            success: true,
            msg: pickLocalizedText(locale, '2FA 已关闭', '2FA disabled'),
            token: result.token,
            persistent: result.persistent === true,
            obj: { enabled: false },
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '关闭 2FA 失败', 'Failed to disable 2FA'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/2fa/regenerate-backup-codes — 重新生成 2FA 备用恢复码
 */
router.post('/2fa/regenerate-backup-codes', authMiddleware, async (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const result = await regenerateTwoFactorBackupCodes(req.body, req.user, { locale });
        appendSecurityAudit('account_2fa_backup_codes_regenerated', req, {
            username: req.user?.username || '',
            ...(result.audit || {}),
        });
        return res.json({
            success: true,
            msg: pickLocalizedText(locale, '已重新生成 10 个备用码，旧备用码已作废', '10 new backup codes generated; previous codes invalidated'),
            obj: {
                backupCodes: result.backupCodes,
                remaining: result.remaining,
            },
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '重新生成备用码失败', 'Failed to regenerate backup codes'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * GET /api/auth/telegram/status — 获取当前用户的 Telegram 绑定状态
 */
router.get('/telegram/status', authMiddleware, (req, res) => {
    const stored = userStore.getById(req.user?.userId) || userStore.getByUsername(req.user?.username);
    if (!stored) {
        return res.status(404).json({ success: false, msg: 'Account not found' });
    }
    const tgSettings = systemSettingsStore.getTelegram();
    return res.json({
        success: true,
        obj: {
            bound: Boolean(String(stored.tgId || '').trim()),
            tgId: String(stored.tgId || '').trim(),
            botEnabled: tgSettings.enabled === true && tgSettings.botTokenConfigured === true,
        },
    });
});

/**
 * POST /api/auth/telegram/bind-code — 生成一次性 Telegram 绑定码（10 分钟有效）
 */
router.post('/telegram/bind-code', authMiddleware, (req, res) => {
    const locale = resolveRequestLocale(req);
    const stored = userStore.getById(req.user?.userId) || userStore.getByUsername(req.user?.username);
    if (!stored) {
        return res.status(404).json({ success: false, msg: pickLocalizedText(locale, '账号不存在', 'Account not found') });
    }
    try {
        const issued = userStore.issueTelegramBindCode(stored.id, 10 * 60 * 1000);
        appendSecurityAudit('account_telegram_bind_code_issued', req, {
            userId: stored.id,
            username: stored.username,
        });
        return res.json({
            success: true,
            msg: pickLocalizedText(locale, '已生成绑定码，请在 10 分钟内私聊 Bot 发送 /bind', 'Bind code generated; DM the bot with /bind within 10 minutes'),
            obj: issued,
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '生成绑定码失败', 'Failed to generate bind code'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * DELETE /api/auth/telegram/bind — 解绑当前账号的 Telegram
 */
router.delete('/telegram/bind', authMiddleware, (req, res) => {
    const locale = resolveRequestLocale(req);
    const stored = userStore.getById(req.user?.userId) || userStore.getByUsername(req.user?.username);
    if (!stored) {
        return res.status(404).json({ success: false, msg: pickLocalizedText(locale, '账号不存在', 'Account not found') });
    }
    userStore.setTelegramBinding(stored.id, '');
    appendSecurityAudit('account_telegram_unbound', req, {
        userId: stored.id,
        username: stored.username,
    });
    return res.json({
        success: true,
        msg: pickLocalizedText(locale, '已解绑 Telegram 账号', 'Telegram account unlinked'),
        obj: { bound: false, tgId: '' },
    });
});

// ============================================================================
// Passkey (WebAuthn / FIDO2) 路由
// ============================================================================

/**
 * GET /api/auth/passkey/list — 获取当前登录用户的 Passkey 列表
 */
router.get('/passkey/list', authMiddleware, (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const userId = req.user?.userId || req.user?.id;
        const user = userStore.getById(userId);
        const passkeys = Array.isArray(user?.passkeys) ? user.passkeys : [];
        const sanitized = passkeys.map((pk: any) => ({
            id: pk.id || pk.credentialID,
            deviceName: pk.deviceName || pk.name || pickLocalizedText(locale, '通行密钥', 'Passkey'),
            aaguid: pk.aaguid,
            createdAt: pk.createdAt,
            lastUsedAt: pk.lastUsedAt || pk.lastUsed,
            transports: pk.transports || [],
        }));
        return res.json({ success: true, obj: sanitized });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '获取 Passkey 列表失败', 'Failed to fetch passkey list'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/passkey/register-options — 生成 Passkey 注册挑战
 */
router.post('/passkey/register-options', authMiddleware, async (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const userId = req.user?.userId || req.user?.id;
        const user = userStore.getById(userId);
        if (!user) {
            return res.status(404).json({ success: false, msg: pickLocalizedText(locale, '用户不存在', 'User not found') });
        }
        const options = await createPasskeyRegistrationOptions(req, user);
        return res.json({ success: true, obj: options });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '生成 Passkey 注册挑战失败', 'Failed to generate passkey registration options'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/passkey/register-verify — 校验 Passkey 注册响应并绑定
 */
router.post('/passkey/register-verify', authMiddleware, async (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const userId = req.user?.userId || req.user?.id;
        const user = userStore.getById(userId);
        if (!user) {
            return res.status(404).json({ success: false, msg: pickLocalizedText(locale, '用户不存在', 'User not found') });
        }
        const passkeyData = await verifyPasskeyRegistration(req, user, req.body);
        userStore.addPasskey(user.id, passkeyData);
        appendSecurityAudit('passkey_registered', req, {
            username: user.username,
            passkeyId: passkeyData.id,
            deviceName: passkeyData.deviceName,
        });
        return res.json({
            success: true,
            msg: pickLocalizedText(locale, 'Passkey 通行密钥已成功添加', 'Passkey added successfully'),
            obj: {
                id: passkeyData.id,
                deviceName: passkeyData.deviceName,
                createdAt: passkeyData.createdAt,
            },
        });
    } catch (err: any) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, 'Passkey 注册校验失败', 'Failed to verify passkey registration'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/passkey/login-options — 生成 Passkey 登录挑战
 */
router.post('/passkey/login-options', async (req, res) => {
    const locale = resolveRequestLocale(req);
    const clientIp = resolveClientIp(req);
    const passkeyRateState = getLoginRateState(clientIp, 'passkey');
    if (passkeyRateState.blocked) {
        appendSecurityAudit('login_rate_limited', req, { ip: clientIp, action: 'passkey_login_options' });
        return res.status(429).json({
            success: false,
            msg: pickLocalizedText(
                locale,
                `Passkey 登录尝试过于频繁，请 ${LOGIN_RATE_WINDOW_MINUTES} 分钟后再试`,
                `Too many passkey sign-in attempts. Try again in ${LOGIN_RATE_WINDOW_MINUTES} minutes.`
            ),
        });
    }
    try {
        const identifier = String(req.body?.identifier || '').trim();
        let targetUser = undefined;
        if (identifier) {
            targetUser = userStore.getByLoginIdentifier(identifier);
        }
        const { options, challengeSessionId } = await createPasskeyLoginOptions(req, targetUser);
        return res.json({ success: true, obj: { options, challengeSessionId } });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '生成 Passkey 登录挑战失败', 'Failed to generate passkey login options'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * POST /api/auth/passkey/login-verify — 校验 Passkey 登录签名并签发 JWT
 */
router.post('/passkey/login-verify', async (req, res) => {
    const locale = resolveRequestLocale(req);
    const clientIp = resolveClientIp(req);
    const { challengeSessionId, response, rememberMe } = req.body || {};
    const passkeyRateState = getLoginRateState(clientIp, 'passkey');
    if (passkeyRateState.blocked) {
        appendSecurityAudit('login_rate_limited', req, { ip: clientIp, action: 'passkey_login' });
        return res.status(429).json({
            success: false,
            msg: pickLocalizedText(
                locale,
                `Passkey 登录尝试过于频繁，请 ${LOGIN_RATE_WINDOW_MINUTES} 分钟后再试`,
                `Too many passkey sign-in attempts. Try again in ${LOGIN_RATE_WINDOW_MINUTES} minutes.`
            ),
        });
    }

    if (!challengeSessionId || !response || !response.id) {
        return res.status(400).json({ success: false, msg: pickLocalizedText(locale, '缺少必要参数', 'Missing required parameters') });
    }

    let matchedUsername = '';
    try {
        const credentialId = response.id;
        const user = userStore.findUserByPasskeyId(credentialId);

        if (!user) {
            recordLoginFailure(clientIp, 'passkey');
            appendSecurityAudit('login_passkey_failed', req, { reason: 'credential_not_found', credentialId });
            return res.status(401).json({
                success: false,
                msg: pickLocalizedText(locale, '未找到匹配的 Passkey 凭据或该凭据已解绑', 'Matching passkey credential not found or unbound'),
            });
        }
        matchedUsername = String(user.username || '').trim();
        const userRateState = matchedUsername ? getLoginRateState(clientIp, matchedUsername) : { blocked: false };
        if (userRateState.blocked) {
            appendSecurityAudit('login_rate_limited', req, { ip: clientIp, username: matchedUsername, action: 'passkey_login' });
            return res.status(429).json({
                success: false,
                msg: pickLocalizedText(
                    locale,
                    `Passkey 登录尝试过于频繁，请 ${LOGIN_RATE_WINDOW_MINUTES} 分钟后再试`,
                    `Too many passkey sign-in attempts. Try again in ${LOGIN_RATE_WINDOW_MINUTES} minutes.`
                ),
            });
        }

        if (user.enabled === false) {
            recordLoginFailure(clientIp, 'passkey');
            recordLoginFailure(clientIp, user.username);
            appendSecurityAudit('login_passkey_failed', req, { username: user.username, reason: 'account_disabled' });
            return res.status(403).json({
                success: false,
                msg: pickLocalizedText(locale, '该账号已被禁用', 'This account has been disabled'),
            });
        }

        if (user.isGuest === true || user.role === 'guest') {
            recordLoginFailure(clientIp, 'passkey');
            recordLoginFailure(clientIp, user.username);
            appendSecurityAudit('login_passkey_failed', req, { username: user.username, reason: 'guest_account_forbidden' });
            return res.status(403).json({
                success: false,
                msg: pickLocalizedText(
                    locale,
                    '访客体验账号仅限节点订阅使用，禁止登录 Web 管理后台',
                    'Guest accounts are restricted to node subscriptions and cannot sign in to the web console.'
                ),
            });
        }

        const passkey = (user.passkeys || []).find((pk: any) => pk.id === credentialId || pk.credentialID === credentialId);
        if (!passkey) {
            recordLoginFailure(clientIp, 'passkey');
            recordLoginFailure(clientIp, user.username);
            return res.status(401).json({ success: false, msg: pickLocalizedText(locale, '凭证无效', 'Invalid credential') });
        }

        const { newCounter } = await verifyPasskeyLogin(req, challengeSessionId, response, passkey, user.id);
        userStore.updatePasskeyCounter(user.id, passkey.id || passkey.credentialID, newCounter);
        clearLoginRate(clientIp, 'passkey');
        clearLoginRate(clientIp, user.username);

        const isPersistent = rememberMe !== false;
        const { token, user: sanitizedUser, audit, persistent } = createDirectUserSession(user, {
            rememberMe: isPersistent,
        });
        (req as any).user = {
            userId: user.id,
            username: user.username,
            role: user.role,
        };
        appendSecurityAudit('login_passkey_success', req, {
            ip: clientIp,
            ...audit,
            passkeyId: passkey.id || passkey.credentialID,
            deviceName: passkey.deviceName || passkey.name,
        });

        return res.json({
            success: true,
            msg: pickLocalizedText(locale, 'Passkey 验证成功，登录成功', 'Passkey verified; signed in successfully'),
            token,
            persistent: persistent === true,
            user: sanitizedUser,
        });
    } catch (err: any) {
        recordLoginFailure(clientIp, 'passkey');
        if (matchedUsername) {
            recordLoginFailure(clientIp, matchedUsername);
        }
        appendSecurityAudit('login_passkey_failed', req, { reason: err?.message || 'verification_failed' });
        const error = toHttpError(err, 401, pickLocalizedText(locale, 'Passkey 验证失败', 'Passkey verification failed'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * DELETE /api/auth/passkey/:id — 删除/解绑指定的 Passkey
 */
router.delete('/passkey/:id', authMiddleware, (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const passkeyId = String(req.params.id || '').trim();
        if (!passkeyId) {
            return res.status(400).json({ success: false, msg: pickLocalizedText(locale, '缺少 Passkey ID', 'Missing passkey ID') });
        }
        const userId = req.user?.userId || req.user?.id;
        const removed = userStore.removePasskey(userId, passkeyId);
        if (!removed) {
            return res.status(404).json({
                success: false,
                msg: pickLocalizedText(locale, '未找到该 Passkey 或无权删除', 'Passkey not found or permission denied'),
            });
        }
        appendSecurityAudit('passkey_deleted', req, {
            username: req.user.username,
            passkeyId,
        });
        const refreshedUser = userStore.getById(userId);
        const session = refreshedUser
            ? createDirectUserSession(refreshedUser, { rememberMe: req.user?.persistent === true })
            : null;
        return res.json({
            success: true,
            msg: pickLocalizedText(locale, 'Passkey 已解绑', 'Passkey removed'),
            ...(session?.token ? { token: session.token, persistent: session.persistent === true } : {}),
        });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '解绑 Passkey 失败', 'Failed to remove passkey'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

/**
 * PATCH /api/auth/passkey/:id — 重命名 Passkey 设备备注
 */
router.patch('/passkey/:id', authMiddleware, (req, res) => {
    const locale = resolveRequestLocale(req);
    try {
        const passkeyId = String(req.params.id || '').trim();
        const deviceName = String(req.body?.deviceName || '').trim();
        if (!passkeyId || !deviceName) {
            return res.status(400).json({ success: false, msg: pickLocalizedText(locale, '参数不完整', 'Incomplete parameters') });
        }
        const userId = req.user?.userId || req.user?.id;
        const updated = userStore.renamePasskey(userId, passkeyId, deviceName);
        if (!updated) {
            return res.status(404).json({ success: false, msg: pickLocalizedText(locale, '未找到该 Passkey', 'Passkey not found') });
        }
        return res.json({ success: true, msg: pickLocalizedText(locale, 'Passkey 备注已更新', 'Passkey label updated') });
    } catch (err) {
        const error = toHttpError(err, 400, pickLocalizedText(locale, '更新 Passkey 备注失败', 'Failed to update passkey label'));
        return res.status(error.status).json({ success: false, msg: error.message });
    }
});

export default router;
