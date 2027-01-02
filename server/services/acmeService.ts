import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import net from 'node:net';
import axios from 'axios';
import config from '../config.js';
import certificateStore, {
    type CertificateRecord,
    resolveCertificateStatus,
} from '../store/certificateStore.js';
import serverStore from '../store/serverStore.js';
import { ensureAuthenticated } from '../lib/panelClient.js';
import { getTlsCertPathsCompat, postUpdateInboundCompat } from '../lib/panelApiCompat.js';
import { isSuiPanelServer } from '../lib/panelType.js';
import { normalizeIpAddress, stripIpv6Brackets } from '../lib/ipGeoResolver.js';
import {
    assertSafeExternalUrlSyntax,
    requestExternalWithPinnedIp,
    resolveExternalHttpTarget,
} from '../lib/ssrfProtection.js';
import { saveObjectAtomic } from '../store/fileUtils.js';
import { mirrorStoreSnapshot } from '../store/dbMirror.js';
import { parseJsonObjectLike } from '../lib/normalize.js';
import { appendSecurityAudit } from '../lib/securityAudit.js';
import notificationService, { SEVERITY } from '../lib/notifications.js';

interface CloudflareZone {
    id: string;
    name: string;
}

export const ACME_DIRECTORY_URLS: Record<string, string> = {
    letsencrypt: 'https://acme-v02.api.letsencrypt.org/directory',
    'letsencrypt-staging': 'https://acme-staging-v02.api.letsencrypt.org/directory',
    zerossl: 'https://acme.zerossl.com/v2/DV90',
};

const HTTP_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const httpChallengeStore = new Map<string, { value: string; expiresAt: number }>();

function pruneExpiredHttpChallenges(nowMs: number = Date.now()): void {
    for (const [token, entry] of httpChallengeStore.entries()) {
        if (!entry || entry.expiresAt <= nowMs) {
            httpChallengeStore.delete(token);
        }
    }
}

export function setAcmeHttpChallengeResponse(token: string, value: string, ttlMs: number = HTTP_CHALLENGE_TTL_MS): void {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) return;
    pruneExpiredHttpChallenges();
    httpChallengeStore.set(cleanToken, {
        value: String(value || ''),
        expiresAt: Date.now() + Math.max(1000, ttlMs),
    });
}

export function clearAcmeHttpChallengeResponse(token: string): void {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) return;
    httpChallengeStore.delete(cleanToken);
}

export function getAcmeHttpChallengeResponse(token: string): string | null {
    const cleanToken = String(token || '').trim();
    if (!cleanToken || !/^[A-Za-z0-9_-]{8,256}$/.test(cleanToken)) {
        return null;
    }
    const entry = httpChallengeStore.get(cleanToken);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
        httpChallengeStore.delete(cleanToken);
        return null;
    }
    return entry.value;
}

// ── ASN.1 DER Helpers (RFC 5280 X.509 v3 & RFC 2986 PKCS#10) ──

function encodeDerLength(len: number): Buffer {
    if (len < 0x80) {
        return Buffer.from([len]);
    }
    const bytes: number[] = [];
    let current = len;
    while (current > 0) {
        bytes.unshift(current & 0xff);
        current >>>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Buffer): Buffer {
    return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function derSequence(...items: Buffer[]): Buffer {
    return derTlv(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
    return derTlv(0x31, Buffer.concat(items));
}

function derOctetString(content: Buffer): Buffer {
    return derTlv(0x04, content);
}

function derBitString(content: Buffer, unusedBits: number = 0): Buffer {
    return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits & 0x07]), content]));
}

function derUtf8String(text: string): Buffer {
    return derTlv(0x0c, Buffer.from(text, 'utf8'));
}

function derIa5String(text: string): Buffer {
    return derTlv(0x16, Buffer.from(text, 'ascii'));
}

function derBoolean(value: boolean): Buffer {
    return derTlv(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function derInteger(value: number | Buffer): Buffer {
    let raw: Buffer;
    if (typeof value === 'number') {
        if (value === 0) {
            raw = Buffer.from([0x00]);
        } else {
            const bytes: number[] = [];
            let current = Math.floor(value);
            while (current > 0) {
                bytes.unshift(current & 0xff);
                current = Math.floor(current / 256);
            }
            raw = Buffer.from(bytes);
        }
    } else {
        raw = value.length > 0 ? Buffer.from(value) : Buffer.from([0x00]);
    }
    if ((raw[0] & 0x80) !== 0) {
        raw = Buffer.concat([Buffer.from([0x00]), raw]);
    }
    return derTlv(0x02, raw);
}

function derOid(oid: string): Buffer {
    const parts = oid.split('.').map((part) => Number.parseInt(part, 10));
    if (parts.length < 2 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
        throw new Error(`Invalid OID: ${oid}`);
    }
    const bytes: number[] = [parts[0] * 40 + parts[1]];
    for (let i = 2; i < parts.length; i += 1) {
        let val = parts[i];
        if (val === 0) {
            bytes.push(0);
            continue;
        }
        const stack: number[] = [];
        while (val > 0) {
            stack.unshift(val & 0x7f);
            val >>>= 7;
        }
        for (let j = 0; j < stack.length; j += 1) {
            bytes.push(j < stack.length - 1 ? stack[j] | 0x80 : stack[j]);
        }
    }
    return derTlv(0x06, Buffer.from(bytes));
}

function derNull(): Buffer {
    return Buffer.from([0x05, 0x00]);
}

function derTime(date: Date): Buffer {
    const year = date.getUTCFullYear();
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const month = pad2(date.getUTCMonth() + 1);
    const day = pad2(date.getUTCDate());
    const hour = pad2(date.getUTCHours());
    const minute = pad2(date.getUTCMinutes());
    const second = pad2(date.getUTCSeconds());
    if (year >= 1950 && year <= 2049) {
        const yy = pad2(year % 100);
        return derTlv(0x17, Buffer.from(`${yy}${month}${day}${hour}${minute}${second}Z`, 'ascii'));
    }
    return derTlv(0x18, Buffer.from(`${year}${month}${day}${hour}${minute}${second}Z`, 'ascii'));
}

function readDerTlvSlice(buf: Buffer, offset: number): { tag: number; contentStart: number; contentLength: number; totalLength: number } {
    const tag = buf[offset];
    const lenByte = buf[offset + 1];
    let contentLength = 0;
    let headerLen = 2;
    if ((lenByte & 0x80) === 0) {
        contentLength = lenByte;
    } else {
        const numOctets = lenByte & 0x7f;
        headerLen = 2 + numOctets;
        for (let i = 0; i < numOctets; i += 1) {
            contentLength = (contentLength << 8) | buf[offset + 2 + i];
        }
    }
    return {
        tag,
        contentStart: offset + headerLen,
        contentLength,
        totalLength: headerLen + contentLength,
    };
}

function extractSpkiKeyBytes(spkiDer: Buffer): Buffer {
    const outer = readDerTlvSlice(spkiDer, 0);
    const algId = readDerTlvSlice(spkiDer, outer.contentStart);
    const bitStringOffset = outer.contentStart + algId.totalLength;
    const bitString = readDerTlvSlice(spkiDer, bitStringOffset);
    // Skip leading unused-bits octet (0x00) inside BIT STRING
    return spkiDer.subarray(bitString.contentStart + 1, bitString.contentStart + bitString.contentLength);
}

function ipv6To16Bytes(ip: string): Buffer | null {
    let text = String(ip || '').trim().toLowerCase();
    if (!text) return null;
    if (text.includes('.')) {
        const lastColon = text.lastIndexOf(':');
        if (lastColon < 0) return null;
        const v4Parts = text.slice(lastColon + 1).split('.').map(Number);
        if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        const high = ((v4Parts[0] << 8) | v4Parts[1]).toString(16);
        const low = ((v4Parts[2] << 8) | v4Parts[3]).toString(16);
        text = `${text.slice(0, lastColon)}:${high}:${low}`;
    }

    const parts = text.split('::');
    if (parts.length > 2) return null;
    let hextets: string[] = [];
    if (parts.length === 2) {
        const head = parts[0] ? parts[0].split(':') : [];
        const tail = parts[1] ? parts[1].split(':') : [];
        const missing = 8 - head.length - tail.length;
        if (missing < 1) return null;
        hextets = [...head, ...Array.from({ length: missing }, () => '0'), ...tail];
    } else {
        hextets = text.split(':');
    }
    if (hextets.length !== 8) return null;

    const out = Buffer.alloc(16);
    for (let i = 0; i < 8; i += 1) {
        if (!/^[0-9a-f]{1,4}$/i.test(hextets[i])) return null;
        const val = Number.parseInt(hextets[i], 16);
        out.writeUInt16BE(val, i * 2);
    }
    return out;
}

export function normalizeSanList(domain: string, sans: unknown = []): string[] {
    const rawList = [
        domain,
        ...(Array.isArray(sans) ? sans : String(sans || '').split(/[,\s]+/)),
    ];
    const seen = new Set<string>();
    const result: string[] = [];

    for (const rawItem of rawList) {
        const stripped = stripIpv6Brackets(String(rawItem || '').trim());
        if (!stripped) continue;
        const ip = normalizeIpAddress(stripped);
        const normalized = ip || stripped.toLowerCase();
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        result.push(normalized);
    }
    return result;
}

function buildSanExtensionValueDer(identifiers: string[]): Buffer {
    const names: Buffer[] = [];
    for (const raw of identifiers) {
        const value = stripIpv6Brackets(raw);
        if (!value) continue;
        const family = net.isIP(value);
        if (family === 4) {
            const octets = value.split('.').map(Number);
            names.push(derTlv(0x87, Buffer.from(octets)));
        } else if (family === 6) {
            const bytes = ipv6To16Bytes(value);
            if (bytes) {
                names.push(derTlv(0x87, bytes));
            }
        } else {
            names.push(derTlv(0x82, Buffer.from(value, 'ascii')));
        }
    }
    return derSequence(...names);
}

function buildX509Extension(oid: string, critical: boolean, extValueDer: Buffer): Buffer {
    const parts: Buffer[] = [derOid(oid)];
    if (critical) {
        parts.push(derBoolean(true));
    }
    parts.push(derOctetString(extValueDer));
    return derSequence(...parts);
}

function buildX509Name(commonName: string, organization?: string): Buffer {
    const rdns: Buffer[] = [];
    if (organization) {
        rdns.push(derSet(derSequence(derOid('2.5.4.10'), derUtf8String(organization))));
    }
    rdns.push(derSet(derSequence(derOid('2.5.4.3'), derUtf8String(commonName.slice(0, 64)))));
    return derSequence(...rdns);
}

function wrapPem(label: string, der: Buffer): string {
    const b64 = der.toString('base64');
    const lines = b64.match(/.{1,64}/g) || [b64];
    return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

export function buildPkcs10CsrDer(
    identifiers: string[],
    privateKeyPem: string,
    publicKeySpkiDer: Buffer,
    keyType: 'rsa2048' | 'ecdsa-p256' | string = 'rsa2048'
): Buffer {
    const primaryCn = stripIpv6Brackets(identifiers[0] || 'localhost');
    const subject = buildX509Name(primaryCn);
    const sanExt = buildX509Extension('2.5.29.17', false, buildSanExtensionValueDer(identifiers));
    const extReqAttr = derSequence(
        derOid('1.2.840.113549.1.9.14'),
        derSet(derSequence(sanExt))
    );
    const attributes = derTlv(0xa0, extReqAttr);

    const csrInfo = derSequence(
        derInteger(0),
        subject,
        publicKeySpkiDer,
        attributes
    );

    const privKeyObj = crypto.createPrivateKey(privateKeyPem);
    const isEc = keyType === 'ecdsa-p256' || privKeyObj.asymmetricKeyType === 'ec';
    // RFC 5758: ecdsa-with-SHA256 (1.2.840.10045.4.3.2) MUST omit NULL parameters.
    const sigAlgId = isEc
        ? derSequence(derOid('1.2.840.10045.4.3.2'))
        : derSequence(derOid('1.2.840.113549.1.1.11'), derNull());
    const signature = crypto.sign('sha256', csrInfo, privKeyObj);
    return derSequence(csrInfo, sigAlgId, derBitString(signature));
}

/**
 * Generates an RSA-2048 or ECDSA P-256 private key and a genuine RFC 5280 X.509 v3 self-signed certificate
 * (parseable & verifiable by OpenSSL, Xray-core, and Node crypto.X509Certificate).
 */
export function generateSelfSignedCert(
    domain: string,
    validityDays = 90,
    options: { sans?: string[]; keyType?: 'rsa2048' | 'ecdsa-p256' | string } = {}
): { cert: string; key: string; expiresAt: string } {
    const cleanDomain = stripIpv6Brackets(String(domain || '').trim()) || 'localhost';
    const safeDays = Math.max(1, Math.min(3650, Math.floor(Number(validityDays) || 90)));
    const isEc = options.keyType === 'ecdsa-p256';
    const { privateKey, publicKey } = isEc
        ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
        : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

    const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

    const now = new Date();
    // Backdate notBefore by 5 minutes to accommodate small clock skew across nodes
    const notBefore = new Date(now.getTime() - 5 * 60 * 1000);
    const notAfter = new Date(now.getTime() + safeDays * 24 * 60 * 60 * 1000);

    const serialBytes = crypto.randomBytes(16);
    serialBytes[0] &= 0x7f;
    if (serialBytes[0] === 0) serialBytes[0] = 0x01;

    const sigAlgId = isEc
        ? derSequence(derOid('1.2.840.10045.4.3.2'))
        : derSequence(derOid('1.2.840.113549.1.1.11'), derNull());
    const issuerAndSubject = buildX509Name(cleanDomain, 'NMS Managed TLS Authority');

    const skiDigest = crypto.createHash('sha1').update(extractSpkiKeyBytes(spkiDer)).digest();
    const sanList = normalizeSanList(cleanDomain, options.sans);

    const extensionsList: Buffer[] = [
        buildX509Extension('2.5.29.19', true, derSequence()),
        // digitalSignature (bit 0) + keyEncipherment (bit 2) = 0xa0 with 5 unused trailing bits
        buildX509Extension('2.5.29.15', true, derBitString(Buffer.from([0xa0]), 5)),
        buildX509Extension(
            '2.5.29.37',
            false,
            derSequence(derOid('1.3.6.1.5.5.7.3.1'), derOid('1.3.6.1.5.5.7.3.2'))
        ),
        buildX509Extension('2.5.29.14', false, derOctetString(skiDigest)),
    ];
    if (sanList.length > 0) {
        extensionsList.push(buildX509Extension('2.5.29.17', false, buildSanExtensionValueDer(sanList)));
    }

    const tbsCertificate = derSequence(
        derTlv(0xa0, derInteger(2)), // v3
        derInteger(serialBytes),
        sigAlgId,
        issuerAndSubject,
        derSequence(derTime(notBefore), derTime(notAfter)),
        issuerAndSubject,
        spkiDer,
        derTlv(0xa3, derSequence(...extensionsList))
    );

    const signature = crypto.sign('sha256', tbsCertificate, privateKey);
    const fullCertDer = derSequence(tbsCertificate, sigAlgId, derBitString(signature));

    return {
        cert: wrapPem('CERTIFICATE', fullCertDer),
        key: keyPem,
        expiresAt: notAfter.toISOString(),
    };
}

// ── DNS-01 Challenge Provider Abstraction ──

export interface DnsChallengeHandle {
    provider: 'cloudflare' | 'aliyun' | 'tencent';
    zoneOrDomain: string;
    recordId: string;
}

export interface DnsChallengeProvider {
    createTxtRecordForDomain(domain: string, recordName: string, txtValue: string): Promise<DnsChallengeHandle>;
    deleteTxtRecordByHandle(handle: DnsChallengeHandle): Promise<boolean>;
}

// ── Cloudflare DNS-01 Client ──

export class CloudflareDnsClient implements DnsChallengeProvider {
    private token: string;
    private baseUrl = 'https://api.cloudflare.com/client/v4';

    constructor(token: string) {
        this.token = String(token || '').trim();
    }

    private getHeaders() {
        return {
            Authorization: `Bearer ${this.token}`,
            'Content-Type': 'application/json',
        };
    }

    async findZoneForDomain(domain: string): Promise<string | null> {
        if (!this.token) return null;
        const cleanDomain = stripIpv6Brackets(domain).replace(/^\*\./, '').toLowerCase();
        const parts = cleanDomain.split('.');
        let authErrorMsg = '';
        for (let i = 0; i < parts.length - 1; i += 1) {
            const candidate = parts.slice(i).join('.');
            try {
                const res = await axios.get(`${this.baseUrl}/zones?name=${encodeURIComponent(candidate)}`, {
                    headers: this.getHeaders(),
                    timeout: 10000,
                    maxRedirects: 0,
                });
                if (res.data?.success === false) {
                    const cfErr = res.data?.errors?.[0];
                    if (cfErr?.message) {
                        authErrorMsg = cfErr.message;
                    }
                    continue;
                }
                const zones: CloudflareZone[] = res.data?.result || [];
                if (zones.length > 0) {
                    return zones[0].id;
                }
            } catch (err: any) {
                const status = Number(err?.response?.status || 0);
                if (status === 401 || status === 403) {
                    const detail = err?.response?.data?.errors?.[0]?.message || 'Invalid Cloudflare API token permissions';
                    throw new Error(`Cloudflare API authentication failed: ${detail}`);
                }
            }
        }
        if (authErrorMsg) {
            throw new Error(`Cloudflare API error: ${authErrorMsg}`);
        }
        return null;
    }

    async createTxtRecord(zoneId: string, name: string, content: string): Promise<string> {
        const res = await axios.post(
            `${this.baseUrl}/zones/${zoneId}/dns_records`,
            {
                type: 'TXT',
                name,
                content,
                ttl: 60,
            },
            {
                headers: this.getHeaders(),
                timeout: 10000,
                maxRedirects: 0,
            }
        );
        const recordId = res.data?.result?.id;
        if (res.data?.success === false || !recordId) {
            const detail = res.data?.errors?.[0]?.message || 'Failed to create Cloudflare TXT record';
            throw new Error(detail);
        }
        return recordId;
    }

    async deleteTxtRecord(zoneId: string, recordId: string): Promise<boolean> {
        try {
            await axios.delete(`${this.baseUrl}/zones/${zoneId}/dns_records/${recordId}`, {
                headers: this.getHeaders(),
                timeout: 8000,
                maxRedirects: 0,
            });
            return true;
        } catch {
            return false;
        }
    }

    async createTxtRecordForDomain(domain: string, recordName: string, txtValue: string): Promise<DnsChallengeHandle> {
        const cleanDomain = stripIpv6Brackets(domain).replace(/^\*\./, '').toLowerCase();
        const zoneId = await this.findZoneForDomain(cleanDomain);
        if (!zoneId) {
            throw new Error(`Cloudflare zone not found for domain ${cleanDomain}. Check API Token permissions.`);
        }
        const recordId = await this.createTxtRecord(zoneId, recordName, txtValue);
        return {
            provider: 'cloudflare',
            zoneOrDomain: zoneId,
            recordId,
        };
    }

    async deleteTxtRecordByHandle(handle: DnsChallengeHandle): Promise<boolean> {
        return this.deleteTxtRecord(handle.zoneOrDomain, handle.recordId);
    }
}

// ── Aliyun DNS (Alidns) DNS-01 Client ──

function aliyunPercentEncode(value: string): string {
    return encodeURIComponent(value)
        .replace(/\+/g, '%20')
        .replace(/\*/g, '%2A')
        .replace(/%7E/g, '~')
        .replace(/!/g, '%21')
        .replace(/'/g, '%27')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29');
}

export function signAliyunDnsQuery(
    params: Record<string, string>,
    accessKeySecret: string,
    method: 'GET' | 'POST' = 'GET'
): { queryString: string; signature: string; stringToSign: string } {
    const sortedKeys = Object.keys(params)
        .filter((k) => k !== 'Signature' && params[k] !== undefined && params[k] !== null)
        .sort();
    const canonicalizedQuery = sortedKeys
        .map((k) => `${aliyunPercentEncode(k)}=${aliyunPercentEncode(String(params[k]))}`)
        .join('&');
    const stringToSign = `${method.toUpperCase()}&%2F&${aliyunPercentEncode(canonicalizedQuery)}`;
    const signature = crypto
        .createHmac('sha1', `${String(accessKeySecret || '')}&`)
        .update(stringToSign, 'utf8')
        .digest('base64');
    return {
        queryString: `${canonicalizedQuery}&Signature=${aliyunPercentEncode(signature)}`,
        signature,
        stringToSign,
    };
}

function splitDomainAndRr(fqdnRecordName: string, rootDomain: string): { domainName: string; rr: string } {
    const cleanRoot = rootDomain.replace(/^\.+|\.+$/g, '').toLowerCase();
    const cleanRecord = fqdnRecordName.replace(/^\.+|\.+$/g, '').toLowerCase();
    if (cleanRecord === cleanRoot) {
        return { domainName: cleanRoot, rr: '@' };
    }
    const suffix = `.${cleanRoot}`;
    if (cleanRecord.endsWith(suffix)) {
        return {
            domainName: cleanRoot,
            rr: cleanRecord.slice(0, -suffix.length) || '@',
        };
    }
    const parts = cleanRecord.split('.');
    if (parts.length <= 2) {
        return { domainName: cleanRecord, rr: '@' };
    }
    return {
        domainName: parts.slice(-2).join('.'),
        rr: parts.slice(0, -2).join('.'),
    };
}

export class AliyunDnsClient implements DnsChallengeProvider {
    private accessKeyId: string;
    private accessKeySecret: string;
    private endpoint = 'https://alidns.aliyuncs.com/';

    constructor(accessKeyId: string, accessKeySecret: string) {
        this.accessKeyId = String(accessKeyId || '').trim();
        this.accessKeySecret = String(accessKeySecret || '').trim();
    }

    private async callAction(action: string, extraParams: Record<string, string>): Promise<any> {
        if (!this.accessKeyId || !this.accessKeySecret) {
            throw new Error('Aliyun DNS AccessKeyId and AccessKeySecret are required');
        }
        const commonParams: Record<string, string> = {
            Format: 'JSON',
            Version: '2015-01-09',
            AccessKeyId: this.accessKeyId,
            SignatureMethod: 'HMAC-SHA1',
            Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
            SignatureVersion: '1.0',
            SignatureNonce: crypto.randomUUID(),
            Action: action,
            ...extraParams,
        };
        const { queryString } = signAliyunDnsQuery(commonParams, this.accessKeySecret, 'GET');
        const res = await axios.get(`${this.endpoint}?${queryString}`, {
            timeout: 12000,
            maxRedirects: 0,
            validateStatus: () => true,
        });
        if (res.status >= 400 || res.data?.Code) {
            throw new Error(`Aliyun DNS ${action} failed: ${res.data?.Message || res.data?.Code || `HTTP ${res.status}`}`);
        }
        return res.data;
    }

    private async resolveRootDomain(domain: string): Promise<string> {
        const cleanDomain = stripIpv6Brackets(domain).replace(/^\*\./, '').toLowerCase();
        const parts = cleanDomain.split('.');
        try {
            const listRes = await this.callAction('DescribeDomains', { PageSize: '100' });
            const domains: string[] = (listRes?.Domains?.Domain || [])
                .map((d: any) => String(d?.DomainName || '').toLowerCase())
                .filter(Boolean);
            for (let i = 0; i < parts.length - 1; i += 1) {
                const candidate = parts.slice(i).join('.');
                if (domains.includes(candidate)) return candidate;
            }
        } catch {
            // Fall back to rightmost two labels if DescribeDomains lacks list permission
        }
        return parts.length >= 2 ? parts.slice(-2).join('.') : cleanDomain;
    }

    async createTxtRecordForDomain(domain: string, recordName: string, txtValue: string): Promise<DnsChallengeHandle> {
        const rootDomain = await this.resolveRootDomain(domain);
        const { domainName, rr } = splitDomainAndRr(recordName, rootDomain);
        const res = await this.callAction('AddDomainRecord', {
            DomainName: domainName,
            RR: rr,
            Type: 'TXT',
            Value: txtValue,
            TTL: '600',
        });
        const recordId = String(res?.RecordId || '').trim();
        if (!recordId) {
            throw new Error('Aliyun DNS did not return RecordId for TXT record');
        }
        return {
            provider: 'aliyun',
            zoneOrDomain: domainName,
            recordId,
        };
    }

    async deleteTxtRecordByHandle(handle: DnsChallengeHandle): Promise<boolean> {
        try {
            await this.callAction('DeleteDomainRecord', { RecordId: handle.recordId });
            return true;
        } catch {
            return false;
        }
    }
}

// ── Tencent Cloud DNSPod (TC3-HMAC-SHA256) DNS-01 Client ──

export function buildTencentTc3Headers(params: {
    secretId: string;
    secretKey: string;
    service?: string;
    host?: string;
    action: string;
    version?: string;
    payload: string;
    timestampSeconds?: number;
}): { headers: Record<string, string>; authorization: string; canonicalRequest: string; stringToSign: string } {
    const secretId = String(params.secretId || '').trim();
    const secretKey = String(params.secretKey || '').trim();
    if (!secretId || !secretKey) {
        throw new Error('Tencent Cloud SecretId and SecretKey are required');
    }
    const service = params.service || 'dnspod';
    const host = params.host || 'dnspod.tencentcloudapi.com';
    const version = params.version || '2021-03-23';
    const timestamp = Math.floor(params.timestampSeconds ?? Date.now() / 1000);
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
    const contentType = 'application/json; charset=utf-8';
    const hashedPayload = crypto.createHash('sha256').update(params.payload, 'utf8').digest('hex');

    const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-tc-action:${params.action.toLowerCase()}\n`;
    const signedHeaders = 'content-type;host;x-tc-action';
    const canonicalRequest = [
        'POST',
        '/',
        '',
        canonicalHeaders,
        signedHeaders,
        hashedPayload,
    ].join('\n');

    const credentialScope = `${date}/${service}/tc3_request`;
    const hashedCanonicalRequest = crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex');
    const stringToSign = [
        'TC3-HMAC-SHA256',
        String(timestamp),
        credentialScope,
        hashedCanonicalRequest,
    ].join('\n');

    const kDate = crypto.createHmac('sha256', `TC3${secretKey}`).update(date, 'utf8').digest();
    const kService = crypto.createHmac('sha256', kDate).update(service, 'utf8').digest();
    const kSigning = crypto.createHmac('sha256', kService).update('tc3_request', 'utf8').digest();
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    const authorization = `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    return {
        authorization,
        canonicalRequest,
        stringToSign,
        headers: {
            'Content-Type': contentType,
            Host: host,
            'X-TC-Action': params.action,
            'X-TC-Version': version,
            'X-TC-Timestamp': String(timestamp),
            Authorization: authorization,
        },
    };
}

export class TencentDnsClient implements DnsChallengeProvider {
    private secretId: string;
    private secretKey: string;
    private host = 'dnspod.tencentcloudapi.com';

    constructor(secretId: string, secretKey: string) {
        this.secretId = String(secretId || '').trim();
        this.secretKey = String(secretKey || '').trim();
    }

    private async callAction(action: string, payloadObj: Record<string, any>): Promise<any> {
        const payload = JSON.stringify(payloadObj);
        const { headers } = buildTencentTc3Headers({
            secretId: this.secretId,
            secretKey: this.secretKey,
            service: 'dnspod',
            host: this.host,
            action,
            version: '2021-03-23',
            payload,
        });
        const res = await axios.post(`https://${this.host}/`, payload, {
            headers,
            timeout: 12000,
            maxRedirects: 0,
            validateStatus: () => true,
        });
        const response = res.data?.Response || {};
        if (res.status >= 400 || response.Error) {
            const detail = response.Error?.Message || response.Error?.Code || `HTTP ${res.status}`;
            throw new Error(`Tencent DNSPod ${action} failed: ${detail}`);
        }
        return response;
    }

    private async resolveRootDomain(domain: string): Promise<string> {
        const cleanDomain = stripIpv6Brackets(domain).replace(/^\*\./, '').toLowerCase();
        const parts = cleanDomain.split('.');
        try {
            const listRes = await this.callAction('DescribeDomainList', { Limit: 100 });
            const domains: string[] = (listRes?.DomainList || [])
                .map((d: any) => String(d?.Name || '').toLowerCase())
                .filter(Boolean);
            for (let i = 0; i < parts.length - 1; i += 1) {
                const candidate = parts.slice(i).join('.');
                if (domains.includes(candidate)) return candidate;
            }
        } catch {
            // Fall back to rightmost two labels
        }
        return parts.length >= 2 ? parts.slice(-2).join('.') : cleanDomain;
    }

    async createTxtRecordForDomain(domain: string, recordName: string, txtValue: string): Promise<DnsChallengeHandle> {
        const rootDomain = await this.resolveRootDomain(domain);
        const { domainName, rr } = splitDomainAndRr(recordName, rootDomain);
        const res = await this.callAction('CreateRecord', {
            Domain: domainName,
            SubDomain: rr,
            RecordType: 'TXT',
            RecordLine: '默认',
            Value: txtValue,
            TTL: 600,
        });
        const recordId = String(res?.RecordId ?? '').trim();
        if (!recordId) {
            throw new Error('Tencent DNSPod did not return RecordId for TXT record');
        }
        return {
            provider: 'tencent',
            zoneOrDomain: domainName,
            recordId,
        };
    }

    async deleteTxtRecordByHandle(handle: DnsChallengeHandle): Promise<boolean> {
        try {
            await this.callAction('DeleteRecord', {
                Domain: handle.zoneOrDomain,
                RecordId: Number(handle.recordId) || handle.recordId,
            });
            return true;
        } catch {
            return false;
        }
    }
}

/**
 * Builds an RFC 8555 §7.3.4 External Account Binding (EAB) JWS object (required by ZeroSSL & enterprise CAs).
 */
export function buildExternalAccountBindingJws(
    accountJwk: Record<string, string>,
    newAccountUrl: string,
    eabKid: string,
    eabHmacKeyBase64Url: string
): { protected: string; payload: string; signature: string } {
    const kid = String(eabKid || '').trim();
    const hmacKeyRaw = String(eabHmacKeyBase64Url || '').trim();
    if (!kid || !hmacKeyRaw) {
        throw new Error('EAB kid and HMAC key are required for externalAccountBinding');
    }
    const protectedHeader = {
        alg: 'HS256',
        kid,
        url: newAccountUrl,
    };
    const protectedB64 = encodeBase64Url(JSON.stringify(protectedHeader));
    const payloadB64 = encodeBase64Url(JSON.stringify(accountJwk));
    const keyBuf = Buffer.from(hmacKeyRaw, 'base64url');
    const signature = crypto
        .createHmac('sha256', keyBuf)
        .update(`${protectedB64}.${payloadB64}`, 'ascii')
        .digest();
    return {
        protected: protectedB64,
        payload: payloadB64,
        signature: encodeBase64Url(signature),
    };
}

// ── RFC 8555 ACME v2 Client ──

interface StoredAcmeAccount {
    privateKeyPem: string;
    kid?: string;
}

const memoryAcmeAccounts = new Map<string, StoredAcmeAccount>();

function isProductionEnv(): boolean {
    return config.nodeEnv === 'production' || process.env.NODE_ENV === 'production';
}

function isLoopbackDirectoryUrl(directoryUrl: string): boolean {
    try {
        const parsed = new URL(directoryUrl);
        const host = stripIpv6Brackets(parsed.hostname).toLowerCase();
        return host === 'localhost' || host === '127.0.0.1' || host === '::1';
    } catch {
        return false;
    }
}

function assertValidAcmeTargetSyntax(rawUrl: unknown, allowLoopback: boolean): string {
    const text = String(rawUrl || '').trim();
    if (!text) {
        throw new Error('ACME endpoint URL is required');
    }
    if (allowLoopback && !isProductionEnv() && isLoopbackDirectoryUrl(text)) {
        const parsed = new URL(text);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            throw new Error('ACME endpoint URL must use http or https protocol');
        }
        return text;
    }
    assertSafeExternalUrlSyntax(text, 'ACME endpoint URL');
    return text;
}

function serializeAcmeAccountRecord(account: StoredAcmeAccount): StoredAcmeAccount {
    return {
        privateKeyPem: serverStore._encryptPassword(account.privateKeyPem),
        ...(account.kid ? { kid: account.kid } : {}),
    };
}

function deserializeAcmeAccountRecord(raw: any): StoredAcmeAccount | null {
    if (!raw || typeof raw !== 'object' || !raw.privateKeyPem) return null;
    const decrypted = serverStore._decryptPasswordDetailed(raw.privateKeyPem);
    if (!decrypted.value || decrypted.status === 'unreadable') {
        return null;
    }
    return {
        privateKeyPem: decrypted.value,
        ...(raw.kid ? { kid: String(raw.kid) } : {}),
    };
}

function writeAcmeAccountsFile(accountsFile: string, accounts: Record<string, StoredAcmeAccount>): void {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const serialized: Record<string, StoredAcmeAccount> = {};
    for (const [key, value] of Object.entries(accounts || {})) {
        const decrypted = deserializeAcmeAccountRecord(value);
        if (decrypted) {
            serialized[key] = serializeAcmeAccountRecord(decrypted);
        }
    }
    saveObjectAtomic(accountsFile, serialized);
    mirrorStoreSnapshot('acme_accounts', { accounts: serialized });
    if (fs.existsSync(accountsFile)) {
        try {
            fs.chmodSync(accountsFile, 0o600);
        } catch {
            // Best-effort permission hardening on platforms that support POSIX modes.
        }
    }
}

function getOrCreateAcmeAccount(directoryUrl: string, email: string): StoredAcmeAccount {
    const accountKey = `${directoryUrl}|${String(email || '').trim().toLowerCase()}`;
    const inMemory = memoryAcmeAccounts.get(accountKey);
    if (inMemory) return inMemory;

    const persistOnDisk = !isLoopbackDirectoryUrl(directoryUrl);
    const accountsFile = path.join(config.dataDir, 'acme-accounts.json');
    if (persistOnDisk) {
        try {
            if (fs.existsSync(accountsFile)) {
                const raw = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
                const restored = raw && typeof raw === 'object' ? deserializeAcmeAccountRecord(raw[accountKey]) : null;
                if (restored) {
                    memoryAcmeAccounts.set(accountKey, restored);
                    return restored;
                }
            }
        } catch {
            // Fall through to generate a fresh ECDSA account key
        }
    }

    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const entry: StoredAcmeAccount = {
        privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    };
    memoryAcmeAccounts.set(accountKey, entry);

    if (persistOnDisk) {
        try {
            let existing: Record<string, StoredAcmeAccount> = {};
            if (fs.existsSync(accountsFile)) {
                existing = JSON.parse(fs.readFileSync(accountsFile, 'utf8')) || {};
            }
            existing[accountKey] = serializeAcmeAccountRecord(entry);
            writeAcmeAccountsFile(accountsFile, existing);
        } catch {
            // Non-fatal: keep account key in memory for current session
        }
    }

    return entry;
}

function saveAcmeAccountKid(directoryUrl: string, email: string, kid: string): void {
    const accountKey = `${directoryUrl}|${String(email || '').trim().toLowerCase()}`;
    const current = memoryAcmeAccounts.get(accountKey);
    if (!current) return;
    current.kid = kid;
    memoryAcmeAccounts.set(accountKey, current);
    if (isLoopbackDirectoryUrl(directoryUrl)) return;

    const accountsFile = path.join(config.dataDir, 'acme-accounts.json');
    try {
        let existing: Record<string, StoredAcmeAccount> = {};
        if (fs.existsSync(accountsFile)) {
            existing = JSON.parse(fs.readFileSync(accountsFile, 'utf8')) || {};
        }
        existing[accountKey] = serializeAcmeAccountRecord(current);
        writeAcmeAccountsFile(accountsFile, existing);
    } catch {
        // Non-fatal
    }
}

export const acmeAccountsStore = {
    exportState(): { accounts: Record<string, StoredAcmeAccount> } {
        const accountsFile = path.join(config.dataDir, 'acme-accounts.json');
        let diskAccounts: Record<string, StoredAcmeAccount> = {};
        try {
            if (fs.existsSync(accountsFile)) {
                const parsed = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    diskAccounts = parsed;
                }
            }
        } catch {
            diskAccounts = {};
        }
        const merged: Record<string, StoredAcmeAccount> = { ...diskAccounts };
        for (const [key, entry] of memoryAcmeAccounts.entries()) {
            const directoryUrl = key.split('|')[0] || '';
            if (isLoopbackDirectoryUrl(directoryUrl)) continue;
            merged[key] = serializeAcmeAccountRecord(entry);
        }
        return { accounts: merged };
    },
    importState(snapshot: any = {}): void {
        const accounts = snapshot?.accounts && typeof snapshot.accounts === 'object' && !Array.isArray(snapshot.accounts)
            ? snapshot.accounts
            : (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot : {});
        memoryAcmeAccounts.clear();
        for (const [key, raw] of Object.entries(accounts)) {
            const restored = deserializeAcmeAccountRecord(raw);
            if (restored) {
                memoryAcmeAccounts.set(key, restored);
            }
        }
        const accountsFile = path.join(config.dataDir, 'acme-accounts.json');
        writeAcmeAccountsFile(accountsFile, accounts as Record<string, StoredAcmeAccount>);
    },
    _save(): void {
        const state = this.exportState();
        const accountsFile = path.join(config.dataDir, 'acme-accounts.json');
        writeAcmeAccountsFile(accountsFile, state.accounts);
    },
};

function encodeBase64Url(input: Buffer | string): string {
    return Buffer.from(input).toString('base64url');
}

function sleep(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveAcmeDirectoryUrl(
    provider: string,
    explicitDirectoryUrl?: string,
    options: { allowLoopbackDirectory?: boolean } = {}
): string {
    const allowLoopback = options.allowLoopbackDirectory === true && !isProductionEnv();
    const explicit = String(explicitDirectoryUrl || '').trim();
    if (explicit) {
        return assertValidAcmeTargetSyntax(explicit, allowLoopback);
    }

    const key = String(provider || '').trim().toLowerCase();
    if (ACME_DIRECTORY_URLS[key]) return ACME_DIRECTORY_URLS[key];

    const envUrl = String(process.env.ACME_DIRECTORY_URL || '').trim();
    if (envUrl) {
        return assertValidAcmeTargetSyntax(envUrl, allowLoopback);
    }

    return ACME_DIRECTORY_URLS.letsencrypt;
}

interface AcmeDirectory {
    newNonce: string;
    newAccount: string;
    newOrder: string;
}

class AcmeV2Client {
    private directoryUrl: string;
    private email: string;
    private allowLoopbackDirectory: boolean;
    private eabKid: string;
    private eabHmacKey: string;
    private account: StoredAcmeAccount;
    private jwk: Record<string, string>;
    private thumbprint: string;
    private directory: AcmeDirectory | null = null;
    private nonce: string = '';

    constructor(
        directoryUrl: string,
        email: string = '',
        options: { allowLoopbackDirectory?: boolean; eabKid?: string; eabHmacKey?: string } = {}
    ) {
        this.allowLoopbackDirectory = options.allowLoopbackDirectory === true && !isProductionEnv();
        this.directoryUrl = assertValidAcmeTargetSyntax(directoryUrl, this.allowLoopbackDirectory);
        this.email = String(email || '').trim();
        this.eabKid = String(options.eabKid || '').trim();
        this.eabHmacKey = String(options.eabHmacKey || '').trim();
        this.account = getOrCreateAcmeAccount(this.directoryUrl, this.email);

        const keyObj = crypto.createPrivateKey(this.account.privateKeyPem);
        const exported = keyObj.export({ format: 'jwk' }) as Record<string, string>;
        this.jwk = {
            crv: exported.crv || 'P-256',
            kty: exported.kty || 'EC',
            x: exported.x,
            y: exported.y,
        };
        const canonicalThumbprintJson = JSON.stringify({
            crv: this.jwk.crv,
            kty: this.jwk.kty,
            x: this.jwk.x,
            y: this.jwk.y,
        });
        this.thumbprint = encodeBase64Url(
            crypto.createHash('sha256').update(canonicalThumbprintJson, 'utf8').digest()
        );
    }

    getKeyAuthorization(token: string): string {
        return `${token}.${this.thumbprint}`;
    }

    getDnsTxtDigest(token: string): string {
        const keyAuth = this.getKeyAuthorization(token);
        return encodeBase64Url(crypto.createHash('sha256').update(keyAuth, 'utf8').digest());
    }

    private assertTargetUrl(rawUrl: unknown): string {
        return assertValidAcmeTargetSyntax(rawUrl, this.allowLoopbackDirectory);
    }

    private async requestAcme(
        method: 'GET' | 'HEAD' | 'POST',
        rawUrl: unknown,
        options: { headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}
    ): Promise<{ status: number; headers: Record<string, any>; data: any }> {
        const safeUrl = this.assertTargetUrl(rawUrl);
        if (this.allowLoopbackDirectory && !isProductionEnv() && isLoopbackDirectoryUrl(safeUrl)) {
            const res = await axios.request({
                method,
                url: safeUrl,
                headers: options.headers,
                data: options.body,
                timeout: options.timeoutMs || 20000,
                maxRedirects: 0,
                validateStatus: () => true,
            });
            if (res.status >= 300 && res.status < 400) {
                throw new Error('ACME redirects are blocked');
            }
            return {
                status: res.status,
                headers: res.headers || {},
                data: res.data,
            };
        }

        const resolvedTarget = await resolveExternalHttpTarget(safeUrl, { label: 'ACME endpoint URL' });
        const response = await requestExternalWithPinnedIp(resolvedTarget, {
            method,
            headers: options.headers,
            body: options.body,
            timeoutMs: options.timeoutMs || 20000,
        });
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
            throw new Error('ACME redirects are blocked');
        }
        const text = await response.text();
        let data: any = text;
        if (method !== 'HEAD' && text && (text.trim().startsWith('{') || text.trim().startsWith('['))) {
            try {
                data = JSON.parse(text);
            } catch {
                data = text;
            }
        }
        return {
            status: response.status,
            headers: response.headers || {},
            data,
        };
    }

    private async init(): Promise<AcmeDirectory> {
        if (this.directory) return this.directory;
        const dirRes = await this.requestAcme('GET', this.directoryUrl, { timeoutMs: 15000 });
        if (dirRes.status >= 400) {
            throw new Error(`Invalid ACME directory response (${dirRes.status}) from ${this.directoryUrl}`);
        }
        const data = dirRes.data || {};
        if (!data.newNonce || !data.newAccount || !data.newOrder) {
            throw new Error(`Invalid ACME directory response from ${this.directoryUrl}`);
        }
        this.directory = {
            newNonce: this.assertTargetUrl(String(data.newNonce)),
            newAccount: this.assertTargetUrl(String(data.newAccount)),
            newOrder: this.assertTargetUrl(String(data.newOrder)),
        };
        if (dirRes.headers?.['replay-nonce']) {
            this.nonce = String(dirRes.headers['replay-nonce']);
        }
        return this.directory;
    }

    private async ensureNonce(): Promise<string> {
        if (this.nonce) {
            const current = this.nonce;
            this.nonce = '';
            return current;
        }
        const dir = await this.init();
        const res = await this.requestAcme('HEAD', dir.newNonce, { timeoutMs: 10000 });
        const nextNonce = String(res.headers?.['replay-nonce'] || '');
        if (!nextNonce) {
            throw new Error('ACME server did not return Replay-Nonce');
        }
        return nextNonce;
    }

    private signJws(url: string, payload: unknown, nonce: string, useJwk: boolean): string {
        const protectedHeader: Record<string, any> = {
            alg: 'ES256',
            nonce,
            url,
        };
        if (useJwk || !this.account.kid) {
            protectedHeader.jwk = this.jwk;
        } else {
            protectedHeader.kid = this.account.kid;
        }
        const protectedB64 = encodeBase64Url(JSON.stringify(protectedHeader));
        // RFC 8555 POST-as-GET passes empty string "" which encodes cleanly to "" base64url.
        const payloadB64 = payload === '' ? '' : encodeBase64Url(JSON.stringify(payload));
        const signingInput = `${protectedB64}.${payloadB64}`;
        const signature = crypto.sign('sha256', Buffer.from(signingInput, 'ascii'), {
            key: crypto.createPrivateKey(this.account.privateKeyPem),
            dsaEncoding: 'ieee-p1363',
        });
        return JSON.stringify({
            protected: protectedB64,
            payload: payloadB64,
            signature: encodeBase64Url(signature),
        });
    }

    private async signedPost(
        url: string,
        payload: unknown,
        options: { useJwk?: boolean; accept?: string } = {}
    ): Promise<{ status: number; headers: Record<string, any>; data: any }> {
        let lastError: any = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const safeUrl = this.assertTargetUrl(url);
            const nonce = await this.ensureNonce();
            const body = this.signJws(safeUrl, payload, nonce, options.useJwk === true);
            try {
                const res = await this.requestAcme('POST', safeUrl, {
                    headers: {
                        'Content-Type': 'application/jose+json',
                        ...(options.accept ? { Accept: options.accept } : {}),
                    },
                    body,
                    timeoutMs: 20000,
                });
                if (res.headers?.['replay-nonce']) {
                    this.nonce = String(res.headers['replay-nonce']);
                }
                if (res.status === 400 && String(res.data?.type || '').includes('badNonce') && attempt === 0) {
                    continue;
                }
                if (res.status >= 400) {
                    const detail = res.data?.detail || res.data?.type || `HTTP ${res.status}`;
                    throw new Error(`ACME request failed (${res.status}): ${detail}`);
                }
                return res;
            } catch (err: any) {
                lastError = err;
                if (attempt === 0 && err?.response?.headers?.['replay-nonce']) {
                    this.nonce = String(err.response.headers['replay-nonce']);
                }
                if (!String(err?.message || '').includes('badNonce')) {
                    throw err;
                }
            }
        }
        throw lastError || new Error('ACME request failed');
    }

    async ensureAccount(): Promise<string> {
        const dir = await this.init();
        const accountPayload: Record<string, any> = {
            termsOfServiceAgreed: true,
        };
        if (this.email) {
            accountPayload.contact = [`mailto:${this.email}`];
        }
        if (this.eabKid && this.eabHmacKey) {
            accountPayload.externalAccountBinding = buildExternalAccountBindingJws(
                this.jwk,
                dir.newAccount,
                this.eabKid,
                this.eabHmacKey
            );
        }
        const res = await this.signedPost(dir.newAccount, accountPayload, { useJwk: true });
        const kid = String(res.headers?.location || this.account.kid || '').trim();
        if (!kid) {
            throw new Error('ACME server did not return account location (kid)');
        }
        saveAcmeAccountKid(this.directoryUrl, this.email, kid);
        return kid;
    }

    async issueCertificate(params: {
        domain: string;
        sans?: string[];
        challengeType: 'dns-cloudflare' | 'dns-aliyun' | 'dns-tencent' | 'http';
        keyType?: 'rsa2048' | 'ecdsa-p256' | string;
        cfApiToken?: string;
        dnsAccessKeyId?: string;
        dnsAccessKeySecret?: string;
        dnsProvider?: DnsChallengeProvider;
        dnsPropagationWaitMs?: number;
        pollIntervalMs?: number;
    }): Promise<{ cert: string; key: string; expiresAt: string }> {
        const identifiers = normalizeSanList(params.domain, params.sans);
        if (identifiers.length === 0) {
            throw new Error('At least one valid domain or IP identifier is required');
        }
        const isDnsChallenge = params.challengeType === 'dns-cloudflare'
            || params.challengeType === 'dns-aliyun'
            || params.challengeType === 'dns-tencent';
        if (params.challengeType === 'http' && identifiers.some((id) => id.startsWith('*.'))) {
            throw new Error('HTTP-01 challenge does not support wildcard certificates; use a DNS-01 challenge instead');
        }
        let dnsProvider: DnsChallengeProvider | null = params.dnsProvider || null;
        if (isDnsChallenge && !dnsProvider) {
            if (params.challengeType === 'dns-cloudflare') {
                if (!String(params.cfApiToken || '').trim()) {
                    throw new Error('Cloudflare API Token is required for dns-cloudflare challenge');
                }
                dnsProvider = new CloudflareDnsClient(params.cfApiToken || '');
            } else if (params.challengeType === 'dns-aliyun') {
                if (!String(params.dnsAccessKeyId || '').trim() || !String(params.dnsAccessKeySecret || '').trim()) {
                    throw new Error('Aliyun AccessKeyId and AccessKeySecret are required for dns-aliyun challenge');
                }
                dnsProvider = new AliyunDnsClient(params.dnsAccessKeyId || '', params.dnsAccessKeySecret || '');
            } else if (params.challengeType === 'dns-tencent') {
                if (!String(params.dnsAccessKeyId || '').trim() || !String(params.dnsAccessKeySecret || '').trim()) {
                    throw new Error('Tencent Cloud SecretId and SecretKey are required for dns-tencent challenge');
                }
                dnsProvider = new TencentDnsClient(params.dnsAccessKeyId || '', params.dnsAccessKeySecret || '');
            }
        }

        const dir = await this.init();
        await this.ensureAccount();

        const acmeIdentifiers = identifiers.map((value) => ({
            type: net.isIP(value) !== 0 ? 'ip' : 'dns',
            value,
        }));

        const orderRes = await this.signedPost(dir.newOrder, {
            identifiers: acmeIdentifiers,
        });
        const orderUrl = String(orderRes.headers?.location || '').trim();
        let order = orderRes.data || {};
        const authUrls: string[] = Array.isArray(order.authorizations) ? order.authorizations : [];
        if (authUrls.length === 0 || !order.finalize) {
            throw new Error('ACME order did not return authorization URLs or finalize endpoint');
        }

        const createdDnsHandles: DnsChallengeHandle[] = [];
        const registeredHttpTokens: string[] = [];

        const pollIntervalMs = Math.max(20, Number(params.pollIntervalMs ?? 1000));
        const defaultDnsWait = isLoopbackDirectoryUrl(this.directoryUrl)
            ? 0
            : Math.max(0, Number(process.env.ACME_DNS_PROPAGATION_MS ?? 3000));
        const dnsPropagationWaitMs = params.dnsPropagationWaitMs !== undefined
            ? Math.max(0, Number(params.dnsPropagationWaitMs))
            : defaultDnsWait;

        try {
            const pendingChallenges: Array<{ authUrl: string; challengeUrl: string }> = [];

            for (const authUrl of authUrls) {
                const authRes = await this.signedPost(authUrl, '');
                const auth = authRes.data || {};
                if (auth.status === 'valid') continue;

                const targetType = isDnsChallenge ? 'dns-01' : 'http-01';
                const challenge = (Array.isArray(auth.challenges) ? auth.challenges : [])
                    .find((c: any) => c?.type === targetType);
                if (!challenge || !challenge.url || !challenge.token) {
                    throw new Error(`ACME authorization for ${auth.identifier?.value || params.domain} lacks ${targetType} challenge`);
                }

                if (targetType === 'dns-01' && dnsProvider) {
                    const idValue = String(auth.identifier?.value || params.domain).replace(/^\*\./, '');
                    const recordName = `_acme-challenge.${idValue}`;
                    const txtValue = this.getDnsTxtDigest(challenge.token);
                    const handle = await dnsProvider.createTxtRecordForDomain(idValue, recordName, txtValue);
                    createdDnsHandles.push(handle);
                } else if (targetType === 'http-01') {
                    const keyAuth = this.getKeyAuthorization(challenge.token);
                    setAcmeHttpChallengeResponse(challenge.token, keyAuth);
                    registeredHttpTokens.push(challenge.token);
                }

                pendingChallenges.push({ authUrl, challengeUrl: challenge.url });
            }

            if (createdDnsHandles.length > 0 && dnsPropagationWaitMs > 0) {
                await sleep(dnsPropagationWaitMs);
            }

            for (const item of pendingChallenges) {
                await this.signedPost(item.challengeUrl, {});
                let authStatus = 'pending';
                let latestAuth: any = null;
                for (let attempt = 0; attempt < 30; attempt += 1) {
                    const pollRes = await this.signedPost(item.authUrl, '');
                    latestAuth = pollRes.data || {};
                    authStatus = String(latestAuth.status || '').toLowerCase();
                    if (authStatus === 'valid') break;
                    if (authStatus === 'invalid') {
                        const errDetail = latestAuth.challenges?.find((c: any) => c?.error)?.error?.detail
                            || 'ACME challenge validation failed';
                        throw new Error(errDetail);
                    }
                    await sleep(pollIntervalMs);
                }
                if (authStatus !== 'valid') {
                    throw new Error(`ACME authorization timed out (status: ${authStatus})`);
                }
            }

            const keyType = params.keyType === 'ecdsa-p256' ? 'ecdsa-p256' : 'rsa2048';
            const { privateKey, publicKey } = keyType === 'ecdsa-p256'
                ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
                : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
            const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
            const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
            const csrDer = buildPkcs10CsrDer(identifiers, keyPem, spkiDer, keyType);

            const finalizeRes = await this.signedPost(order.finalize, {
                csr: encodeBase64Url(csrDer),
            });
            order = finalizeRes.data || order;

            if (order.status !== 'valid' || !order.certificate) {
                if (!orderUrl) {
                    throw new Error(`ACME order failed to finalize (status: ${order.status || 'unknown'})`);
                }
                for (let attempt = 0; attempt < 30; attempt += 1) {
                    const pollOrderRes = await this.signedPost(orderUrl, '');
                    order = pollOrderRes.data || {};
                    if (order.status === 'valid' && order.certificate) break;
                    if (order.status === 'invalid') {
                        throw new Error(order.error?.detail || 'ACME order became invalid during finalization');
                    }
                    await sleep(pollIntervalMs);
                }
            }

            if (order.status !== 'valid' || !order.certificate) {
                throw new Error('ACME order did not complete with a certificate download URL');
            }

            const certRes = await this.signedPost(order.certificate, '', {
                accept: 'application/pem-certificate-chain',
            });
            const certPem = typeof certRes.data === 'string'
                ? certRes.data.trim()
                : String(certRes.data || '').trim();
            if (!certPem.includes('BEGIN CERTIFICATE')) {
                throw new Error('ACME server returned invalid certificate PEM payload');
            }

            const parsedLeaf = new crypto.X509Certificate(certPem);
            const expiresAt = new Date(parsedLeaf.validTo).toISOString();

            return {
                cert: certPem,
                key: keyPem,
                expiresAt,
            };
        } finally {
            await Promise.allSettled(
                createdDnsHandles.map((handle) =>
                    dnsProvider ? dnsProvider.deleteTxtRecordByHandle(handle) : Promise.resolve(false)
                )
            );
            registeredHttpTokens.forEach((token) => clearAcmeHttpChallengeResponse(token));
        }
    }
}

export interface IssueCertificateOptions {
    dnsPropagationWaitMs?: number;
    pollIntervalMs?: number;
    allowLoopbackDirectory?: boolean;
}

/**
 * Issues or renews a certificate record (local X.509 v3 self-signed or full RFC 8555 ACME v2).
 */
export async function issueOrRenewCertificate(
    certId: string,
    options: IssueCertificateOptions = {}
): Promise<CertificateRecord> {
    const record = certificateStore.getById(certId);
    if (!record) {
        throw new Error('Certificate record not found');
    }

    const domain = stripIpv6Brackets(record.domain);
    const now = new Date().toISOString();
    const providerKey = String(record.provider || 'letsencrypt').trim().toLowerCase();
    const challengeType = String(record.challengeType || 'dns-cloudflare').trim().toLowerCase();
    const customDirUrl = String(record.acmeDirectoryUrl || '').trim();

    if (providerKey === 'custom' && (!customDirUrl || challengeType === 'manual')) {
        const err: any = new Error('Custom/uploaded certificates without a custom ACME directory URL cannot be automatically issued or renewed');
        err.statusCode = 400;
        throw err;
    }
    if (challengeType === 'manual' && providerKey !== 'selfsigned') {
        const err: any = new Error(`Unsupported renewal: manual challenge with provider "${record.provider}" cannot be overwritten with a self-signed certificate`);
        err.statusCode = 400;
        throw err;
    }

    try {
        let certContent = '';
        let keyContent = '';
        let expiresAt = '';

        if (providerKey === 'selfsigned') {
            const generated = generateSelfSignedCert(domain, 90, {
                sans: record.sans,
                keyType: record.keyType,
            });
            certContent = generated.cert;
            keyContent = generated.key;
            expiresAt = generated.expiresAt;
        } else if (
            challengeType === 'dns-cloudflare'
            || challengeType === 'dns-aliyun'
            || challengeType === 'dns-tencent'
            || challengeType === 'http'
        ) {
            if (providerKey === 'zerossl' && (!String(record.eabKid || '').trim() || !String(record.eabHmacKey || '').trim())) {
                const err: any = new Error('ZeroSSL requires eabKid and eabHmacKey (External Account Binding)');
                err.statusCode = 400;
                throw err;
            }
            const allowLoopback = options.allowLoopbackDirectory === true;
            const directoryUrl = resolveAcmeDirectoryUrl(providerKey, customDirUrl, {
                allowLoopbackDirectory: allowLoopback,
            });
            const acmeClient = new AcmeV2Client(directoryUrl, record.email || '', {
                allowLoopbackDirectory: allowLoopback,
                eabKid: record.eabKid,
                eabHmacKey: record.eabHmacKey,
            });
            const issued = await acmeClient.issueCertificate({
                domain,
                sans: record.sans,
                challengeType: challengeType as 'dns-cloudflare' | 'dns-aliyun' | 'dns-tencent' | 'http',
                keyType: record.keyType,
                cfApiToken: record.cfApiToken,
                dnsAccessKeyId: record.dnsAccessKeyId,
                dnsAccessKeySecret: record.dnsAccessKeySecret,
                dnsPropagationWaitMs: options.dnsPropagationWaitMs,
                pollIntervalMs: options.pollIntervalMs,
            });
            certContent = issued.cert;
            keyContent = issued.key;
            expiresAt = issued.expiresAt;
        } else {
            const err: any = new Error(`Unsupported ACME challenge type: ${record.challengeType}`);
            err.statusCode = 400;
            throw err;
        }

        const updated = certificateStore.update(certId, {
            certificate: certContent,
            privateKey: keyContent,
            issuedAt: now,
            expiresAt,
            status: resolveCertificateStatus({ certificate: certContent, expiresAt, status: 'valid' }),
            lastError: null,
        });

        appendSecurityAudit('certificate_issued', null, {
            certId,
            domain,
            provider: record.provider,
            challengeType: record.challengeType,
            expiresAt,
        });

        return updated!;
    } catch (err: any) {
        certificateStore.update(certId, {
            status: 'error',
            lastError: err.message || 'Issuance failed',
        });
        throw err;
    }
}

// ── Certificate Dispatch to Nodes ──

function extractCertificateHosts(cert: crypto.X509Certificate, fallbackHosts: string[] = []): string[] {
    const hosts = new Set<string>(fallbackHosts.map((h) => stripIpv6Brackets(h).toLowerCase()).filter(Boolean));
    const sanRaw = String(cert.subjectAltName || '');
    for (const part of sanRaw.split(',')) {
        const trimmed = part.trim();
        if (trimmed.startsWith('DNS:')) {
            hosts.add(trimmed.slice(4).trim().toLowerCase());
        } else if (trimmed.startsWith('IP Address:')) {
            const ip = normalizeIpAddress(trimmed.slice('IP Address:'.length));
            if (ip) hosts.add(ip.toLowerCase());
        }
    }
    return Array.from(hosts);
}

function matchesCertificateHost(targetHostRaw: unknown, certPatterns: string[]): boolean {
    const targetRaw = stripIpv6Brackets(String(targetHostRaw || '').trim());
    if (!targetRaw) return false;
    const normalizedIp = normalizeIpAddress(targetRaw);
    const target = (normalizedIp || targetRaw).toLowerCase();

    return certPatterns.some((patternRaw) => {
        const pattern = stripIpv6Brackets(patternRaw).toLowerCase();
        if (!pattern) return false;
        if (pattern === target) return true;
        if (pattern.startsWith('*.') && !normalizedIp) {
            const suffix = pattern.slice(2);
            const firstDot = target.indexOf('.');
            return firstDot > 0 && target.slice(firstDot + 1) === suffix;
        }
        return false;
    });
}

function splitPemLines(pem: string): string[] {
    return String(pem || '')
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter(Boolean);
}

export interface ServerDispatchDetail {
    serverId: string;
    serverName: string;
    ok: boolean;
    mode: string;
    matchedInbounds: number;
    updatedInbounds: number;
    panelCertPaths?: any;
    message?: string;
}

/**
 * Cryptographically verifies certificate/key pair and dispatches inline TLS certificates
 * to matching 3x-ui TLS inbounds on target servers.
 */
export async function dispatchCertificateToServers(
    certId: string,
    serverIds?: string[],
    options: { inboundIds?: Array<string | number>; applyAllTlsInbounds?: boolean } = {}
): Promise<{
    success: boolean;
    dispatchedServers: string[];
    failedServers: string[];
    updatedInboundCount: number;
    details: ServerDispatchDetail[];
}> {
    const record = certificateStore.getById(certId);
    if (!record || !record.certificate || !record.privateKey) {
        throw new Error('Certificate record does not have valid certificate data');
    }

    let x509: crypto.X509Certificate;
    let privateKeyObj: crypto.KeyObject;
    try {
        x509 = new crypto.X509Certificate(record.certificate);
        privateKeyObj = crypto.createPrivateKey(record.privateKey);
    } catch (err: any) {
        throw new Error(`Invalid X.509 certificate or private key PEM: ${err.message || 'parse failed'}`);
    }
    if (!x509.checkPrivateKey(privateKeyObj)) {
        throw new Error('Certificate public key does not match private key');
    }

    const certHosts = extractCertificateHosts(x509, [record.domain, ...(record.sans || [])]);
    const certLines = splitPemLines(record.certificate);
    const keyLines = splitPemLines(record.privateKey);
    const explicitInboundIds = new Set(
        (Array.isArray(options.inboundIds) ? options.inboundIds : [])
            .map((id) => String(id).trim())
            .filter(Boolean)
    );

    const targetServerIds = Array.isArray(serverIds) && serverIds.length > 0
        ? serverIds
        : record.assignedServerIds || [];

    if (targetServerIds.length === 0) {
        return {
            success: true,
            dispatchedServers: [],
            failedServers: [],
            updatedInboundCount: 0,
            details: [],
        };
    }

    const allServers = serverStore.getAll() || [];
    const dispatchedServers: string[] = [];
    const failedServers: string[] = [];
    const details: ServerDispatchDetail[] = [];
    let updatedInboundCount = 0;

    await Promise.allSettled(
        targetServerIds.map(async (serverId) => {
            const server = allServers.find((s: any) => s.id === serverId);
            if (!server || server.enabled === false) return;
            const serverLabel = server.name || server.id;

            try {
                const client = await ensureAuthenticated(serverId);

                if (isSuiPanelServer(server)) {
                    const inboundsRes = await client.get('/panel/api/inbounds/list');
                    if (inboundsRes?.data && inboundsRes.data.success === false) {
                        throw new Error(inboundsRes.data.msg || 's-ui panel reachability check failed');
                    }

                    let tlsMatched = 0;
                    let tlsUpdated = 0;
                    let tlsFetched = false;
                    try {
                        const tlsRes = await client.get('/sui/tls');
                        tlsFetched = true;
                        const tlsList = Array.isArray(tlsRes?.data?.obj?.tls)
                            ? tlsRes.data.obj.tls
                            : (Array.isArray(tlsRes?.data?.obj) ? tlsRes.data.obj : []);
                        for (const tlsProfile of tlsList) {
                            const serverCfg = parseJsonObjectLike(tlsProfile?.server, {});
                            if (serverCfg?.reality?.enabled) continue;
                            const sniMatch = matchesCertificateHost(serverCfg?.server_name, certHosts);
                            if (!sniMatch && options.applyAllTlsInbounds !== true) continue;
                            tlsMatched += 1;
                            const nextServerCfg: any = {
                                ...serverCfg,
                                enabled: serverCfg?.enabled !== false,
                                certificate: certLines,
                                key: keyLines,
                            };
                            delete nextServerCfg.certificate_path;
                            delete nextServerCfg.key_path;
                            const saveRes = await client.post('/sui/save', {
                                object: 'tls',
                                action: 'edit',
                                data: JSON.stringify({
                                    ...tlsProfile,
                                    server: nextServerCfg,
                                }),
                            });
                            if (saveRes?.data && saveRes.data.success === false) {
                                throw new Error(saveRes.data.msg || 'Failed to update s-ui TLS profile');
                            }
                            tlsUpdated += 1;
                            updatedInboundCount += 1;
                        }
                    } catch (tlsErr: any) {
                        const httpStatus = Number(tlsErr?.response?.status || 0);
                        if (tlsFetched || (httpStatus !== 404 && !/unsupported/i.test(String(tlsErr?.message || '')))) {
                            throw tlsErr;
                        }
                    }

                    dispatchedServers.push(serverLabel);
                    details.push({
                        serverId,
                        serverName: serverLabel,
                        ok: true,
                        mode: tlsUpdated > 0 ? 'sui_tls_profile_updated' : 'sui_tls_profile_manual',
                        matchedInbounds: tlsMatched,
                        updatedInbounds: tlsUpdated,
                        message: tlsUpdated > 0
                            ? `Updated ${tlsUpdated} s-ui TLS profile(s)`
                            : 'Verified s-ui panel reachability; no matching native TLS profile updated',
                    });
                    return;
                }

                const [inboundsRes, certPathsRes] = await Promise.all([
                    client.get('/panel/api/inbounds/list'),
                    getTlsCertPathsCompat(client).catch(() => null),
                ]);
                const inbounds: any[] = Array.isArray(inboundsRes?.data?.obj) ? inboundsRes.data.obj : [];
                const panelCertPaths = certPathsRes?.data?.obj || null;

                let serverHost = '';
                try {
                    serverHost = stripIpv6Brackets(new URL(server.url).hostname);
                } catch {
                    serverHost = '';
                }

                let matchedInbounds = 0;
                let serverUpdatedInbounds = 0;

                for (const inbound of inbounds) {
                    const protocolLower = String(inbound?.protocol || '').trim().toLowerCase();
                    const wasStringStream = typeof inbound?.streamSettings === 'string';
                    const streamSettings = parseJsonObjectLike(inbound?.streamSettings, {});
                    const isTlsStream = String(streamSettings?.security || '').toLowerCase() === 'tls';
                    const wasStringSettings = typeof inbound?.settings === 'string';
                    const inboundSettings = parseJsonObjectLike(inbound?.settings, {});
                    const isTuicServerCert = protocolLower === 'tuic' && inboundSettings?.server && typeof inboundSettings.server === 'object';
                    if (!isTlsStream && !isTuicServerCert) continue;

                    const tlsSettings = parseJsonObjectLike(streamSettings?.tlsSettings, {});
                    const inboundIdStr = String(inbound?.id ?? '').trim();
                    const targetSni = isTlsStream
                        ? tlsSettings?.serverName
                        : (inboundSettings?.server?.serverName || inboundSettings?.server?.sni || '');
                    const sniMatch = matchesCertificateHost(targetSni, certHosts);
                    const emptySniServerMatch = !String(targetSni || '').trim()
                        && matchesCertificateHost(serverHost, certHosts);
                    const explicitMatch = explicitInboundIds.size > 0 && explicitInboundIds.has(inboundIdStr);

                    const shouldUpdate = explicitInboundIds.size > 0
                        ? explicitMatch
                        : (options.applyAllTlsInbounds === true || sniMatch || emptySniServerMatch);
                    if (!shouldUpdate) continue;

                    matchedInbounds += 1;

                    const updatePayload: any = { ...inbound };

                    if (isTlsStream) {
                        const existingCerts = Array.isArray(tlsSettings.certificates) ? tlsSettings.certificates : [];
                        const preservedOtherCerts = existingCerts.filter((entry: any) => {
                            const usage = String(entry?.usage || 'encipherment').trim().toLowerCase();
                            return usage && usage !== 'encipherment' && usage !== 'issue';
                        });

                        const nextTlsSettings = {
                            ...tlsSettings,
                            certificates: [
                                {
                                    certificate: certLines,
                                    key: keyLines,
                                    usage: 'encipherment',
                                },
                                ...preservedOtherCerts,
                            ],
                        };
                        const nextStreamSettings = {
                            ...streamSettings,
                            tlsSettings: nextTlsSettings,
                        };
                        updatePayload.streamSettings = wasStringStream ? JSON.stringify(nextStreamSettings) : nextStreamSettings;
                    }

                    if (isTuicServerCert) {
                        const nextServer = {
                            ...inboundSettings.server,
                            certificate: certLines.join('\n'),
                            private_key: keyLines.join('\n'),
                        };
                        delete nextServer.certificateFile;
                        delete nextServer.keyFile;
                        const nextSettings = {
                            ...inboundSettings,
                            server: nextServer,
                        };
                        updatePayload.settings = wasStringSettings ? JSON.stringify(nextSettings) : nextSettings;
                    }

                    await postUpdateInboundCompat(client, inbound.id, updatePayload);

                    serverUpdatedInbounds += 1;
                    updatedInboundCount += 1;
                }

                dispatchedServers.push(serverLabel);
                details.push({
                    serverId,
                    serverName: serverLabel,
                    ok: true,
                    mode: serverUpdatedInbounds > 0 ? 'inline_tls_updated' : 'panel_inspected_no_matching_inbound',
                    matchedInbounds,
                    updatedInbounds: serverUpdatedInbounds,
                    panelCertPaths,
                });
            } catch (err: any) {
                failedServers.push(serverLabel);
                details.push({
                    serverId,
                    serverName: serverLabel,
                    ok: false,
                    mode: 'failed',
                    matchedInbounds: 0,
                    updatedInbounds: 0,
                    message: err?.message || 'Dispatch failed',
                });
            }
        })
    );

    if (dispatchedServers.length > 0) {
        certificateStore.update(certId, { lastDispatchAt: new Date().toISOString() });
    }

    appendSecurityAudit('certificate_dispatched', null, {
        certId,
        domain: record.domain,
        dispatchedServers,
        failedServers,
        updatedInboundCount,
    });

    return {
        success: dispatchedServers.length > 0 && failedServers.length === 0,
        dispatchedServers,
        failedServers,
        updatedInboundCount,
        details,
    };
}

const DAILY_RENEWAL_CHECK_MS = 24 * 60 * 60 * 1000;
let certRenewalTimer: NodeJS.Timeout | null = null;
let certRenewalInFlight = false;

export async function runCertificateRenewalCycle(options: { nowMs?: number } = {}): Promise<{
    checked: number;
    renewed: number;
    notified: number;
    failed: number;
}> {
    if (certRenewalInFlight) {
        return { checked: 0, renewed: 0, notified: 0, failed: 0 };
    }
    certRenewalInFlight = true;
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    let checked = 0;
    let renewed = 0;
    let notified = 0;
    let failed = 0;

    try {
        const records = certificateStore.getAll();
        for (const record of records) {
            if (!record?.certificate) continue;
            checked += 1;
            const status = resolveCertificateStatus(record, nowMs);
            if (status !== 'expiring_soon' && status !== 'expired') continue;

            const providerKey = String(record.provider || '').trim().toLowerCase();
            const challengeType = String(record.challengeType || '').trim().toLowerCase();
            const isManualCustom = (providerKey === 'custom' && (!String(record.acmeDirectoryUrl || '').trim() || challengeType === 'manual'))
                || (challengeType === 'manual' && providerKey !== 'selfsigned');

            if (record.autoRenew === true && !isManualCustom) {
                try {
                    const updated = await issueOrRenewCertificate(record.id);
                    renewed += 1;
                    if (Array.isArray(updated.assignedServerIds) && updated.assignedServerIds.length > 0) {
                        await dispatchCertificateToServers(updated.id, updated.assignedServerIds).catch(() => {});
                    }
                    continue;
                } catch (err: any) {
                    failed += 1;
                    notificationService.notify({
                        type: 'cert_renew_failed',
                        severity: SEVERITY.WARNING,
                        title: `Certificate auto-renewal failed: ${record.domain}`,
                        body: String(err?.message || 'Certificate renewal failed'),
                        meta: {
                            certId: record.id,
                            domain: record.domain,
                            expiresAt: record.expiresAt,
                        },
                        dedupKey: `cert_renew_failed:${record.id}`,
                    });
                    notified += 1;
                    continue;
                }
            }

            notificationService.notify({
                type: 'cert_expiring',
                severity: status === 'expired' ? SEVERITY.CRITICAL : SEVERITY.WARNING,
                title: status === 'expired'
                    ? `Certificate expired: ${record.domain}`
                    : `Certificate expiring soon: ${record.domain}`,
                body: `TLS certificate for ${record.domain} (${status}) expires at ${record.expiresAt || 'unknown'}.`,
                meta: {
                    certId: record.id,
                    domain: record.domain,
                    status,
                    expiresAt: record.expiresAt,
                },
                dedupKey: `cert_expiring:${record.id}:${status}`,
            });
            notified += 1;
        }
    } finally {
        certRenewalInFlight = false;
    }

    return { checked, renewed, notified, failed };
}

let certRenewalStartupTimer: NodeJS.Timeout | null = null;

export function startCertificateRenewalLoop(intervalMs: number = DAILY_RENEWAL_CHECK_MS): void {
    stopCertificateRenewalLoop();
    const safeInterval = Math.max(1000, Number(intervalMs) || DAILY_RENEWAL_CHECK_MS);
    const startupDelayMs = Math.min(15_000, safeInterval);
    certRenewalStartupTimer = setTimeout(() => {
        certRenewalStartupTimer = null;
        void runCertificateRenewalCycle().catch(() => {});
    }, startupDelayMs);
    if (typeof certRenewalStartupTimer?.unref === 'function') {
        certRenewalStartupTimer.unref();
    }
    certRenewalTimer = setInterval(() => {
        void runCertificateRenewalCycle().catch(() => {});
    }, safeInterval);
    if (typeof certRenewalTimer?.unref === 'function') {
        certRenewalTimer.unref();
    }
}

export function stopCertificateRenewalLoop(): void {
    if (certRenewalStartupTimer) {
        clearTimeout(certRenewalStartupTimer);
        certRenewalStartupTimer = null;
    }
    if (certRenewalTimer) {
        clearInterval(certRenewalTimer);
        certRenewalTimer = null;
    }
}

if (process.env.NODE_ENV !== 'test') {
    startCertificateRenewalLoop();
}
