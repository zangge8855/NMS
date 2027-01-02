import crypto from 'crypto';
import systemSettingsStore from '../store/systemSettingsStore.js';
import {
    requestExternalWithPinnedIp,
    resolveExternalHttpTarget,
    type ExternalHttpResponse,
} from './ssrfProtection.js';

export interface OffsiteBackupConfig {
    offsiteEnabled?: boolean;
    offsiteProvider?: 's3' | 'webdav' | string;
    offsiteRetentionCount?: number;
    s3Endpoint?: string;
    s3Region?: string;
    s3Bucket?: string;
    s3Prefix?: string;
    s3AccessKeyId?: string;
    s3SecretAccessKey?: string;
    s3ForcePathStyle?: boolean;
    webdavUrl?: string;
    webdavUsername?: string;
    webdavPassword?: string;
    webdavPrefix?: string;
}

export interface OffsiteRequestDeps {
    fetchImpl?: (url: string, init: {
        method: string;
        headers: Record<string, string>;
        body?: string | Buffer;
        timeoutMs?: number;
    }) => Promise<{ ok: boolean; status: number; statusText?: string; text: () => Promise<string> }>;
    lookup?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
    timeoutMs?: number;
    now?: Date;
}

export interface OffsiteUploadStatus {
    lastUploadAt: string | null;
    lastProvider: string;
    lastRemoteKey: string;
    lastPrunedCount: number;
    lastError: string;
}

const DEFAULT_OFFSITE_TIMEOUT_MS = 30_000;
const MASKED_SENTINEL = '********';

const statusState: OffsiteUploadStatus = {
    lastUploadAt: null,
    lastProvider: '',
    lastRemoteKey: '',
    lastPrunedCount: 0,
    lastError: '',
};

export function getOffsiteBackupStatus(): OffsiteUploadStatus {
    return { ...statusState };
}

function sha256Hex(data: string | Buffer): string {
    return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
    return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function awsUriEncode(input: string, encodeSlash = true): string {
    return encodeURIComponent(input)
        .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
        .replace(/%2F/g, encodeSlash ? '%2F' : '/');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const year = date.getUTCFullYear();
    const month = pad2(date.getUTCMonth() + 1);
    const day = pad2(date.getUTCDate());
    const hour = pad2(date.getUTCHours());
    const minute = pad2(date.getUTCMinutes());
    const second = pad2(date.getUTCSeconds());
    const dateStamp = `${year}${month}${day}`;
    return {
        dateStamp,
        amzDate: `${dateStamp}T${hour}${minute}${second}Z`,
    };
}

/**
 * Computes AWS Signature Version 4 headers for S3-compatible object storage
 * (AWS S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi, etc.).
 */
export function signS3Request(params: {
    method: string;
    url: URL | string;
    region: string;
    service?: string;
    accessKeyId: string;
    secretAccessKey: string;
    headers?: Record<string, string>;
    payload?: string | Buffer;
    payloadHash?: string;
    date?: Date;
}): { headers: Record<string, string>; canonicalRequest: string; stringToSign: string; signature: string } {
    const parsedUrl = typeof params.url === 'string' ? new URL(params.url) : params.url;
    const method = String(params.method || 'GET').toUpperCase();
    const region = String(params.region || 'auto').trim() || 'auto';
    const service = String(params.service || 's3').trim() || 's3';
    const accessKeyId = String(params.accessKeyId || '').trim();
    const secretAccessKey = String(params.secretAccessKey || '').trim();
    if (!accessKeyId || !secretAccessKey) {
        throw new Error('S3 accessKeyId and secretAccessKey are required');
    }

    const { amzDate, dateStamp } = formatAmzDate(params.date || new Date());
    const payloadHash = params.payloadHash || sha256Hex(params.payload ?? '');

    const rawHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(params.headers || {})) {
        if (v === undefined || v === null) continue;
        rawHeaders[k.toLowerCase()] = String(v).trim();
    }
    rawHeaders.host = parsedUrl.host;
    rawHeaders['x-amz-content-sha256'] = payloadHash;
    rawHeaders['x-amz-date'] = amzDate;

    const sortedHeaderNames = Object.keys(rawHeaders).sort();
    const canonicalHeaders = sortedHeaderNames
        .map((name) => `${name}:${rawHeaders[name].replace(/\s+/g, ' ')}\n`)
        .join('');
    const signedHeaders = sortedHeaderNames.join(';');

    const canonicalUri = awsUriEncode(decodeURIComponent(parsedUrl.pathname || '/'), false);
    const queryEntries: Array<[string, string]> = [];
    parsedUrl.searchParams.forEach((value, key) => {
        queryEntries.push([awsUriEncode(key, true), awsUriEncode(value, true)]);
    });
    queryEntries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    const canonicalQueryString = queryEntries.map(([k, v]) => `${k}=${v}`).join('&');

    const canonicalRequest = [
        method,
        canonicalUri,
        canonicalQueryString,
        canonicalHeaders,
        signedHeaders,
        payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        credentialScope,
        sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, service);
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const finalHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(params.headers || {})) {
        if (v !== undefined && v !== null) finalHeaders[k] = String(v);
    }
    finalHeaders['x-amz-date'] = amzDate;
    finalHeaders['x-amz-content-sha256'] = payloadHash;
    finalHeaders.Authorization = authorization;

    return {
        headers: finalHeaders,
        canonicalRequest,
        stringToSign,
        signature,
    };
}

function normalizeRemotePrefix(prefix: unknown): string {
    const cleaned = String(prefix || '')
        .trim()
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');
    return cleaned ? `${cleaned}/` : '';
}

export function buildS3ObjectUrl(cfg: OffsiteBackupConfig, objectKey = ''): URL {
    const rawEndpoint = String(cfg.s3Endpoint || '').trim();
    const bucket = String(cfg.s3Bucket || '').trim();
    if (!rawEndpoint) throw new Error('S3 endpoint URL is required');
    if (!bucket) throw new Error('S3 bucket name is required');

    const base = new URL(rawEndpoint);
    const forcePathStyle = cfg.s3ForcePathStyle !== false;
    const keyPart = String(objectKey || '').replace(/^\/+/, '');
    const encodedKey = keyPart ? keyPart.split('/').map((seg) => encodeURIComponent(seg)).join('/') : '';

    if (forcePathStyle) {
        const basePath = base.pathname.replace(/\/+$/, '');
        base.pathname = `${basePath}/${encodeURIComponent(bucket)}${encodedKey ? `/${encodedKey}` : ''}`;
    } else {
        base.hostname = `${bucket}.${base.hostname}`;
        const basePath = base.pathname.replace(/\/+$/, '');
        base.pathname = `${basePath}/${encodedKey}`;
    }
    base.search = '';
    return base;
}

async function sendOffsiteHttpRequest(
    url: URL | string,
    init: {
        method: string;
        headers: Record<string, string>;
        body?: string | Buffer;
        label: string;
    },
    deps: OffsiteRequestDeps = {}
): Promise<{ ok: boolean; status: number; statusText: string; text: () => Promise<string> }> {
    const timeoutMs = Number.isFinite(Number(deps.timeoutMs)) && Number(deps.timeoutMs) > 0
        ? Math.floor(Number(deps.timeoutMs))
        : DEFAULT_OFFSITE_TIMEOUT_MS;
    const resolved = await resolveExternalHttpTarget(typeof url === 'string' ? url : url.toString(), {
        label: init.label,
        lookup: deps.lookup,
    });
    const finalUrl = resolved.url.toString();

    if (typeof deps.fetchImpl === 'function') {
        const res = await deps.fetchImpl(finalUrl, {
            method: init.method,
            headers: init.headers,
            body: init.body,
            timeoutMs,
        });
        return {
            ok: Boolean(res.ok),
            status: Number(res.status || 0),
            statusText: String(res.statusText || ''),
            text: () => res.text(),
        };
    }

    const res: ExternalHttpResponse = await requestExternalWithPinnedIp(resolved, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        timeoutMs,
    });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        throw new Error(`${init.label} redirects are not allowed`);
    }
    return {
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        text: () => res.text(),
    };
}

function decodeXmlEntities(text: string): string {
    return String(text || '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
}

function parseS3ListXml(xml: string): Array<{ key: string; lastModified: string }> {
    const entries: Array<{ key: string; lastModified: string }> = [];
    const blockRegex = /<Contents\b[^>]*>([\s\S]*?)<\/Contents>/gi;
    let match: RegExpExecArray | null;
    while ((match = blockRegex.exec(xml)) !== null) {
        const block = match[1];
        const keyMatch = block.match(/<Key>([\s\S]*?)<\/Key>/i);
        if (!keyMatch) continue;
        const key = decodeXmlEntities(keyMatch[1].trim());
        const modMatch = block.match(/<LastModified>([\s\S]*?)<\/LastModified>/i);
        entries.push({
            key,
            lastModified: modMatch ? modMatch[1].trim() : '',
        });
    }
    return entries;
}

export async function uploadToS3(
    cfg: OffsiteBackupConfig,
    filename: string,
    buffer: Buffer,
    deps: OffsiteRequestDeps = {}
): Promise<{ key: string; status: number }> {
    const prefix = normalizeRemotePrefix(cfg.s3Prefix);
    const objectKey = `${prefix}${filename}`;
    const url = buildS3ObjectUrl(cfg, objectKey);
    const signed = signS3Request({
        method: 'PUT',
        url,
        region: cfg.s3Region || 'auto',
        accessKeyId: cfg.s3AccessKeyId || '',
        secretAccessKey: cfg.s3SecretAccessKey || '',
        headers: {
            'Content-Type': 'application/octet-stream',
        },
        payload: buffer,
        date: deps.now,
    });
    const res = await sendOffsiteHttpRequest(url, {
        method: 'PUT',
        headers: signed.headers,
        body: buffer,
        label: 'S3 backup endpoint',
    }, deps);
    if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new Error(`S3 upload failed (${res.status}): ${bodyText.slice(0, 200) || res.statusText}`);
    }
    return { key: objectKey, status: res.status };
}

export async function listS3Backups(
    cfg: OffsiteBackupConfig,
    deps: OffsiteRequestDeps = {}
): Promise<Array<{ key: string; lastModified: string }>> {
    const prefix = normalizeRemotePrefix(cfg.s3Prefix);
    const url = buildS3ObjectUrl(cfg, '');
    url.searchParams.set('list-type', '2');
    if (prefix) url.searchParams.set('prefix', prefix);
    const signed = signS3Request({
        method: 'GET',
        url,
        region: cfg.s3Region || 'auto',
        accessKeyId: cfg.s3AccessKeyId || '',
        secretAccessKey: cfg.s3SecretAccessKey || '',
        date: deps.now,
    });
    const res = await sendOffsiteHttpRequest(url, {
        method: 'GET',
        headers: signed.headers,
        label: 'S3 backup endpoint',
    }, deps);
    if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new Error(`S3 list failed (${res.status}): ${bodyText.slice(0, 200) || res.statusText}`);
    }
    const xml = await res.text();
    return parseS3ListXml(xml)
        .filter((entry) => entry.key.endsWith('.nmsbak'))
        .sort((a, b) => {
            const diff = Date.parse(b.lastModified || '') - Date.parse(a.lastModified || '');
            if (Number.isFinite(diff) && diff !== 0) return diff;
            return b.key.localeCompare(a.key);
        });
}

export async function pruneS3Backups(
    cfg: OffsiteBackupConfig,
    retentionCount: number,
    deps: OffsiteRequestDeps = {}
): Promise<string[]> {
    const maxKeep = Math.max(1, Math.floor(Number(retentionCount) || 14));
    const entries = await listS3Backups(cfg, deps);
    if (entries.length <= maxKeep) return [];

    const toDelete = entries.slice(maxKeep);
    const deleted: string[] = [];
    for (const item of toDelete) {
        const url = buildS3ObjectUrl(cfg, item.key);
        const signed = signS3Request({
            method: 'DELETE',
            url,
            region: cfg.s3Region || 'auto',
            accessKeyId: cfg.s3AccessKeyId || '',
            secretAccessKey: cfg.s3SecretAccessKey || '',
            date: deps.now,
        });
        const res = await sendOffsiteHttpRequest(url, {
            method: 'DELETE',
            headers: signed.headers,
            label: 'S3 backup endpoint',
        }, deps);
        if (res.ok || res.status === 204 || res.status === 404) {
            deleted.push(item.key);
        }
    }
    return deleted;
}

export async function testS3Connection(
    cfg: OffsiteBackupConfig,
    deps: OffsiteRequestDeps = {}
): Promise<{ ok: true; bucket: string; prefix: string }> {
    const prefix = normalizeRemotePrefix(cfg.s3Prefix);
    const url = buildS3ObjectUrl(cfg, '');
    url.searchParams.set('list-type', '2');
    url.searchParams.set('max-keys', '1');
    if (prefix) url.searchParams.set('prefix', prefix);
    const signed = signS3Request({
        method: 'GET',
        url,
        region: cfg.s3Region || 'auto',
        accessKeyId: cfg.s3AccessKeyId || '',
        secretAccessKey: cfg.s3SecretAccessKey || '',
        date: deps.now,
    });
    const res = await sendOffsiteHttpRequest(url, {
        method: 'GET',
        headers: signed.headers,
        label: 'S3 backup endpoint',
    }, deps);
    if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new Error(`S3 connection failed (${res.status}): ${bodyText.slice(0, 200) || res.statusText}`);
    }
    return {
        ok: true,
        bucket: String(cfg.s3Bucket || ''),
        prefix,
    };
}

// ── WebDAV Client ──

function buildWebdavHeaders(cfg: OffsiteBackupConfig, extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    const username = String(cfg.webdavUsername || '').trim();
    const password = String(cfg.webdavPassword || '');
    if (username || password) {
        headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
    }
    return headers;
}

export function buildWebdavTargetUrl(cfg: OffsiteBackupConfig, filename = ''): URL {
    const rawBase = String(cfg.webdavUrl || '').trim();
    if (!rawBase) throw new Error('WebDAV URL is required');
    const base = new URL(rawBase);
    const basePath = base.pathname.replace(/\/+$/, '');
    const prefix = normalizeRemotePrefix(cfg.webdavPrefix).replace(/\/+$/, '');
    const prefixSegments = prefix ? prefix.split('/').map((s) => encodeURIComponent(s)).join('/') : '';
    const fileSegment = filename ? encodeURIComponent(filename) : '';
    const parts = [basePath, prefixSegments, fileSegment].filter(Boolean);
    base.pathname = `${parts.join('/')}${!filename ? '/' : ''}`;
    if (!base.pathname.startsWith('/')) base.pathname = `/${base.pathname}`;
    base.search = '';
    return base;
}

function parseWebdavPropfindHrefs(xml: string): string[] {
    const results: string[] = [];
    const regex = /<(?:[a-z0-9_-]+:)?href>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?href>/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(xml)) !== null) {
        const href = decodeXmlEntities(match[1].trim());
        const baseName = decodeURIComponent(href.split('/').filter(Boolean).pop() || '');
        if (baseName.endsWith('.nmsbak')) {
            results.push(baseName);
        }
    }
    return Array.from(new Set(results)).sort((a, b) => b.localeCompare(a));
}

export async function uploadToWebdav(
    cfg: OffsiteBackupConfig,
    filename: string,
    buffer: Buffer,
    deps: OffsiteRequestDeps = {}
): Promise<{ key: string; status: number }> {
    const dirUrl = buildWebdavTargetUrl(cfg, '');
    // Best-effort MKCOL to ensure remote prefix directory exists (ignore 405 Already Exists)
    try {
        await sendOffsiteHttpRequest(dirUrl, {
            method: 'MKCOL',
            headers: buildWebdavHeaders(cfg),
            label: 'WebDAV backup endpoint',
        }, deps);
    } catch {
        // Ignore directory creation errors if parent already exists or server rejects MKCOL
    }

    const fileUrl = buildWebdavTargetUrl(cfg, filename);
    const res = await sendOffsiteHttpRequest(fileUrl, {
        method: 'PUT',
        headers: buildWebdavHeaders(cfg, {
            'Content-Type': 'application/octet-stream',
        }),
        body: buffer,
        label: 'WebDAV backup endpoint',
    }, deps);
    if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        throw new Error(`WebDAV upload failed (${res.status}): ${bodyText.slice(0, 200) || res.statusText}`);
    }
    return { key: filename, status: res.status };
}

export async function listWebdavBackups(
    cfg: OffsiteBackupConfig,
    deps: OffsiteRequestDeps = {}
): Promise<string[]> {
    const dirUrl = buildWebdavTargetUrl(cfg, '');
    const res = await sendOffsiteHttpRequest(dirUrl, {
        method: 'PROPFIND',
        headers: buildWebdavHeaders(cfg, {
            Depth: '1',
            'Content-Type': 'application/xml; charset=utf-8',
        }),
        body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getlastmodified/></d:prop></d:propfind>',
        label: 'WebDAV backup endpoint',
    }, deps);
    if (!res.ok && res.status !== 207) {
        const bodyText = await res.text().catch(() => '');
        throw new Error(`WebDAV list failed (${res.status}): ${bodyText.slice(0, 200) || res.statusText}`);
    }
    const xml = await res.text();
    return parseWebdavPropfindHrefs(xml);
}

export async function pruneWebdavBackups(
    cfg: OffsiteBackupConfig,
    retentionCount: number,
    deps: OffsiteRequestDeps = {}
): Promise<string[]> {
    const maxKeep = Math.max(1, Math.floor(Number(retentionCount) || 14));
    const names = await listWebdavBackups(cfg, deps);
    if (names.length <= maxKeep) return [];

    const toDelete = names.slice(maxKeep);
    const deleted: string[] = [];
    for (const filename of toDelete) {
        const fileUrl = buildWebdavTargetUrl(cfg, filename);
        const res = await sendOffsiteHttpRequest(fileUrl, {
            method: 'DELETE',
            headers: buildWebdavHeaders(cfg),
            label: 'WebDAV backup endpoint',
        }, deps);
        if (res.ok || res.status === 204 || res.status === 404) {
            deleted.push(filename);
        }
    }
    return deleted;
}

export async function testWebdavConnection(
    cfg: OffsiteBackupConfig,
    deps: OffsiteRequestDeps = {}
): Promise<{ ok: true; url: string }> {
    const dirUrl = buildWebdavTargetUrl(cfg, '');
    const res = await sendOffsiteHttpRequest(dirUrl, {
        method: 'PROPFIND',
        headers: buildWebdavHeaders(cfg, { Depth: '0' }),
        label: 'WebDAV backup endpoint',
    }, deps);
    if (!res.ok && res.status !== 207) {
        const bodyText = await res.text().catch(() => '');
        throw new Error(`WebDAV connection failed (${res.status}): ${bodyText.slice(0, 200) || res.statusText}`);
    }
    return {
        ok: true,
        url: dirUrl.toString(),
    };
}

function resolveEffectiveBackupConfig(overrideCfg?: OffsiteBackupConfig): OffsiteBackupConfig {
    const stored = systemSettingsStore.getBackup();
    if (!overrideCfg) return stored;
    const merged: OffsiteBackupConfig = {
        ...stored,
        ...overrideCfg,
    };
    if (overrideCfg.s3AccessKeyId === MASKED_SENTINEL) {
        merged.s3AccessKeyId = stored.s3AccessKeyId;
    }
    if (overrideCfg.s3SecretAccessKey === MASKED_SENTINEL) {
        merged.s3SecretAccessKey = stored.s3SecretAccessKey;
    }
    if (overrideCfg.webdavPassword === MASKED_SENTINEL) {
        merged.webdavPassword = stored.webdavPassword;
    }
    return merged;
}

export async function uploadBackupOffsite(
    archive: { filename: string; buffer: Buffer },
    options: { configOverride?: OffsiteBackupConfig; deps?: OffsiteRequestDeps } = {}
): Promise<{
    uploaded: boolean;
    skipped?: boolean;
    provider?: string;
    remoteKey?: string;
    pruned?: string[];
    error?: string;
}> {
    const cfg = resolveEffectiveBackupConfig(options.configOverride);
    if (!options.configOverride && !cfg.offsiteEnabled) {
        return { uploaded: false, skipped: true };
    }
    const provider = cfg.offsiteProvider === 'webdav' ? 'webdav' : 's3';
    const retention = Math.max(1, Number(cfg.offsiteRetentionCount || 14));
    try {
        let remoteKey = '';
        let pruned: string[] = [];
        if (provider === 'webdav') {
            const uploaded = await uploadToWebdav(cfg, archive.filename, archive.buffer, options.deps);
            remoteKey = uploaded.key;
            try {
                pruned = await pruneWebdavBackups(cfg, retention, options.deps);
            } catch {
                pruned = [];
            }
        } else {
            const uploaded = await uploadToS3(cfg, archive.filename, archive.buffer, options.deps);
            remoteKey = uploaded.key;
            try {
                pruned = await pruneS3Backups(cfg, retention, options.deps);
            } catch {
                pruned = [];
            }
        }
        statusState.lastUploadAt = new Date().toISOString();
        statusState.lastProvider = provider;
        statusState.lastRemoteKey = remoteKey;
        statusState.lastPrunedCount = pruned.length;
        statusState.lastError = '';
        return {
            uploaded: true,
            provider,
            remoteKey,
            pruned,
        };
    } catch (err: any) {
        const message = String(err?.message || err || 'Offsite backup upload failed');
        statusState.lastProvider = provider;
        statusState.lastError = message;
        return {
            uploaded: false,
            provider,
            error: message,
        };
    }
}

export async function testOffsiteBackupConnection(
    overrideCfg?: OffsiteBackupConfig,
    deps: OffsiteRequestDeps = {}
): Promise<{ ok: true; provider: string; target: string }> {
    const cfg = resolveEffectiveBackupConfig(overrideCfg);
    const provider = cfg.offsiteProvider === 'webdav' ? 'webdav' : 's3';
    if (provider === 'webdav') {
        const res = await testWebdavConnection(cfg, deps);
        return { ok: true, provider, target: res.url };
    }
    const res = await testS3Connection(cfg, deps);
    return { ok: true, provider, target: `${res.bucket}/${res.prefix}` };
}
