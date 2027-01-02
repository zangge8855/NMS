import crypto from 'crypto';
import {
    requestExternalWithPinnedIp,
    resolveExternalHttpTarget,
    type ResolvedExternalTarget,
} from './ssrfProtection.js';

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 300;

export interface WebhookSecurityDeps {
    fetchImpl?: typeof fetch;
    lookup?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
    timeoutMs?: number;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    nowMs?: number;
}

export async function validateWebhookTargetUrl(rawUrl: unknown, deps: WebhookSecurityDeps = {}): Promise<URL> {
    const resolved = await resolveExternalHttpTarget(rawUrl, {
        label: 'Webhook',
        lookup: deps.lookup,
    });
    return resolved.url;
}

function buildBarkTargetUrl(urlValue: unknown, barkKeyValue: unknown, title: unknown, message: unknown): string {
    const rawUrl = String(urlValue || '').trim();
    const rawKey = String(barkKeyValue || '').trim();
    const rawTarget = rawUrl || rawKey;
    if (!rawTarget) {
        throw new Error('Bark URL or key is required');
    }

    let baseUrl = rawTarget;
    if (!/^https?:\/\//i.test(rawTarget)) {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)) {
            throw new Error('Webhook URL must use http or https protocol');
        }
        if (/[\/\\?#\s@]|\.\./.test(rawTarget)) {
            throw new Error('Bark key contains unsupported characters');
        }
        baseUrl = `https://api.day.app/${encodeURIComponent(rawTarget)}`;
    }

    return `${baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(String(title || ''))}/${encodeURIComponent(String(message || ''))}`;
}

/**
 * Computes the official DingTalk robot HMAC-SHA256 signed webhook URL.
 * Formula: sign = encodeURIComponent(base64(HMAC-SHA256(secret, `${timestamp}\n${secret}`)))
 */
export function buildDingtalkSignedUrl(rawUrl: string, secret: string, timestampMs: number = Date.now()): string {
    const parsed = new URL(rawUrl);
    const cleanSecret = String(secret || '').trim();
    if (!cleanSecret) return parsed.toString();
    const ts = String(Math.floor(timestampMs));
    const stringToSign = `${ts}\n${cleanSecret}`;
    const signBase64 = crypto
        .createHmac('sha256', cleanSecret)
        .update(stringToSign, 'utf8')
        .digest('base64');
    parsed.searchParams.set('timestamp', ts);
    parsed.searchParams.set('sign', signBase64);
    return parsed.toString();
}

function isRetryableStatus(status: number): boolean {
    return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function sleep(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendWebhookAlert(webhookConfig: any, payload: any, deps: WebhookSecurityDeps = {}) {
    const channel = String(webhookConfig?.channel || 'custom').trim().toLowerCase();
    const url = webhookConfig?.url;
    const barkKey = webhookConfig?.barkKey;
    const secret = String(webhookConfig?.secret || '').trim();
    const { title, message, event, timestamp, level } = payload || {};
    const fetchFn = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : null;
    const timeoutMs = Number.isFinite(Number(deps.timeoutMs)) && Number(deps.timeoutMs) > 0
        ? Math.floor(Number(deps.timeoutMs))
        : DEFAULT_WEBHOOK_TIMEOUT_MS;
    const maxRetries = Number.isFinite(Number(deps.maxRetries)) && Number(deps.maxRetries) >= 0
        ? Math.min(5, Math.floor(Number(deps.maxRetries)))
        : DEFAULT_MAX_RETRIES;
    const retryBaseDelayMs = Number.isFinite(Number(deps.retryBaseDelayMs)) && Number(deps.retryBaseDelayMs) >= 0
        ? Math.floor(Number(deps.retryBaseDelayMs))
        : DEFAULT_RETRY_BASE_DELAY_MS;

    try {
        let finalUrl = String(url || '').trim();
        let resolvedTarget: ResolvedExternalTarget;
        let requestInit: RequestInit;

        if (channel === 'bark') {
            finalUrl = buildBarkTargetUrl(url, barkKey, title, message);
            resolvedTarget = await resolveExternalHttpTarget(finalUrl, {
                label: 'Webhook',
                lookup: deps.lookup,
            });
            finalUrl = resolvedTarget.url.toString();
            requestInit = { method: 'GET', redirect: 'manual' };
        } else {
            if (channel === 'dingtalk' && secret && finalUrl) {
                // Validate base URL first, then append timestamp & sign query parameters
                const baseResolved = await resolveExternalHttpTarget(finalUrl, {
                    label: 'Webhook',
                    lookup: deps.lookup,
                });
                finalUrl = buildDingtalkSignedUrl(baseResolved.url.toString(), secret, deps.nowMs ?? Date.now());
                resolvedTarget = {
                    ...baseResolved,
                    url: new URL(finalUrl),
                };
            } else {
                resolvedTarget = await resolveExternalHttpTarget(finalUrl, {
                    label: 'Webhook',
                    lookup: deps.lookup,
                });
                finalUrl = resolvedTarget.url.toString();
            }

            if (channel === 'discord') {
                const color = level === 'error' ? 0xef4444 : (level === 'warning' ? 0xf59e0b : 0x3b82f6);
                requestInit = {
                    method: 'POST',
                    redirect: 'manual',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        embeds: [{
                            title,
                            description: message,
                            color,
                        }],
                    }),
                };
            } else if (channel === 'slack') {
                const safeTitle = String(title || 'NMS Alert');
                const safeMessage = String(message || '');
                requestInit = {
                    method: 'POST',
                    redirect: 'manual',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        text: `*${safeTitle}*\n${safeMessage}`,
                        blocks: [
                            {
                                type: 'header',
                                text: {
                                    type: 'plain_text',
                                    text: safeTitle.slice(0, 150),
                                    emoji: true,
                                },
                            },
                            {
                                type: 'section',
                                text: {
                                    type: 'mrkdwn',
                                    text: safeMessage.slice(0, 3000),
                                },
                            },
                        ],
                    }),
                };
            } else if (channel === 'dingtalk') {
                const safeTitle = String(title || 'NMS Alert');
                const safeMessage = String(message || '');
                requestInit = {
                    method: 'POST',
                    redirect: 'manual',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        msgtype: 'markdown',
                        markdown: {
                            title: safeTitle,
                            text: `### ${safeTitle}\n\n${safeMessage}`,
                        },
                    }),
                };
            } else if (channel === 'feishu' || channel === 'lark') {
                const feishuPayload: Record<string, any> = {
                    msg_type: 'text',
                    content: { text: `${title}\n${message}` },
                };
                if (secret) {
                    const feishuTimestamp = String(Math.floor((deps.nowMs ?? Date.now()) / 1000));
                    const feishuSign = crypto
                        .createHmac('sha256', `${feishuTimestamp}\n${secret}`)
                        .digest('base64');
                    feishuPayload.timestamp = feishuTimestamp;
                    feishuPayload.sign = feishuSign;
                }
                requestInit = {
                    method: 'POST',
                    redirect: 'manual',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(feishuPayload),
                };
            } else if (channel === 'wechat' || channel === 'wechatwork') {
                requestInit = {
                    method: 'POST',
                    redirect: 'manual',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        msgtype: 'text',
                        text: { content: `${title}\n${message}` },
                    }),
                };
            } else {
                requestInit = {
                    method: 'POST',
                    redirect: 'manual',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        event,
                        level,
                        title,
                        message,
                        timestamp: timestamp || new Date().toISOString(),
                    }),
                };
            }
        }

        if (secret) {
            const signPayload = typeof requestInit.body === 'string' ? requestInit.body : finalUrl;
            const hmacHex = crypto
                .createHmac('sha256', secret)
                .update(signPayload)
                .digest('hex');
            requestInit.headers = {
                ...((requestInit.headers as Record<string, string>) || {}),
                'X-NMS-Signature': `sha256=${hmacHex}`,
            };
        }

        let lastError: Error | null = null;
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                let response: { ok?: boolean; status?: number; statusText?: string; type?: string };
                if (fetchFn) {
                    response = await fetchFn(finalUrl, {
                        ...requestInit,
                        signal: controller.signal,
                    });
                } else {
                    response = await requestExternalWithPinnedIp(resolvedTarget, {
                        method: requestInit.method || 'GET',
                        headers: (requestInit.headers as Record<string, string>) || {},
                        body: typeof requestInit.body === 'string' ? requestInit.body : undefined,
                        timeoutMs,
                        signal: controller.signal,
                    });
                }

                if (response?.type === 'opaqueredirect' || (typeof response?.status === 'number' && response.status >= 300 && response.status < 400)) {
                    throw Object.assign(new Error('Webhook redirects are not allowed'), { nonRetryable: true });
                }
                if (response && typeof response.ok === 'boolean' && !response.ok) {
                    const status = Number(response.status || 0);
                    const err: any = new Error(`HTTP ${status} ${response.statusText || ''}`.trim());
                    err.nonRetryable = !isRetryableStatus(status);
                    throw err;
                }
                return { success: true, msg: 'Webhook sent successfully', attempts: attempt + 1 };
            } catch (err: any) {
                lastError = err?.name === 'AbortError'
                    ? new Error(`Request timed out after ${timeoutMs}ms`)
                    : (err instanceof Error ? err : new Error(String(err)));
                if (err?.nonRetryable || attempt >= maxRetries) {
                    throw lastError;
                }
                const delay = retryBaseDelayMs * Math.pow(3, attempt);
                await sleep(delay);
            } finally {
                clearTimeout(timer);
            }
        }
        throw lastError || new Error('Webhook delivery failed');
    } catch (err: any) {
        const messageText = err?.name === 'AbortError'
            ? `Request timed out after ${timeoutMs}ms`
            : (err?.message || String(err));
        throw new Error(`Webhook Error [${channel}]: ${messageText}`);
    }
}
