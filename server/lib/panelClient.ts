import http from 'http';
import https from 'https';
import axios, { type AxiosInstance } from 'axios';
import config from '../config.js';
import serverStore from '../store/serverStore.js';
import { isSuiPanelServer } from './panelType.js';
import { ensureSuiPanelClient } from './suiPanelAdapter.js';
import { createSsrfSafeLookup } from './ssrfProtection.js';

const panelSafeLookup = createSsrfSafeLookup({
    label: 'Panel server',
    allowPrivate: () => config.servers?.allowPrivateServerUrl === true,
});

const sharedHttpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 50,
    maxFreeSockets: 10,
    timeout: 60000,
    lookup: panelSafeLookup as any,
});

const sharedHttpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 50,
    maxFreeSockets: 10,
    timeout: 60000,
    lookup: panelSafeLookup as any,
});

const CSRF_HEADER_NAME = 'X-CSRF-Token';
const AUTH_HEADER_NAME = 'Authorization';

export interface PanelAuthError extends Error {
    code?: string;
    isPanelAuthError: boolean;
    cause?: any;
}

export function createPanelAuthError(code: string, message: string, cause?: any): PanelAuthError {
    const error = new Error(message) as PanelAuthError;
    error.code = code;
    error.isPanelAuthError = true;
    if (cause) error.cause = cause;
    return error;
}

export interface PanelCompatibilityError extends Error {
    code?: string;
    isPanelCompatibilityError: boolean;
    cause?: any;
}

function createPanelCompatibilityError(code: string, message: string, cause?: any): PanelCompatibilityError {
    const error = new Error(message) as PanelCompatibilityError;
    error.code = code;
    error.isPanelCompatibilityError = true;
    if (cause) error.cause = cause;
    return error;
}

export function normalizePanelErrorMessage(error: any, fallback: string = 'Panel request failed'): string {
    return String(
        error?.response?.data?.msg
        || error?.message
        || fallback
    ).trim();
}

export function isUnsupportedPanelStatusError(error: any): boolean {
    const status = Number(error?.response?.status || 0);
    if ([404, 405, 410, 501].includes(status)) return true;
    const message = normalizePanelErrorMessage(error, '').toLowerCase();
    return message.includes('method not allowed')
        || message.includes('not found')
        || message.includes('unsupported')
        || message.includes('not support')
        || message.includes('not implemented');
}

function isUnsupportedPanelCsrfError(error: any): boolean {
    const status = Number(error?.response?.status || 0);
    if ([404, 405, 410, 501].includes(status)) return true;
    const message = normalizePanelErrorMessage(error, '').toLowerCase();
    return message.includes('method not allowed')
        || message.includes('not found')
        || message.includes('unsupported')
        || message.includes('not support')
        || message.includes('not implemented');
}

function isSkippablePreLoginCsrfError(error: any): boolean {
    const status = Number(error?.response?.status || 0);
    return [401, 403].includes(status) || isUnsupportedPanelCsrfError(error);
}

function isPlainJsonObject(value: unknown): value is Record<string, any> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function assertValidPanelJsonResponse(response: any, contextLabel: string): any {
    const data = response?.data;
    if (!isPlainJsonObject(data)) {
        const error: any = new Error(`${contextLabel} returned an unexpected non-JSON response`);
        error.code = 'PANEL_INVALID_RESPONSE';
        error.response = response;
        throw error;
    }
    if (data.success === false) {
        const error: any = new Error(String(data.msg || data.message || `${contextLabel} failed`));
        error.code = 'PANEL_API_ERROR';
        error.response = response;
        throw error;
    }
    return response;
}

function extractPanelCsrfToken(payload: any): string {
    const rawString = typeof payload === 'string' && !/^\s*</.test(payload) && !/[\r\n]/.test(payload)
        ? payload
        : '';
    const candidates = [
        payload?.obj,
        payload?.token,
        payload?.csrfToken,
        payload?.csrf,
        rawString,
    ];
    return candidates
        .map((item) => String(item || '').trim())
        .find(Boolean) || '';
}

function setPanelClientHeader(client: AxiosInstance, name: string, value: string): void {
    if (!client?.defaults?.headers) return;
    if (!value) {
        delete (client.defaults.headers as any)[name];
        if (client.defaults.headers.common) {
            delete client.defaults.headers.common[name];
        }
        return;
    }
    (client.defaults.headers as any)[name] = value;
    if (client.defaults.headers.common) {
        client.defaults.headers.common[name] = value;
    }
}

function setPanelApiToken(client: AxiosInstance, token: string): void {
    const normalizedToken = String(token || '').trim();
    if (!normalizedToken) {
        setPanelClientHeader(client, AUTH_HEADER_NAME, '');
        return;
    }
    setPanelClientHeader(client, AUTH_HEADER_NAME, `Bearer ${normalizedToken}`);
}

async function refreshPanelCsrfToken(client: AxiosInstance, path: string, options: { ignoreUnsupported?: boolean; ignorePreLoginFailure?: boolean } = {}): Promise<string> {
    try {
        const res = await client.get(path);
        const token = extractPanelCsrfToken(res.data);
        if (token) {
            setPanelClientHeader(client, CSRF_HEADER_NAME, token);
        }
        return token;
    } catch (error) {
        if (options.ignoreUnsupported === true && isUnsupportedPanelCsrfError(error)) {
            return '';
        }
        if (options.ignorePreLoginFailure === true && isSkippablePreLoginCsrfError(error)) {
            return '';
        }
        throw error;
    }
}

export function derivePanelHealthFromStatus(statusPayload: any): {
    health: string;
    reasonCode: string;
    reasonMessage: string;
    retryable: boolean;
} {
    const xrayState = String(statusPayload?.obj?.xray?.state || '').trim().toLowerCase();
    if (!xrayState || xrayState === 'running') {
        return {
            health: 'healthy',
            reasonCode: 'none',
            reasonMessage: '',
            retryable: false,
        };
    }
    return {
        health: 'degraded',
        reasonCode: 'xray_not_running',
        reasonMessage: String(statusPayload?.obj?.xray?.errorMsg || `xray=${xrayState}`).trim(),
        retryable: true,
    };
}

export function classifyPanelError(error: any, options: { context?: string } = {}): {
    reasonCode: string;
    reasonMessage: string;
    retryable: boolean;
    health: string;
} {
    const message = normalizePanelErrorMessage(error, 'Panel request failed');
    const lower = message.toLowerCase();
    const code = String(error?.code || '').trim();
    const status = Number(error?.response?.status || 0);
    const context = String(options.context || '').trim();

    if (code === 'PANEL_CREDENTIAL_MISSING') {
        return {
            reasonCode: 'credentials_missing',
            reasonMessage: message || 'Panel credentials are missing.',
            retryable: false,
            health: 'degraded',
        };
    }

    if (code === 'PANEL_CREDENTIAL_UNREADABLE') {
        return {
            reasonCode: 'credentials_unreadable',
            reasonMessage: message || 'Stored panel credentials cannot be decrypted.',
            retryable: false,
            health: 'degraded',
        };
    }

    if (code === 'PANEL_LOGIN_FAILED' || status === 401 || status === 403) {
        return {
            reasonCode: 'auth_failed',
            reasonMessage: message,
            retryable: false,
            health: 'degraded',
        };
    }

    if (code === 'PANEL_STATUS_UNSUPPORTED' || (context === 'server_status' && isUnsupportedPanelStatusError(error))) {
        return {
            reasonCode: 'status_unsupported',
            reasonMessage: message || 'This 3x-ui build does not expose a compatible server status endpoint.',
            retryable: false,
            health: 'degraded',
        };
    }

    if (
        ['ENOTFOUND', 'EAI_AGAIN'].includes(code)
        || lower.includes('enotfound')
        || lower.includes('getaddrinfo')
        || lower.includes('dns')
    ) {
        return {
            reasonCode: 'dns_error',
            reasonMessage: message,
            retryable: true,
            health: 'unreachable',
        };
    }

    if (
        ['ECONNABORTED', 'ETIMEDOUT'].includes(code)
        || lower.includes('timeout')
        || lower.includes('timed out')
    ) {
        return {
            reasonCode: 'connect_timeout',
            reasonMessage: message,
            retryable: true,
            health: 'unreachable',
        };
    }

    if (
        code === 'ECONNREFUSED'
        || lower.includes('econnrefused')
        || lower.includes('connection refused')
    ) {
        return {
            reasonCode: 'connection_refused',
            reasonMessage: message,
            retryable: true,
            health: 'unreachable',
        };
    }

    if (
        ['ERR_NETWORK', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(code)
        || lower.includes('network error')
        || lower.includes('socket hang up')
        || lower.includes('ehostunreach')
        || lower.includes('network is unreachable')
    ) {
        return {
            reasonCode: 'network_error',
            reasonMessage: message,
            retryable: true,
            health: 'unreachable',
        };
    }

    return {
        reasonCode: 'panel_request_failed',
        reasonMessage: message,
        retryable: true,
        health: 'degraded',
    };
}

export async function fetchPanelServerStatus(client: AxiosInstance): Promise<any> {
    let getError: any = null;
    try {
        return assertValidPanelJsonResponse(
            await client.get('/panel/api/server/status'),
            'Panel status endpoint'
        );
    } catch (error) {
        getError = error;
    }

    try {
        return assertValidPanelJsonResponse(
            await client.post('/panel/api/server/status'),
            'Panel status endpoint'
        );
    } catch (postError) {
        const getUnsupported = isUnsupportedPanelStatusError(getError);
        const postUnsupported = isUnsupportedPanelStatusError(postError);

        if (getUnsupported && postUnsupported) {
            throw createPanelCompatibilityError(
                'PANEL_STATUS_UNSUPPORTED',
                'Panel status endpoint is not supported by this 3x-ui build.',
                postError
            );
        }

        if (postUnsupported && !getUnsupported) {
            throw getError;
        }

        if (!postUnsupported) {
            throw postError;
        }

        throw getError || postError;
    }
}

export interface PanelClientWrapper {
    client: AxiosInstance;
    server: any;
    baseURL: string;
}

export function mergeCookieHeader(existingCookie: string = '', incomingSetCookies: string[] | string = []): string {
    const cookieMap = new Map<string, string>();
    const addPair = (pairStr: string) => {
        const trimmed = String(pairStr || '').trim();
        if (!trimmed) return;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) return;
        const name = trimmed.slice(0, eqIdx).trim();
        const value = trimmed.slice(eqIdx + 1).trim();
        if (name) {
            cookieMap.set(name, value);
        }
    };

    for (const part of String(existingCookie || '').split(';')) {
        addPair(part);
    }
    const headersList = Array.isArray(incomingSetCookies)
        ? incomingSetCookies
        : (incomingSetCookies ? [incomingSetCookies] : []);
    for (const rawHeader of headersList) {
        addPair(String(rawHeader || '').split(';')[0]);
    }
    return Array.from(cookieMap.entries())
        .map(([name, value]) => `${name}=${value}`)
        .join('; ');
}

function shouldUseStoredPanelSession(options: any = {}): boolean {
    return options.username === undefined
        && options.password === undefined
        && options.apiToken === undefined;
}

/**
 * Create an axios instance configured for a specific 3x-ui panel server.
 * Handles session cookie management automatically.
 */
export async function createPanelClient(serverId: string, options: any = {}): Promise<PanelClientWrapper> {
    const storedServer = serverStore.getById(serverId);
    if (!storedServer) {
        throw new Error('Server not found');
    }
    const hasManualPasswordCredentials = options.username !== undefined || options.password !== undefined;
    const useStoredSession = shouldUseStoredPanelSession(options);
    const server = {
        ...storedServer,
        username: options.username !== undefined ? String(options.username || '').trim() : storedServer.username,
        password: options.password !== undefined ? String(options.password || '') : storedServer.password,
        apiToken: options.apiToken !== undefined
            ? String(options.apiToken || '').trim()
            : (options.forceLogin === true && hasManualPasswordCredentials ? '' : storedServer.apiToken),
    };

    const baseURL = `${server.url}${server.basePath === '/' ? '' : server.basePath}`;

    const client = axios.create({
        baseURL,
        timeout: 30000,
        maxRedirects: 0,
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        httpAgent: sharedHttpAgent,
        httpsAgent: sharedHttpsAgent,
    });

    // Attach session cookie if available (only for stored server credentials)
    const sessionCookie = useStoredSession ? serverStore.getSession(serverId) : '';
    if (sessionCookie) {
        client.defaults.headers.Cookie = sessionCookie;
    }
    if (String(server.apiToken || '').trim()) {
        setPanelApiToken(client, server.apiToken);
    }

    // Intercept responses to capture Set-Cookie headers
    client.interceptors.response.use(
        (response) => {
            const setCookie = response.headers['set-cookie'];
            if (setCookie) {
                const sessionStr = mergeCookieHeader(
                    String(client.defaults.headers.Cookie || ''),
                    setCookie
                );
                if (sessionStr) {
                    client.defaults.headers.Cookie = sessionStr;
                    if (useStoredSession) {
                        serverStore.setSession(serverId, sessionStr);
                    }
                }
            }
            return response;
        },
        (error) => {
            // If 401, clear session (only when using stored credentials)
            if (useStoredSession && error.response && error.response.status === 401) {
                serverStore.clearSession(serverId);
            }
            return Promise.reject(error);
        }
    );

    return { client, server, baseURL };
}

async function ensurePanelApiTokenAuthenticated(client: AxiosInstance): Promise<AxiosInstance> {
    try {
        const res = await fetchPanelServerStatus(client);
        if (isPlainJsonObject(res?.data) && res.data.success !== false) {
            return client;
        }
        throw createPanelAuthError('PANEL_LOGIN_FAILED', res?.data?.msg || 'API token authentication failed');
    } catch (error: any) {
        if (error?.isPanelAuthError) {
            throw error;
        }
        const status = Number(error?.response?.status || 0);
        const panelMessage = normalizePanelErrorMessage(error, 'API token authentication failed');
        if ([401, 403, 404].includes(status) || error?.response?.data?.success === false) {
            throw createPanelAuthError(
                'PANEL_LOGIN_FAILED',
                panelMessage || 'API token authentication failed',
                error
            );
        }
        throw error;
    }
}

/**
 * s-ui nodes get a facade that speaks the 3x-ui API NMS uses (see suiPanelAdapter).
 */
async function ensureSuiAuthenticated(serverId: string, storedServer: any, options: any = {}): Promise<AxiosInstance> {
    const hasManualPasswordCredentials = options.username !== undefined || options.password !== undefined;
    const server = {
        ...storedServer,
        username: options.username !== undefined ? String(options.username || '').trim() : storedServer.username,
        password: options.password !== undefined ? String(options.password || '') : storedServer.password,
        apiToken: options.apiToken !== undefined
            ? String(options.apiToken || '').trim()
            : (options.forceLogin === true && hasManualPasswordCredentials ? '' : storedServer.apiToken),
    };
    // Manual credentials under test must not overwrite the stored session.
    const useStoredSession = !hasManualPasswordCredentials && options.apiToken === undefined;
    let transientCookie = '';
    return ensureSuiPanelClient(server, {
        forceLogin: options.forceLogin === true,
        httpAgent: sharedHttpAgent,
        httpsAgent: sharedHttpsAgent,
        sessionStore: useStoredSession
            ? {
                get: () => serverStore.getSession(serverId),
                set: (cookie: string) => serverStore.setSession(serverId, cookie),
                clear: () => serverStore.clearSession(serverId),
            }
            : {
                get: () => transientCookie,
                set: (cookie: string) => { transientCookie = cookie; },
                clear: () => { transientCookie = ''; },
            },
    });
}

/**
 * Ensure authenticated session with the panel.
 * Logs in if no session exists.
 */
export async function ensureAuthenticated(serverId: string, options: any = {}): Promise<AxiosInstance> {
    const forceLogin = options?.forceLogin === true;
    const storedServer = serverStore.getById(serverId);
    if (storedServer && isSuiPanelServer(storedServer)) {
        return ensureSuiAuthenticated(serverId, storedServer, options);
    }
    const { client, server } = await createPanelClient(serverId, options);
    const useStoredSession = shouldUseStoredPanelSession(options);
    const hasManualPasswordCredentials = options.username !== undefined || options.password !== undefined;
    const shouldUseApiToken = String(server.apiToken || '').trim()
        && !(forceLogin && options.apiToken === undefined && hasManualPasswordCredentials);

    if (shouldUseApiToken) {
        return ensurePanelApiTokenAuthenticated(client);
    }

    // Check if current session is valid by trying to get status
    const existingSession = useStoredSession ? serverStore.getSession(serverId) : '';
    if (existingSession && !forceLogin) {
        try {
            await refreshPanelCsrfToken(client, '/panel/csrf-token', { ignoreUnsupported: true });
            const res = await fetchPanelServerStatus(client);
            if (isPlainJsonObject(res?.data) && res.data.success !== false) {
                return client;
            }
        } catch {
            // Session expired, proceed to login
        }
    }

    if (!String(server.username || '').trim()) {
        if (server.apiTokenUnreadable) {
            throw createPanelAuthError(
                'PANEL_CREDENTIAL_UNREADABLE',
                'Stored panel API token cannot be decrypted, please re-enter and save credentials.'
            );
        }
        throw createPanelAuthError(
            'PANEL_CREDENTIAL_MISSING',
            'Panel username is missing, please update server credentials.'
        );
    }
    if (!String(server.password || '').trim()) {
        const reason = server.credentialUnreadable
            ? 'Stored panel credentials cannot be decrypted, please re-enter and save credentials.'
            : (server.apiTokenUnreadable
                ? 'Stored panel API token cannot be decrypted, please re-enter and save credentials.'
                : 'Panel password is missing, please update server credentials.');
        throw createPanelAuthError(
            (server.credentialUnreadable || server.apiTokenUnreadable) ? 'PANEL_CREDENTIAL_UNREADABLE' : 'PANEL_CREDENTIAL_MISSING',
            reason
        );
    }

    // Login
    try {
        await refreshPanelCsrfToken(client, '/csrf-token', {
            ignoreUnsupported: true,
            ignorePreLoginFailure: true,
        });
        const loginRes = await client.post('/login', `username=${encodeURIComponent(server.username)}&password=${encodeURIComponent(server.password)}`);
        if (!isPlainJsonObject(loginRes?.data)) {
            const invalidError: any = new Error('Panel login returned an unexpected non-JSON response');
            invalidError.code = 'PANEL_INVALID_RESPONSE';
            invalidError.response = loginRes;
            throw invalidError;
        }
        if (loginRes.data.success) {
            await refreshPanelCsrfToken(client, '/panel/csrf-token', { ignoreUnsupported: true }).catch(() => '');
            return client;
        }
        throw createPanelAuthError('PANEL_LOGIN_FAILED', loginRes.data?.msg || 'Login failed');
    } catch (e: any) {
        if (useStoredSession) {
            serverStore.clearSession(serverId);
        }
        if (e?.isPanelAuthError) {
            throw e;
        }
        const panelMessage = e?.response?.data?.msg || e?.message || 'Login failed';
        if ([401, 403].includes(Number(e?.response?.status || 0))) {
            throw createPanelAuthError('PANEL_LOGIN_FAILED', panelMessage, e);
        }
        const requestError: any = new Error(`Failed to authenticate with panel: ${panelMessage}`);
        requestError.code = e?.code;
        requestError.response = e?.response;
        requestError.request = e?.request;
        requestError.cause = e;
        throw requestError;
    }
}
