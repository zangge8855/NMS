import nodemailer, { type Transporter } from 'nodemailer';
import { randomInt } from 'crypto';
import config from '../config.js';

let transporter: Transporter | null = null;
let transporterCacheKey = '';

export interface DeliveryStatus {
    ts: string | null;
    type: string;
    success: boolean | null;
    error: string;
    code: string;
    responseCode: number | null;
    command: string;
    hint: string;
    to: string;
}

export interface VerificationStatus {
    ts: string | null;
    success: boolean | null;
    error: string;
    code: string;
    responseCode: number | null;
    command: string;
    hint: string;
}

let lastDelivery: DeliveryStatus = {
    ts: null,
    type: '',
    success: null,
    error: '',
    code: '',
    responseCode: null,
    command: '',
    hint: '',
    to: '',
};

let lastVerification: VerificationStatus = {
    ts: null,
    success: null,
    error: '',
    code: '',
    responseCode: null,
    command: '',
    hint: '',
};

function maskEmailAddress(value: unknown): string {
    const text = String(value || '').trim();
    if (!text) return '';
    const atIndex = text.indexOf('@');
    if (atIndex <= 1) return text;
    const local = text.slice(0, atIndex);
    const domain = text.slice(atIndex + 1);
    if (!domain) return text;
    return `${local.slice(0, 1)}***@${domain}`;
}

function normalizeAuthMethod(value: unknown): string {
    return String(value || '').trim().toUpperCase();
}

export interface SmtpConfigResolved {
    service: string;
    host: string;
    port: number;
    secure: boolean;
    requireTLS: boolean;
    ignoreTLS: boolean;
    authMethod: string;
    tlsServername: string;
    tlsRejectUnauthorized: boolean;
    connectionTimeoutMs: number;
    greetingTimeoutMs: number;
    socketTimeoutMs: number;
    user: string;
    pass: string;
    from: string;
}

function resolveSmtpConfig(): SmtpConfigResolved {
    const requireTLS = config.smtp.requireTLS === true;
    const ignoreTLS = requireTLS ? false : config.smtp.ignoreTLS === true;

    return {
        service: String(config.smtp.service || '').trim(),
        host: String(config.smtp.host || '').trim(),
        port: Number(config.smtp.port || 0),
        secure: config.smtp.secure === true,
        requireTLS,
        ignoreTLS,
        authMethod: normalizeAuthMethod(config.smtp.authMethod),
        tlsServername: String(config.smtp.tlsServername || '').trim(),
        tlsRejectUnauthorized: config.smtp.tlsRejectUnauthorized !== false,
        connectionTimeoutMs: Number(config.smtp.connectionTimeoutMs || 10000),
        greetingTimeoutMs: Number(config.smtp.greetingTimeoutMs || 10000),
        socketTimeoutMs: Number(config.smtp.socketTimeoutMs || 30000),
        user: String(config.smtp.user || ''),
        pass: String(config.smtp.pass || ''),
        from: String(config.smtp.from || '').trim(),
    };
}

function isSmtpConfigured(smtp: SmtpConfigResolved = resolveSmtpConfig()): boolean {
    return Boolean(
        (smtp.host || smtp.service)
        && String(smtp.user || '').trim()
        && String(smtp.pass || '').trim()
        && String(smtp.from || '').trim()
    );
}

export function buildSmtpTransportOptions(smtpInput: SmtpConfigResolved = resolveSmtpConfig()): any {
    const smtp = {
        ...smtpInput,
        authMethod: normalizeAuthMethod(smtpInput.authMethod),
    };

    const options: any = {
        secure: smtp.secure === true,
        auth: {
            user: smtp.user,
            pass: smtp.pass,
        },
        connectionTimeout: Number(smtp.connectionTimeoutMs || 10000),
        greetingTimeout: Number(smtp.greetingTimeoutMs || 10000),
        socketTimeout: Number(smtp.socketTimeoutMs || 30000),
    };

    if (smtp.service) options.service = smtp.service;
    if (smtp.host) options.host = smtp.host;
    if (smtp.port > 0) options.port = smtp.port;
    if (smtp.requireTLS === true) options.requireTLS = true;
    if (smtp.ignoreTLS === true) options.ignoreTLS = true;
    if (smtp.authMethod) options.authMethod = smtp.authMethod;

    const tls: Record<string, any> = {};
    if (smtp.tlsServername) tls.servername = smtp.tlsServername;
    if (typeof smtp.tlsRejectUnauthorized === 'boolean') {
        tls.rejectUnauthorized = smtp.tlsRejectUnauthorized;
    }
    if (Object.keys(tls).length > 0) {
        options.tls = tls;
    }

    return options;
}

function buildTransportCacheKey(smtp: SmtpConfigResolved = resolveSmtpConfig()): string {
    return JSON.stringify({
        service: smtp.service,
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        requireTLS: smtp.requireTLS,
        ignoreTLS: smtp.ignoreTLS,
        authMethod: smtp.authMethod,
        tlsServername: smtp.tlsServername,
        tlsRejectUnauthorized: smtp.tlsRejectUnauthorized,
        connectionTimeoutMs: smtp.connectionTimeoutMs,
        greetingTimeoutMs: smtp.greetingTimeoutMs,
        socketTimeoutMs: smtp.socketTimeoutMs,
        user: smtp.user,
        pass: smtp.pass,
        from: smtp.from,
    });
}

export interface SmtpNormalizedError {
    message: string;
    code: string;
    responseCode: number | null;
    response: string;
    command: string;
}

export function normalizeSmtpError(error: any): SmtpNormalizedError {
    return {
        message: String(error?.message || 'SMTP 操作失败').trim() || 'SMTP 操作失败',
        code: String(error?.code || '').trim(),
        responseCode: Number.isFinite(Number(error?.responseCode)) ? Number(error.responseCode) : null,
        response: String(error?.response || '').trim(),
        command: String(error?.command || '').trim(),
    };
}

export function buildSmtpHint(error: any, smtpInput: SmtpConfigResolved = resolveSmtpConfig()): string {
    const smtp = smtpInput || resolveSmtpConfig();
    const diagnostic = normalizeSmtpError(error);
    const haystack = `${diagnostic.message}\n${diagnostic.response}\n${diagnostic.code}\n${diagnostic.command}`.toLowerCase();

    if (!isSmtpConfigured(smtp)) {
        return '请先在 .env 中设置 SMTP_HOST 或 SMTP_SERVICE、SMTP_USER、SMTP_PASS、SMTP_FROM，并重启服务。';
    }
    if (diagnostic.responseCode === 535 || haystack.includes('invalid login') || haystack.includes('authentication failed')) {
        const secureHint = smtp.port === 465 && smtp.secure !== true
            ? '当前端口 465 通常需要 SMTP_SECURE=true。'
            : (smtp.port === 587 && smtp.secure === true ? '当前端口 587 通常建议 SMTP_SECURE=false，并使用 STARTTLS。' : '');
        return `认证失败：请确认 SMTP_USER 使用完整邮箱地址，SMTP_PASS 使用 SMTP 授权码而非网页登录密码。${secureHint}${smtp.authMethod ? ` 当前已固定 SMTP_AUTH_METHOD=${smtp.authMethod}。` : ' 如服务商兼容性较差，可尝试 SMTP_AUTH_METHOD=LOGIN。'}`;
    }
    if (haystack.includes('certificate') || haystack.includes('self signed')) {
        return 'TLS 证书校验失败：如证书域名与 SMTP_HOST 不一致，可设置 SMTP_TLS_SERVERNAME；仅在完全可信的内网环境下才考虑 SMTP_TLS_REJECT_UNAUTHORIZED=false。';
    }
    if (haystack.includes('greeting never received') || haystack.includes('etimedout') || haystack.includes('connection timeout')) {
        return '连接超时：请检查 SMTP_HOST、SMTP_PORT、防火墙和服务商网络连通性。';
    }
    if (haystack.includes('wrong version number') || haystack.includes('ssl routines') || haystack.includes('starttls')) {
        return 'TLS 模式可能不匹配：465 通常使用 SMTP_SECURE=true；587 通常使用 SMTP_SECURE=false，并按需启用 SMTP_REQUIRE_TLS=true。';
    }
    return '请检查 SMTP 主机、端口、TLS 模式以及服务商是否要求授权码登录。';
}

function recordDelivery(type: string, toEmail: string, success: boolean, diagnostic: any = {}): void {
    lastDelivery = {
        ts: new Date().toISOString(),
        type: String(type || '').trim(),
        success: success === true,
        error: String(diagnostic.message || '').trim(),
        code: String(diagnostic.code || '').trim(),
        responseCode: Number.isFinite(Number(diagnostic.responseCode)) ? Number(diagnostic.responseCode) : null,
        command: String(diagnostic.command || '').trim(),
        hint: String(diagnostic.hint || '').trim(),
        to: maskEmailAddress(toEmail),
    };
}

function recordVerification(success: boolean, diagnostic: any = {}): void {
    lastVerification = {
        ts: new Date().toISOString(),
        success: success === true,
        error: String(diagnostic.message || '').trim(),
        code: String(diagnostic.code || '').trim(),
        responseCode: Number.isFinite(Number(diagnostic.responseCode)) ? Number(diagnostic.responseCode) : null,
        command: String(diagnostic.command || '').trim(),
        hint: String(diagnostic.hint || '').trim(),
    };
}

function buildDiagnostic(error: any, smtp: SmtpConfigResolved = resolveSmtpConfig()): SmtpNormalizedError & { hint: string } {
    const normalized = normalizeSmtpError(error);
    return {
        ...normalized,
        hint: buildSmtpHint(normalized, smtp),
    };
}

function createDiagnosticError(diagnostic: any): Error {
    const wrapped: any = new Error(diagnostic.message || 'SMTP 操作失败');
    wrapped.code = diagnostic.code || '';
    wrapped.responseCode = diagnostic.responseCode;
    wrapped.command = diagnostic.command || '';
    wrapped.hint = diagnostic.hint || '';
    return wrapped;
}

function escapeHtml(value: unknown): string {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderParagraphs(value: unknown): string {
    const blocks = String(value || '')
        .split(/\n{2,}/)
        .map((item) => item.trim())
        .filter(Boolean);
    if (blocks.length === 0) return '';
    return blocks
        .map((item) => `<p style="margin:0 0 16px;font-size:14px;line-height:1.75;color:#cbd5e1;">${escapeHtml(item).replace(/\n/g, '<br />')}</p>`)
        .join('');
}

function getTransporter(): Transporter | null {
    const smtp = resolveSmtpConfig();
    if (!isSmtpConfigured(smtp)) {
        console.warn('  ⚠️  SMTP not configured — email verification will not work');
        transporter = null;
        transporterCacheKey = '';
        return null;
    }

    const nextKey = buildTransportCacheKey(smtp);
    if (transporter && transporterCacheKey === nextKey) return transporter;

    transporter = nodemailer.createTransport(buildSmtpTransportOptions(smtp));
    transporterCacheKey = nextKey;
    return transporter;
}

export function getEmailStatus(): any {
    const smtp = resolveSmtpConfig();

    return {
        configured: isSmtpConfigured(smtp),
        service: smtp.service,
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure === true,
        requireTLS: smtp.requireTLS === true,
        ignoreTLS: smtp.ignoreTLS === true,
        authMethod: smtp.authMethod,
        tlsServername: smtp.tlsServername,
        tlsRejectUnauthorized: smtp.tlsRejectUnauthorized !== false,
        from: smtp.from,
        userMasked: maskEmailAddress(smtp.user),
        lastDelivery: { ...lastDelivery },
        lastVerification: { ...lastVerification },
    };
}

export function resetEmailStatusForTests(): void {
    transporter = null;
    transporterCacheKey = '';
    lastDelivery = {
        ts: null,
        type: '',
        success: null,
        error: '',
        code: '',
        responseCode: null,
        command: '',
        hint: '',
        to: '',
    };
    lastVerification = {
        ts: null,
        success: null,
        error: '',
        code: '',
        responseCode: null,
        command: '',
        hint: '',
    };
}

export async function verifySmtpConnection(): Promise<{ ok: boolean; message: string }> {
    const smtp = resolveSmtpConfig();
    const t = getTransporter();
    if (!t) {
        const diagnostic = buildDiagnostic(new Error('SMTP 未配置，无法验证连接。请在 .env 中配置后重启服务。'), smtp);
        recordVerification(false, diagnostic);
        throw createDiagnosticError(diagnostic);
    }

    try {
        await t.verify();
        recordVerification(true, {
            message: 'SMTP 连接验证成功',
            code: '',
            responseCode: null,
            command: '',
            hint: '',
        });
        return {
            ok: true,
            message: 'SMTP 连接验证成功',
        };
    } catch (error) {
        const diagnostic = buildDiagnostic(error, smtp);
        recordVerification(false, diagnostic);
        throw createDiagnosticError(diagnostic);
    }
}

async function sendTrackedEmail({ type, toEmail, subject, html }: { type: string; toEmail: string; subject: string; html: string }): Promise<void> {
    const smtp = resolveSmtpConfig();
    const t = getTransporter();
    if (!t) {
        const diagnostic = buildDiagnostic(new Error('SMTP 未配置，无法发送邮件。请在 .env 中配置 SMTP_HOST 等参数'), smtp);
        recordDelivery(type, toEmail, false, diagnostic);
        throw createDiagnosticError(diagnostic);
    }

    try {
        await t.sendMail({
            from: smtp.from,
            to: toEmail,
            subject,
            html,
        });
        recordDelivery(type, toEmail, true, {
            message: '',
            code: '',
            responseCode: null,
            command: '',
            hint: '',
        });
    } catch (error) {
        const diagnostic = buildDiagnostic(error, smtp);
        recordDelivery(type, toEmail, false, diagnostic);
        throw createDiagnosticError(diagnostic);
    }
}

/**
 * 生成 6 位数字验证码
 */
export function generateVerifyCode(): string {
    return String(randomInt(100000, 1000000));
}

/**
 * 构建邮箱验证码邮件 HTML
 */
export function buildVerificationEmailHtml(
    code: string,
    username: string = '',
    ttl: number = config.registration.verifyCodeTtlMinutes,
    locale: string = 'zh-CN'
): string {
    const isEn = locale === 'en-US';
    return `
    <div style="max-width:480px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0f172a;color:#e2e8f0;border-radius:16px;overflow:hidden;">
      <div style="background:linear-gradient(135deg,#6366f1,#8b5cf6);padding:32px 24px;text-align:center;">
        <h1 style="margin:0;font-size:24px;color:#fff;">NMS</h1>
        <p style="margin:8px 0 0;color:rgba(255,255,255,0.8);font-size:14px;">${isEn ? 'Email Verification' : '邮箱验证'}</p>
      </div>
      <div style="padding:32px 24px;">
        <p style="margin:0 0 8px;font-size:14px;color:#94a3b8;">${isEn ? `Hello${username ? ` ${escapeHtml(username)}` : ''},` : `你好${username ? ` ${escapeHtml(username)}` : ''}，`}</p>
        <p style="margin:0 0 24px;font-size:14px;color:#cbd5e1;">${isEn ? 'Use the verification code below to verify your email address:' : '请使用以下验证码完成邮箱验证：'}</p>
        <div style="background:rgba(99,102,241,0.15);border:1px solid rgba(99,102,241,0.3);border-radius:12px;padding:20px;text-align:center;margin-bottom:24px;">
          <span style="font-size:36px;font-weight:700;letter-spacing:8px;color:#a5b4fc;">${escapeHtml(code)}</span>
        </div>
        <p style="margin:0;font-size:12px;color:#64748b;">${isEn ? `This code expires in ${ttl} minutes. If you did not request this, you can safely ignore this email.` : `验证码将在 ${ttl} 分钟后过期。如果你没有请求此验证，请忽略本邮件。`}</p>
      </div>
      <div style="padding:16px 24px;border-top:1px solid rgba(255,255,255,0.05);text-align:center;">
        <p style="margin:0;font-size:11px;color:#475569;">© NMS</p>
      </div>
    </div>`;
}

/**
 * 发送邮箱验证码邮件
 */
export async function sendVerificationEmail(toEmail: string, code: string, username: string = '', locale: string = 'zh-CN'): Promise<void> {
    const ttl = config.registration.verifyCodeTtlMinutes;
    const html = buildVerificationEmailHtml(code, username, ttl, locale);
    const isEn = locale === 'en-US';

    await sendTrackedEmail({
        type: 'verification',
        toEmail,
        subject: isEn ? `[NMS] Verification Code: ${code}` : `[NMS] 邮箱验证码: ${code}`,
        html,
    });
}

/**
 * 构建密码重置验证码邮件 HTML
 */
export function buildPasswordResetEmailHtml(
    code: string,
    username: string = '',
    ttl: number = config.registration.passwordResetCodeTtlMinutes || config.registration.verifyCodeTtlMinutes,
    locale: string = 'zh-CN'
): string {
    const isEn = locale === 'en-US';
    return `
    <div style="max-width:480px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0f172a;color:#e2e8f0;border-radius:16px;overflow:hidden;">
      <div style="background:linear-gradient(135deg,#2563eb,#7c3aed);padding:32px 24px;text-align:center;">
        <h1 style="margin:0;font-size:24px;color:#fff;">NMS</h1>
        <p style="margin:8px 0 0;color:rgba(255,255,255,0.85);font-size:14px;">${isEn ? 'Password Reset' : '密码重置'}</p>
      </div>
      <div style="padding:32px 24px;">
        <p style="margin:0 0 8px;font-size:14px;color:#94a3b8;">${isEn ? `Hello${username ? ` ${escapeHtml(username)}` : ''},` : `你好${username ? ` ${escapeHtml(username)}` : ''}，`}</p>
        <p style="margin:0 0 24px;font-size:14px;color:#cbd5e1;">${isEn ? 'Enter the code below to reset your login password:' : '你正在重置登录密码，请输入以下验证码：'}</p>
        <div style="background:rgba(59,130,246,0.15);border:1px solid rgba(59,130,246,0.35);border-radius:12px;padding:20px;text-align:center;margin-bottom:24px;">
          <span style="font-size:36px;font-weight:700;letter-spacing:8px;color:#93c5fd;">${escapeHtml(code)}</span>
        </div>
        <p style="margin:0;font-size:12px;color:#64748b;">${isEn ? `This code expires in ${ttl} minutes. If you did not request a reset, change your email password and notify an admin.` : `验证码将在 ${ttl} 分钟后过期。如果这不是你的操作，请尽快修改邮箱密码并联系管理员。`}</p>
      </div>
      <div style="padding:16px 24px;border-top:1px solid rgba(255,255,255,0.05);text-align:center;">
        <p style="margin:0;font-size:11px;color:#475569;">© NMS</p>
      </div>
    </div>`;
}

/**
 * 发送密码重置验证码邮件
 */
export async function sendPasswordResetEmail(toEmail: string, code: string, username: string = '', locale: string = 'zh-CN'): Promise<void> {
    const ttl = config.registration.passwordResetCodeTtlMinutes || config.registration.verifyCodeTtlMinutes;
    const html = buildPasswordResetEmailHtml(code, username, ttl, locale);
    const isEn = locale === 'en-US';

    await sendTrackedEmail({
        type: 'password_reset',
        toEmail,
        subject: isEn ? `[NMS] Password Reset Code: ${code}` : `[NMS] 密码重置验证码: ${code}`,
        html,
    });
}

function formatInviteUsageLabel(value: unknown, locale: string = 'zh-CN'): string {
    const usageLimit = Math.max(1, Number.parseInt(String(value || 1), 10) || 1);
    if (locale === 'en-US') {
        return usageLimit > 1 ? `Up to ${usageLimit} uses` : 'Single use';
    }
    return usageLimit > 1 ? `可使用 ${usageLimit} 次` : '单次使用';
}

function formatInviteDurationLabel(value: unknown, locale: string = 'zh-CN'): string {
    const subscriptionDays = Math.max(0, Number.parseInt(String(value || 0), 10) || 0);
    if (locale === 'en-US') {
        return subscriptionDays > 0 ? `${subscriptionDays} days` : 'No fixed expiry';
    }
    return subscriptionDays > 0 ? `${subscriptionDays} 天` : '不自动设置到期时间';
}

export async function sendInviteRegistrationEmail(toEmail: string, payload: any = {}): Promise<void> {
    const locale = payload?.locale === 'en-US' ? 'en-US' : 'zh-CN';
    const isEn = locale === 'en-US';
    const inviteCode = String(payload.inviteCode || '').trim().toUpperCase();
    const rawRegistrationUrl = String(payload.registrationUrl || '').trim();
    const registrationUrl = rawRegistrationUrl
        ? (() => {
            try {
                const parsed = new URL(rawRegistrationUrl);
                if (!parsed.searchParams.has('mode')) parsed.searchParams.set('mode', 'register');
                if (inviteCode && !parsed.searchParams.has('invite')) parsed.searchParams.set('invite', inviteCode);
                return parsed.toString();
            } catch {
                return rawRegistrationUrl;
            }
        })()
        : '';
    const usageLabel = formatInviteUsageLabel(payload.usageLimit, locale);
    const durationLabel = formatInviteDurationLabel(payload.subscriptionDays, locale);
    const actionHtml = registrationUrl
        ? `
        <div style="margin-top:24px;">
          <a href="${escapeHtml(registrationUrl)}" style="display:inline-block;padding:12px 18px;border-radius:12px;background:linear-gradient(135deg,#0891b2,#2563eb);color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;">
            ${isEn ? 'Open Registration' : '打开注册页'}
          </a>
          <div style="margin-top:12px;font-size:12px;line-height:1.6;color:#64748b;word-break:break-all;">
            ${isEn ? 'If the button does not work, copy this link:' : '如果按钮无法打开，请复制以下地址：'}<br />${escapeHtml(registrationUrl)}
          </div>
        </div>`
        : '';

    const html = `
    <div style="max-width:520px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0f172a;color:#e2e8f0;border-radius:18px;overflow:hidden;">
      <div style="background:linear-gradient(135deg,#0f766e,#2563eb);padding:32px 24px;text-align:center;">
        <h1 style="margin:0;font-size:24px;color:#fff;">NMS</h1>
        <p style="margin:10px 0 0;color:rgba(255,255,255,0.84);font-size:14px;">${isEn ? 'Invitation to Register' : '邀请注册'}</p>
      </div>
      <div style="padding:32px 24px;">
        <p style="margin:0 0 16px;font-size:14px;line-height:1.75;color:#cbd5e1;">${isEn ? 'An administrator invited this email address to register. Use this email and the invite code below.' : '管理员已向当前邮箱发出邀请。注册时请使用此邮箱，并填写下方邀请码。'}</p>
        <div style="background:rgba(14,165,233,0.12);border:1px solid rgba(56,189,248,0.3);border-radius:14px;padding:20px;text-align:center;margin-bottom:20px;">
          <div style="font-size:12px;letter-spacing:0.08em;color:#7dd3fc;text-transform:uppercase;margin-bottom:10px;">${isEn ? 'Invite Code' : '邀请码'}</div>
          <span style="font-size:30px;font-weight:700;letter-spacing:6px;color:#f8fafc;">${escapeHtml(inviteCode)}</span>
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:20px;">
          <div style="background:rgba(15,23,42,0.5);border:1px solid rgba(148,163,184,0.18);border-radius:12px;padding:14px;">
            <div style="font-size:12px;color:#94a3b8;margin-bottom:6px;">${isEn ? 'Bound Email' : '绑定邮箱'}</div>
            <div style="font-size:14px;color:#f8fafc;word-break:break-all;">${escapeHtml(toEmail)}</div>
          </div>
          <div style="background:rgba(15,23,42,0.5);border:1px solid rgba(148,163,184,0.18);border-radius:12px;padding:14px;">
            <div style="font-size:12px;color:#94a3b8;margin-bottom:6px;">${isEn ? 'Usage Limit' : '使用次数'}</div>
            <div style="font-size:14px;color:#f8fafc;">${escapeHtml(usageLabel)}</div>
          </div>
          <div style="background:rgba(15,23,42,0.5);border:1px solid rgba(148,163,184,0.18);border-radius:12px;padding:14px;">
            <div style="font-size:12px;color:#94a3b8;margin-bottom:6px;">${isEn ? 'Duration' : '开通时长'}</div>
            <div style="font-size:14px;color:#f8fafc;">${escapeHtml(durationLabel)}</div>
          </div>
        </div>
        <p style="margin:0;font-size:12px;line-height:1.7;color:#64748b;">${isEn ? 'This code is restricted to the recipient email address. Ignore if unexpected.' : '邀请码仅限当前邮箱使用。如非本人操作，请忽略本邮件。'}</p>
        ${actionHtml}
      </div>
      <div style="padding:16px 24px;border-top:1px solid rgba(255,255,255,0.05);text-align:center;">
        <p style="margin:0;font-size:11px;color:#475569;">© NMS</p>
      </div>
    </div>`;

    await sendTrackedEmail({
        type: 'invite_registration',
        toEmail,
        subject: isEn ? '[NMS] Invitation Registration Code' : '[NMS] 邀请注册邀请码',
        html,
    });
}

export function buildOperationalNoticeEmail(payload: any = {}): { subject: string; html: string } {
    const isEn = payload?.locale === 'en-US';
    const subject = String(payload.subject || '').trim() || (isEn ? '[NMS] Service Notice' : '[NMS] 服务通知');
    const message = String(payload.message || '').trim();
    const actionUrl = String(payload.actionUrl || '').trim();
    const actionLabel = String(payload.actionLabel || '').trim() || (isEn ? 'View Details' : '查看详情');
    const username = String(payload.username || '').trim();
    const intro = isEn
        ? (username ? `Hello ${escapeHtml(username)}, here is a service update from the administrator.` : 'Hello, here is a service update from the administrator.')
        : (username ? `你好 ${escapeHtml(username)}，以下是管理员发布的最新服务变更通知。` : '你好，以下是管理员发布的最新服务变更通知。');

    const actionHtml = actionUrl
        ? `
        <div style="margin-top:24px;">
          <a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:12px 18px;border-radius:12px;background:linear-gradient(135deg,#2563eb,#7c3aed);color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;">
            ${escapeHtml(actionLabel)}
          </a>
          <div style="margin-top:12px;font-size:12px;line-height:1.6;color:#64748b;word-break:break-all;">
            ${isEn ? 'If the button does not work, copy this link:' : '如果按钮无法打开，请复制以下地址：'}<br />${escapeHtml(actionUrl)}
          </div>
        </div>`
        : '';

    const html = `
    <div style="max-width:560px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0f172a;color:#e2e8f0;border-radius:18px;overflow:hidden;">
      <div style="background:linear-gradient(135deg,#0f766e,#2563eb);padding:32px 24px;text-align:center;">
        <h1 style="margin:0;font-size:24px;color:#fff;">NMS</h1>
        <p style="margin:10px 0 0;color:rgba(255,255,255,0.84);font-size:14px;">${isEn ? 'Service Update' : '服务变更通知'}</p>
      </div>
      <div style="padding:32px 24px;">
        <p style="margin:0 0 18px;font-size:14px;line-height:1.75;color:#94a3b8;">${intro}</p>
        <h2 style="margin:0 0 20px;font-size:22px;line-height:1.35;color:#f8fafc;">${escapeHtml(subject)}</h2>
        ${renderParagraphs(message)}
        ${actionHtml}
      </div>
      <div style="padding:16px 24px;border-top:1px solid rgba(255,255,255,0.05);text-align:center;">
        <p style="margin:0;font-size:11px;color:#475569;">© NMS</p>
      </div>
    </div>`;

    return {
        subject,
        html,
    };
}

export async function sendOperationalNoticeEmail(toEmail: string, payload: any = {}): Promise<void> {
    const { subject, html } = buildOperationalNoticeEmail(payload);
    await sendTrackedEmail({
        type: 'operational_notice',
        toEmail,
        subject,
        html,
    });
}
