import serverRepository from '../repositories/serverRepository.js';
import { createHttpError } from '../lib/httpError.js';
import { getAuthenticatedPanelClient } from './panelGateway.js';

const LOG_SOURCES = new Set(['panel', 'xray', 'system']);

function normalizeLogSource(value: unknown): string {
    const text = String(value || '').trim().toLowerCase();
    return LOG_SOURCES.has(text) ? text : 'panel';
}

function normalizeLogCount(value: unknown, fallback: number = 100): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.max(1, Math.min(500, Math.floor(parsed)));
}

function isUnsupportedLogEndpoint(error: any): boolean {
    const status = Number(error?.response?.status || 0);
    if ([400, 404, 405, 501].includes(status)) return true;
    const message = String(error?.response?.data?.msg || error?.message || '').toLowerCase();
    return message.includes('not found') || message.includes('not support') || message.includes('unsupported');
}

function extractLogLines(payload: any): string[] {
    const raw = payload?.data?.obj ?? payload?.obj ?? payload;
    if (typeof raw === 'string') {
        return raw
            .split(/\r?\n/)
            .map((line) => String(line || '').trimEnd())
            .filter(Boolean);
    }
    if (Array.isArray(raw)) {
        return raw
            .map((line) => formatLogLine(line))
            .filter(Boolean);
    }
    if (Array.isArray(raw?.lines)) {
        return raw.lines
            .map((line: any) => formatLogLine(line))
            .filter(Boolean);
    }
    return [];
}

function formatLogLine(value: any): string {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'object') return String(value || '').trimEnd();

    const timestamp = String(value.DateTime || value.dateTime || value.time || '').trim();
    const parts = [
        timestamp,
        value.FromAddress ? `FROM=${value.FromAddress}` : '',
        value.ToAddress ? `TO=${value.ToAddress}` : '',
        value.Inbound ? `INBOUND=${value.Inbound}` : '',
        value.Outbound ? `OUTBOUND=${value.Outbound}` : '',
        value.Email ? `EMAIL=${value.Email}` : '',
        value.Event !== undefined && value.Event !== null ? `EVENT=${value.Event}` : '',
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(' ');

    try {
        return JSON.stringify(value);
    } catch {
        return String(value).trimEnd();
    }
}

async function fetchLegacyLogLines(client: any, source: string, count: number): Promise<string[]> {
    const endpoint = source === 'system'
        ? '/server/api/server/log'
        : '/panel/api/server/log';
    const body = new URLSearchParams();
    body.append('count', String(count));
    const res = await client.post(endpoint, body.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    return extractLogLines(res);
}

async function fetchPreferredLogLines(client: any, source: string, count: number): Promise<{
    lines: string[];
    sourcePath: string;
    transport: 'get' | 'post';
}> {
    const endpoint = source === 'xray'
        ? `/panel/api/server/xraylogs/${count}`
        : `/panel/api/server/logs/${count}`;

    try {
        const response = await client.post(endpoint);
        return {
            lines: extractLogLines(response),
            sourcePath: endpoint,
            transport: 'post',
        };
    } catch (postError: any) {
        if (!isUnsupportedLogEndpoint(postError)) throw postError;

        try {
            const response = await client.get(endpoint);
            return {
                lines: extractLogLines(response),
                sourcePath: endpoint,
                transport: 'get',
            };
        } catch (getError: any) {
            if (!isUnsupportedLogEndpoint(getError)) throw getError;
            throw postError;
        }
    }
}

async function fetchServerLogPayload(serverId: string, options: any = {}, deps: any = {}): Promise<any> {
    const servers = deps.serverRepository || serverRepository;
    const getPanelClient = deps.getAuthenticatedPanelClient || getAuthenticatedPanelClient;
    const source = normalizeLogSource(options.source);
    const count = normalizeLogCount(options.count);
    const server = servers.getById(serverId);
    if (!server) {
        throw createHttpError(404, 'Server not found');
    }

    const client = await getPanelClient(serverId);

    if (source === 'panel') {
        try {
            const preferred = await fetchPreferredLogLines(client, 'panel', count);
            if (preferred.lines.length === 0) {
                try {
                    const legacyLines = await fetchLegacyLogLines(client, 'panel', count);
                    if (legacyLines.length > 0) {
                        return {
                            serverId,
                            source,
                            supported: true,
                            lines: legacyLines,
                            warning: '当前节点回退旧版日志接口返回',
                            sourcePath: '/panel/api/server/log',
                        };
                    }
                } catch {
                    // Ignore legacy fallback errors when the preferred endpoint is reachable.
                }
            }
            return {
                serverId,
                source,
                supported: true,
                lines: preferred.lines,
                warning: preferred.transport === 'get' ? '当前节点使用旧版 GET 日志接口兼容返回' : '',
                sourcePath: preferred.sourcePath,
            };
        } catch (error) {
            if (!isUnsupportedLogEndpoint(error)) throw error;
            const lines = await fetchLegacyLogLines(client, 'panel', count);
            return {
                serverId,
                source,
                supported: true,
                lines,
                warning: '当前节点使用旧版日志接口兼容返回',
                sourcePath: '/panel/api/server/log',
            };
        }
    }

    if (source === 'xray') {
        try {
            const preferred = await fetchPreferredLogLines(client, 'xray', count);
            return {
                serverId,
                source,
                supported: true,
                lines: preferred.lines,
                warning: preferred.transport === 'get' ? '当前节点使用旧版 GET Xray 日志接口兼容返回' : '',
                sourcePath: preferred.sourcePath,
            };
        } catch (error) {
            if (!isUnsupportedLogEndpoint(error)) throw error;
            const isSui = String(server?.panelType || '').trim().toLowerCase() === 'sui';
            return {
                serverId,
                source,
                supported: false,
                lines: [],
                warning: isSui ? '当前 s-ui 版本不支持 sing-box 日志接口' : '当前 3x-ui 版本不支持 Xray 日志接口',
                sourcePath: `/panel/api/server/xraylogs/${count}`,
            };
        }
    }

    const lines = await fetchLegacyLogLines(client, 'system', count);
    return {
        serverId,
        source,
        supported: true,
        lines,
        warning: '',
        sourcePath: '/server/api/server/log',
    };
}

export { fetchServerLogPayload, normalizeLogCount, normalizeLogSource };
export const __testing = {
    extractLogLines,
    formatLogLine,
};
