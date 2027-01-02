import { normalizeIpAddress, stripIpv6Brackets } from '../ipGeoResolver.js';
import { parseJsonObjectLike } from '../normalize.js';
import systemSettingsStore from '../../store/systemSettingsStore.js';
import { countryCodeToFlag, formatFlaggedLabel } from '../countryFlag.js';
import { normalizeEchConfigBase64 } from './compilers/mihomo.js';

export const RECONSTRUCTED_PROTOCOLS = new Set(['vmess', 'vless', 'trojan', 'shadowsocks', 'hysteria', 'hysteria2', 'hy2', 'tuic', 'masque']);
export const LINK_PATTERN = /^(vmess|vless|trojan|ss|hy2|hysteria2?|tuic|anytls|masque|socks5?|https?|http2|naive\+https|naive\+quic):\/\//i;

function getServerHost(serverUrl) {
    try {
        return new URL(serverUrl).hostname;
    } catch {
        return serverUrl;
    }
}

function sanitizeNodeLabel(value) {
    const text = String(value || '')
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return text.slice(0, 48);
}

function buildSafeTag(inbound) {
    const remark = sanitizeNodeLabel(inbound?.remark);
    const protocol = String(inbound?.protocol || 'node').trim().toUpperCase() || 'NODE';
    return remark || protocol;
}

function getTag(server, inbound, _email, extraBinding: any = null) {
    let tag = buildSafeTag(inbound);
    if (extraBinding) {
        const suffix = sanitizeNodeLabel(extraBinding.nodeLabel)
            || sanitizeNodeLabel(extraBinding.clientEmail)
            || '2';
        if (suffix && !tag.endsWith(suffix)) {
            tag = `${tag} - ${suffix}`;
        }
    }
    const explicitFlag = countryCodeToFlag(server?.countryCode);
    if (explicitFlag) {
        tag = formatFlaggedLabel(tag, explicitFlag);
    }
    return tag;
}

function sortInboundsForServer(serverId, inbounds: any[] = []) {
    return systemSettingsStore.sortInboundList(serverId, inbounds);
}

function sortServersForSubscription(servers: any[] = []) {
    const rows = Array.isArray(servers) ? [...servers] : [];
    const order = systemSettingsStore.getServerOrder();
    const orderIndex = new Map(order.map((id, index) => [String(id || '').trim(), index]));

    return rows.sort((left, right) => {
        const leftId = String(left?.id || '').trim();
        const rightId = String(right?.id || '').trim();
        const leftIndex = orderIndex.get(leftId);
        const rightIndex = orderIndex.get(rightId);
        const leftKnown = Number.isInteger(leftIndex);
        const rightKnown = Number.isInteger(rightIndex);

        if (leftKnown && rightKnown) return leftIndex - rightIndex;
        if (leftKnown) return -1;
        if (rightKnown) return 1;

        const leftLabel = String(left?.name || leftId);
        const rightLabel = String(right?.name || rightId);
        return leftLabel.localeCompare(rightLabel);
    });
}

function rewriteLinkFragment(link, label) {
    const raw = String(link || '').trim();
    if (!raw || !label) return raw;
    const hashIndex = raw.indexOf('#');
    if (hashIndex >= 0) {
        return `${raw.slice(0, hashIndex)}#${encodeURIComponent(label)}`;
    }
    return `${raw}#${encodeURIComponent(label)}`;
}

function rewriteNativeLinkLabel(link, label) {
    const raw = String(link || '').trim();
    if (!raw || !label) return raw;

    if (raw.startsWith('vmess://')) {
        const encoded = raw.slice('vmess://'.length).trim();
        if (!encoded) return raw;

        try {
            const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
            const padding = normalized.length % 4 === 0
                ? ''
                : '='.repeat(4 - (normalized.length % 4));
            const payload = Buffer.from(normalized + padding, 'base64').toString('utf8');
            const data = JSON.parse(payload);
            data.ps = label;
            return `vmess://${Buffer.from(JSON.stringify(data)).toString('base64')}`;
        } catch {
            return raw;
        }
    }

    return rewriteLinkFragment(raw, label);
}

function selectNativeSubIds(mode, allSubIds: any[] = [], fallbackSubIds: any[] = []) {
    const source = mode === 'native' ? allSubIds : (mode === 'auto' ? fallbackSubIds : []);
    return Array.from(new Set(
        (Array.isArray(source) ? source : [])
            .map((value) => String(value || '').trim())
            .filter(Boolean)
    ));
}

function setParamIfPresent(params, key, value) {
    if (value === undefined || value === null) return;
    const text = String(value);
    if (!text) return;
    params.set(key, text);
}

function firstNonEmpty(...values) {
    for (const value of values) {
        if (value === undefined || value === null) continue;
        const text = String(value);
        if (text) return text;
    }
    return '';
}

function toTrimmedList(value) {
    if (Array.isArray(value)) {
        return value
            .map((item) => String(item || '').trim())
            .filter(Boolean);
    }
    if (typeof value === 'string') {
        return value
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
    }
    return [];
}

function joinCsv(value) {
    if (Array.isArray(value)) {
        return value
            .map((item) => String(item || '').trim())
            .filter(Boolean)
            .join(',');
    }
    return String(value || '').trim();
}

function getHeaderValue(headers, name) {
    if (!headers) return '';
    const target = String(name || '').trim().toLowerCase();
    if (!target) return '';

    if (Array.isArray(headers)) {
        const found = headers.find((row) => String(row?.name || '').trim().toLowerCase() === target);
        return firstNonEmpty(found?.value);
    }

    if (typeof headers === 'object') {
        const key = Object.keys(headers).find((item) => String(item || '').trim().toLowerCase() === target);
        if (!key) return '';
        const value = headers[key];
        if (Array.isArray(value)) return firstNonEmpty(value.find(Boolean));
        return firstNonEmpty(value);
    }

    return '';
}

function buildXhttpHeaderMap(headers) {
    if (!headers) return null;
    const output = {};
    const pushHeader = (name, value) => {
        const key = String(name || '').trim();
        if (!key || key.toLowerCase() === 'host') return;
        const headerValue = Array.isArray(value)
            ? firstNonEmpty(value.find(Boolean))
            : firstNonEmpty(value);
        output[key] = headerValue;
    };

    if (Array.isArray(headers)) {
        headers.forEach((item) => pushHeader(item?.name, item?.value));
    } else if (typeof headers === 'object') {
        Object.entries(headers).forEach(([key, value]) => pushHeader(key, value));
    }

    return Object.keys(output).length > 0 ? output : null;
}

function buildXhttpExtra(xhttpSettings: any = {}) {
    if (!xhttpSettings || typeof xhttpSettings !== 'object') return null;
    const extra: Record<string, any> = {};
    const xPaddingBytes = firstNonEmpty(xhttpSettings.xPaddingBytes);
    if (xPaddingBytes) {
        extra.xPaddingBytes = xPaddingBytes;
    }

    if (xhttpSettings.xPaddingObfsMode === true) {
        extra.xPaddingObfsMode = true;
        ['xPaddingKey', 'xPaddingHeader', 'xPaddingPlacement', 'xPaddingMethod'].forEach((field) => {
            const value = firstNonEmpty(xhttpSettings[field]);
            if (value) extra[field] = value;
        });
    }

    const mode = firstNonEmpty(xhttpSettings.mode);
    if (mode) {
        extra.mode = mode;
    }

    [
        'sessionPlacement',
        'sessionKey',
        'seqPlacement',
        'seqKey',
        'uplinkDataPlacement',
        'uplinkDataKey',
        'scMaxEachPostBytes',
    ].forEach((field) => {
        const value = firstNonEmpty(xhttpSettings[field]);
        if (value) extra[field] = value;
    });

    const headers = buildXhttpHeaderMap(xhttpSettings.headers);
    if (headers) {
        extra.headers = headers;
    }

    const xmux = xhttpSettings.xmux || xhttpSettings.extra?.xmux;
    if (xmux && typeof xmux === 'object' && Object.keys(xmux).length > 0) {
        extra.xmux = xmux;
    }

    const downloadSettings = xhttpSettings.downloadSettings || xhttpSettings.extra?.downloadSettings;
    if (downloadSettings && typeof downloadSettings === 'object' && Object.keys(downloadSettings).length > 0) {
        extra.downloadSettings = downloadSettings;
    }

    const h2Params = xhttpSettings.h2Params || xhttpSettings.extra?.h2Params;
    if (h2Params && typeof h2Params === 'object' && Object.keys(h2Params).length > 0) {
        extra.h2Params = h2Params;
    }

    return Object.keys(extra).length > 0 ? extra : null;
}

function applyXhttpExtraToParams(xhttpSettings, params) {
    if (!xhttpSettings || typeof xhttpSettings !== 'object') return;
    setParamIfPresent(params, 'path', xhttpSettings.path || '/');
    setParamIfPresent(params, 'host', firstNonEmpty(
        xhttpSettings.host,
        getHeaderValue(xhttpSettings.headers, 'Host')
    ));
    setParamIfPresent(params, 'mode', xhttpSettings.mode);
    setParamIfPresent(params, 'x_padding_bytes', xhttpSettings.xPaddingBytes);

    const extra = buildXhttpExtra(xhttpSettings);
    if (extra) {
        params.set('extra', JSON.stringify(extra));
    }
}

function applyXhttpExtraToVmessObject(xhttpSettings, vmessObj) {
    if (!xhttpSettings || typeof xhttpSettings !== 'object' || !vmessObj) return;
    const xPaddingBytes = firstNonEmpty(xhttpSettings.xPaddingBytes);
    if (xPaddingBytes) {
        vmessObj.x_padding_bytes = xPaddingBytes;
    }
    const extra = buildXhttpExtra(xhttpSettings);
    if (extra) {
        Object.assign(vmessObj, extra);
    }
}

function getRealityParams(stream) {
    const rs = stream.realitySettings || {};
    const rsSettings = rs.settings || {};
    const serverNames = toTrimmedList(rs.serverNames);
    const shortIds = toTrimmedList(rs.shortIds);

    // Sanaei 3x-ui nests client-facing params under realitySettings.settings,
    // while other panel forks store them flat on realitySettings.
    const sni = firstNonEmpty(rsSettings.serverName, rs.serverName, serverNames[0]);
    const pbk = firstNonEmpty(rsSettings.publicKey, rs.publicKey);
    const fp = firstNonEmpty(rsSettings.fingerprint, rs.fingerprint, 'chrome');
    const sid = firstNonEmpty(shortIds[0]);
    const spx = firstNonEmpty(rsSettings.spiderX, rs.spiderX, '/');
    const pqv = firstNonEmpty(rsSettings.mldsa65Verify, rs.mldsa65Verify);

    return { sni, pbk, fp, sid, spx, pqv };
}

function applyTransportParams(params, stream) {
    const net = stream.network || 'tcp';
    if (net === 'ws') {
        params.set('path', stream.wsSettings?.path || '/');
        setParamIfPresent(params, 'host', firstNonEmpty(
            stream.wsSettings?.host,
            getHeaderValue(stream.wsSettings?.headers, 'Host')
        ));
    } else if (net === 'grpc') {
        setParamIfPresent(params, 'serviceName', stream.grpcSettings?.serviceName);
        setParamIfPresent(params, 'authority', stream.grpcSettings?.authority);
        if (stream.grpcSettings?.multiMode === true) {
            params.set('mode', 'multi');
        }
    } else if (net === 'tcp') {
        const headerType = stream.tcpSettings?.header?.type;
        if (headerType && headerType !== 'none') {
            params.set('headerType', headerType);
            if (headerType === 'http') {
                const request = stream.tcpSettings?.header?.request || {};
                const requestPaths = toTrimmedList(request.path);
                if (requestPaths.length > 0) {
                    params.set('path', requestPaths.join(','));
                }
                setParamIfPresent(params, 'host', getHeaderValue(request.headers, 'Host'));
            }
        }
    } else if (net === 'httpupgrade') {
        setParamIfPresent(params, 'path', stream.httpupgradeSettings?.path || '/');
        setParamIfPresent(params, 'host', firstNonEmpty(
            stream.httpupgradeSettings?.host,
            getHeaderValue(stream.httpupgradeSettings?.headers, 'Host')
        ));
    } else if (net === 'h2' || net === 'http') {
        const httpSettings = stream.httpSettings || {};
        setParamIfPresent(params, 'path', httpSettings.path || '/');
        const hosts = toTrimmedList(httpSettings.host);
        if (hosts.length > 0) {
            params.set('host', hosts.join(','));
        }
    } else if (net === 'xhttp') {
        applyXhttpExtraToParams(stream.xhttpSettings, params);
    } else if (net === 'kcp') {
        setParamIfPresent(params, 'seed', stream.kcpSettings?.seed);
        setParamIfPresent(params, 'headerType', stream.kcpSettings?.header?.type);
    } else if (net === 'quic') {
        setParamIfPresent(params, 'quicSecurity', stream.quicSettings?.security);
        setParamIfPresent(params, 'key', stream.quicSettings?.key);
        setParamIfPresent(params, 'headerType', stream.quicSettings?.header?.type);
    }
}

function buildVmessLink({ server, inbound, client, stream, diagnostics, extraBinding = null }: any) {
    const uuid = client.id || client.uuid;
    if (!uuid) {
        diagnostics.push('missing uuid');
        return null;
    }

    const net = stream.network || 'tcp';
    const security = stream.security || 'none';
    const realityServerNames = toTrimmedList(stream.realitySettings?.serverNames);
    const sni = stream.tlsSettings?.serverName
        || stream.realitySettings?.settings?.serverName
        || realityServerNames[0]
        || '';

    const rawScy = String(client.security || '').trim().toLowerCase();
    const vmessObj: Record<string, any> = {
        v: '2',
        ps: getTag(server, inbound, client.email || '', extraBinding),
        add: stripIpv6Brackets(getServerHost(server.url)),
        port: String(inbound.port),
        id: uuid,
        aid: String(client.alterId || 0),
        scy: (!rawScy || rawScy === 'none' || rawScy === 'zero') ? 'auto' : client.security,
        net,
        type: stream.tcpSettings?.header?.type || 'none',
        host: firstNonEmpty(stream.wsSettings?.host, getHeaderValue(stream.wsSettings?.headers, 'Host'))
            || (Array.isArray(stream.httpSettings?.host)
                ? stream.httpSettings.host.join(',')
                : (stream.httpSettings?.host || ''))
            || (net === 'grpc' ? firstNonEmpty(stream.grpcSettings?.authority) : '')
            || firstNonEmpty(stream.httpupgradeSettings?.host, getHeaderValue(stream.httpupgradeSettings?.headers, 'Host'))
            || firstNonEmpty(stream.xhttpSettings?.host, getHeaderValue(stream.xhttpSettings?.headers, 'Host')),
        path: stream.wsSettings?.path
            || stream.httpSettings?.path
            || stream.grpcSettings?.serviceName
            || stream.httpupgradeSettings?.path
            || stream.xhttpSettings?.path
            || '/',
        tls: security === 'none' ? '' : (security === 'reality' ? 'tls' : security),
        sni,
        alpn: Array.isArray(stream.tlsSettings?.alpn) ? stream.tlsSettings.alpn.join(',') : '',
    };

    const tlsFingerprint = firstNonEmpty(stream.tlsSettings?.settings?.fingerprint, stream.tlsSettings?.fingerprint);
    if (security === 'tls') {
        if (tlsFingerprint) vmessObj.fp = tlsFingerprint;
        if (stream.tlsSettings?.allowInsecure === true) {
            vmessObj.allowInsecure = 1;
        }
    } else if (security === 'reality') {
        const reality = getRealityParams(stream);
        if (!reality.sni || !reality.pbk || !reality.fp) {
            diagnostics.push('missing reality required params: sni/pbk/fp');
            return null;
        }
        vmessObj.sni = reality.sni;
        vmessObj.pbk = reality.pbk;
        vmessObj.fp = reality.fp;
        vmessObj.sid = reality.sid || '';
        vmessObj.spx = reality.spx || '/';
    }

    if (net === 'xhttp') {
        const xhttpMode = stream.xhttpSettings?.mode || vmessObj.type;
        vmessObj.type = xhttpMode;
        if (stream.xhttpSettings?.mode) {
            vmessObj.mode = stream.xhttpSettings.mode;
        }
        applyXhttpExtraToVmessObject(stream.xhttpSettings, vmessObj);
    }

    return `vmess://${Buffer.from(JSON.stringify(vmessObj)).toString('base64')}`;
}

function buildVlessLink({ server, inbound, client, stream, diagnostics, extraBinding = null }: any) {
    const uuid = client.id || client.uuid;
    if (!uuid) {
        diagnostics.push('missing uuid');
        return null;
    }

    const net = stream.network || 'tcp';
    const inboundSettings = parseJsonObjectLike(inbound.settings, {});
    const params = new URLSearchParams();
    params.set('type', net);
    params.set('encryption', firstNonEmpty(inboundSettings.encryption, client.encryption, 'none'));

    if ((net === 'tcp' || net === 'raw') && inbound.disableFlow !== true) {
        setParamIfPresent(params, 'flow', client.flow);
    }
    applyTransportParams(params, stream);

    const security = stream.security || 'none';
    if (security === 'tls') {
        params.set('security', 'tls');
        const realityServerNames = toTrimmedList(stream.realitySettings?.serverNames);
        const sni = stream.tlsSettings?.serverName
            || stream.realitySettings?.settings?.serverName
            || realityServerNames[0]
            || '';
        setParamIfPresent(params, 'sni', sni);
        const alpn = joinCsv(stream.tlsSettings?.alpn);
        if (alpn) {
            params.set('alpn', alpn);
        }
        const cipherSuites = firstNonEmpty(stream.tlsSettings?.cipherSuites, stream.tlsSettings?.settings?.cipherSuites);
        const fp = cipherSuites ? 'unsafe' : firstNonEmpty(stream.tlsSettings?.settings?.fingerprint);
        if (fp) {
            params.set('fp', fp);
        }
        if (cipherSuites) {
            params.set('cs', cipherSuites);
        }
        const ech = firstNonEmpty(stream.tlsSettings?.settings?.echConfigList);
        if (ech) {
            params.set('ech', ech);
        }
        const pcs = firstNonEmpty(stream.tlsSettings?.settings?.pinnedPeerCertSha256);
        if (pcs) {
            params.set('pcs', pcs);
        }
        const vcn = firstNonEmpty(stream.tlsSettings?.settings?.verifyPeerCertByName);
        if (vcn) {
            params.set('vcn', vcn);
        }
        if (stream.tlsSettings?.allowInsecure === true) {
            params.set('allowInsecure', '1');
        }
    } else if (security === 'reality') {
        params.set('security', 'reality');
        const { sni, pbk, fp, sid, spx, pqv } = getRealityParams(stream);
        if (!sni || !pbk || !fp) {
            diagnostics.push('missing reality required params: sni/pbk/fp');
            return null;
        }
        params.set('sni', sni);
        params.set('pbk', pbk);
        params.set('fp', fp);
        setParamIfPresent(params, 'sid', sid);
        params.set('spx', spx);
        setParamIfPresent(params, 'pqv', pqv);
        const alpn = joinCsv(stream.tlsSettings?.alpn);
        if (alpn) {
            params.set('alpn', alpn);
        }
    }

    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `vless://${encodeURIComponent(uuid)}@${getServerHost(server.url)}:${inbound.port}?${params.toString()}#${tag}`;
}

function buildTrojanLink({ server, inbound, client, stream, diagnostics, extraBinding = null }: any) {
    const password = client.password || client.id;
    if (!password) {
        diagnostics.push('missing password');
        return null;
    }

    const net = stream.network || 'tcp';
    const params = new URLSearchParams();
    params.set('type', net);
    applyTransportParams(params, stream);

    const security = stream.security || 'none';
    if (security === 'tls') {
        params.set('security', 'tls');
        const sni = stream.tlsSettings?.serverName || '';
        setParamIfPresent(params, 'sni', sni);
        const alpn = joinCsv(stream.tlsSettings?.alpn);
        if (alpn) {
            params.set('alpn', alpn);
        }
        const fp = firstNonEmpty(stream.tlsSettings?.settings?.fingerprint);
        if (fp) {
            params.set('fp', fp);
        }
        const ech = firstNonEmpty(stream.tlsSettings?.settings?.echConfigList);
        if (ech) {
            params.set('ech', ech);
        }
        if (stream.tlsSettings?.allowInsecure === true) {
            params.set('allowInsecure', '1');
        }
    } else if (security === 'reality') {
        params.set('security', 'reality');
        const { sni, pbk, fp, sid, spx, pqv } = getRealityParams(stream);
        if (!sni || !pbk || !fp) {
            diagnostics.push('missing reality required params: sni/pbk/fp');
            return null;
        }
        params.set('sni', sni);
        params.set('pbk', pbk);
        params.set('fp', fp);
        setParamIfPresent(params, 'sid', sid);
        params.set('spx', spx || '/');
        setParamIfPresent(params, 'pqv', pqv);
    }

    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `trojan://${encodeURIComponent(password)}@${getServerHost(server.url)}:${inbound.port}?${params.toString()}#${tag}`;
}

const SS2022_EIH_METHODS = new Set(['2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm']);

function buildShadowsocksLink({ server, inbound, client, settings, stream = {}, diagnostics, extraBinding = null }: any) {
    const method = client.method || settings.method;
    const password = client.password;
    if (!method || !password) {
        diagnostics.push('missing shadowsocks method or password');
        return null;
    }

    const normalizedMethod = String(method).trim().toLowerCase();
    const serverPassword = String(settings?.password || '').trim();
    const clientPassword = String(password).trim();
    const combinedPassword = SS2022_EIH_METHODS.has(normalizedMethod)
        && serverPassword
        && !clientPassword.includes(':')
        ? `${serverPassword}:${password}`
        : password;
    const userInfo = Buffer.from(`${method}:${combinedPassword}`).toString('base64url');
    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));

    const params = new URLSearchParams();
    const safeStream = stream && typeof stream === 'object' ? stream : {};
    const net = String(safeStream.network || '').trim().toLowerCase();
    const security = String(safeStream.security || '').trim().toLowerCase();
    const tcpHeaderType = String(safeStream.tcpSettings?.header?.type || '').trim().toLowerCase();
    const hasNonPlainTransport = Boolean(
        (net && net !== 'tcp')
        || (net === 'tcp' && tcpHeaderType && tcpHeaderType !== 'none')
    );

    if (hasNonPlainTransport) {
        params.set('type', net);
        applyTransportParams(params, safeStream);
    }

    if (security === 'tls') {
        params.set('security', 'tls');
        const tlsSettings = safeStream.tlsSettings || {};
        setParamIfPresent(params, 'sni', tlsSettings.serverName);
        setParamIfPresent(params, 'alpn', joinCsv(tlsSettings.alpn));
        setParamIfPresent(params, 'fp', firstNonEmpty(tlsSettings.settings?.fingerprint, tlsSettings.fingerprint));
        setParamIfPresent(params, 'ech', firstNonEmpty(tlsSettings.settings?.echConfigList, tlsSettings.echConfigList));
        if (tlsSettings.allowInsecure === true || tlsSettings.settings?.allowInsecure === true) {
            params.set('allowInsecure', '1');
        }
    } else if (security === 'reality') {
        params.set('security', 'reality');
        const { sni, pbk, fp, sid, spx, pqv } = getRealityParams(safeStream);
        if (!sni || !pbk || !fp) {
            diagnostics.push('missing reality required params: sni/pbk/fp');
            return null;
        }
        params.set('sni', sni);
        params.set('pbk', pbk);
        params.set('fp', fp);
        setParamIfPresent(params, 'sid', sid);
        params.set('spx', spx || '/');
        setParamIfPresent(params, 'pqv', pqv);
    }

    const queryStr = params.toString();
    return `ss://${userInfo}@${getServerHost(server.url)}:${inbound.port}${queryStr ? `?${queryStr}` : ''}#${tag}`;
}

/** First finalmask UDP mask of a type (3x-ui v3 keeps salamander obfs and udphop there). */
function findUdpMask(stream, type) {
    const masks = Array.isArray(stream?.finalmask?.udp) ? stream.finalmask.udp : [];
    return masks.find((mask) => mask && mask.type === type) || null;
}

function buildHysteria2Link({ server, inbound, client, settings, stream, diagnostics, extraBinding = null }: any) {
    const password = client.auth || client.password;
    if (!password) {
        diagnostics.push('missing hysteria2 password');
        return null;
    }

    const host = getServerHost(server.url);
    const params = new URLSearchParams();
    const tlsSettings = stream?.tlsSettings || {};

    const sni = tlsSettings.serverName || stream?.externalProxy?.[0]?.dest || '';
    if (sni) {
        params.set('sni', sni);
    }
    const alpn = joinCsv(tlsSettings.alpn);
    if (alpn) {
        params.set('alpn', alpn);
    }
    const fingerprint = tlsSettings.settings?.fingerprint || tlsSettings.fingerprint;
    if (fingerprint) {
        params.set('fp', fingerprint);
    }
    if (tlsSettings.allowInsecure === true || tlsSettings.settings?.allowInsecure === true) {
        params.set('insecure', '1');
    }
    const ech = firstNonEmpty(tlsSettings.settings?.echConfigList, tlsSettings.echConfigList);
    if (ech) {
        params.set('ech', normalizeEchConfigBase64(ech));
    }

    // Legacy catalog rows keep obfs in settings; 3x-ui v3 moved it to a salamander/packetSize finalmask.
    const salamanderPassword = findUdpMask(stream, 'salamander')?.settings?.password;
    const packetSizeSettings = findUdpMask(stream, 'packetSize')?.settings;
    const obfsType = settings?.obfs?.type
        || (salamanderPassword ? 'salamander' : '')
        || (packetSizeSettings ? 'gecko' : '');
    const obfsPassword = settings?.obfs?.password || salamanderPassword;
    if (obfsType) {
        params.set('obfs', obfsType);
        if (obfsPassword) {
            params.set('obfs-password', obfsPassword);
        }
        const minSize = packetSizeSettings?.minSize ?? settings?.obfs?.min_packet_size ?? settings?.obfs?.minSize;
        const maxSize = packetSizeSettings?.maxSize ?? settings?.obfs?.max_packet_size ?? settings?.obfs?.maxSize;
        if (minSize !== undefined && minSize !== null && String(minSize) !== '') {
            params.set('obfs-min-packet-size', String(minSize));
        }
        if (maxSize !== undefined && maxSize !== null && String(maxSize) !== '') {
            params.set('obfs-max-packet-size', String(maxSize));
        }
    }

    const hopPorts = String(
        findUdpMask(stream, 'udphop')?.settings?.remotePorts
        || stream?.finalmask?.quicParams?.udpHop?.ports
        || ''
    ).trim();
    if (hopPorts) {
        params.set('mport', hopPorts);
    }

    const queryStr = params.toString();
    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `hysteria2://${encodeURIComponent(password)}@${host}:${inbound.port}${queryStr ? `?${queryStr}` : ''}#${tag}`;
}

function masqueDialAlpn(offered: unknown): string {
    const list = toTrimmedList(offered).map((item) => item.toLowerCase());
    if (list.includes('h2') && !list.includes('h3')) return 'h2';
    return 'h3';
}

function buildMasqueLink({ server, inbound, client, stream, diagnostics, extraBinding = null }: any) {
    const email = String(client?.email || '').trim();
    const password = String(client?.password || '').trim();
    if (!password) {
        diagnostics.push('missing masque password');
        return null;
    }

    const host = getServerHost(server.url);
    const params = new URLSearchParams();
    params.set('type', 'masque');
    params.set('security', 'tls');

    const tlsSettings = stream?.tlsSettings || {};
    const sni = firstNonEmpty(tlsSettings.serverName, stream?.externalProxy?.[0]?.dest);
    if (sni) params.set('sni', sni);
    params.set('alpn', masqueDialAlpn(tlsSettings.alpn));
    const fp = firstNonEmpty(tlsSettings.settings?.fingerprint, tlsSettings.fingerprint);
    if (fp) params.set('fp', fp);
    const ech = firstNonEmpty(tlsSettings.settings?.echConfigList, tlsSettings.echConfigList);
    if (ech) params.set('ech', normalizeEchConfigBase64(ech));
    const pcs = firstNonEmpty(tlsSettings.settings?.pinnedPeerCertSha256);
    if (pcs) params.set('pcs', pcs);
    const vcn = firstNonEmpty(tlsSettings.settings?.verifyPeerCertByName);
    if (vcn) params.set('vcn', vcn);
    if (tlsSettings.allowInsecure === true || tlsSettings.settings?.allowInsecure === true) {
        params.set('allowInsecure', '1');
    }

    const masquePath = firstNonEmpty(stream?.masqueSettings?.path, '/.well-known/masque/ip/*/*/');
    if (masquePath) params.set('path', masquePath);

    const basicCreds = Buffer.from(`${email}:${password}`, 'utf8').toString('base64');
    params.set('headers', JSON.stringify({ Authorization: `Basic ${basicCreds}` }));

    // 3x-ui v3.13.0: v2rayNG decodes '+' literally instead of space inside Basic Authorization header.
    const queryStr = params.toString().replace(/\+/g, '%20');
    const tag = encodeURIComponent(getTag(server, inbound, email, extraBinding));
    return `masque://${host}:${inbound.port}?${queryStr}#${tag}`;
}

function buildTuicLink({ server, inbound, client, settings, stream, diagnostics, extraBinding = null }: any) {
    const uuid = client.uuid || client.id;
    const password = client.password;
    if (!uuid || !password) {
        diagnostics.push('missing tuic uuid or password');
        return null;
    }

    const host = getServerHost(server.url);
    const params = new URLSearchParams();

    // 3x-ui v3.8+ runs a native TUIC server configured under settings.server.
    const tuicServer = settings?.server || {};
    const sni = tuicServer.sni || stream?.tlsSettings?.serverName || stream?.externalProxy?.[0]?.dest || '';
    if (sni) {
        params.set('sni', sni);
    }
    const alpn = joinCsv(tuicServer.alpn || settings?.alpn || stream?.tlsSettings?.alpn || ['h3']);
    if (alpn) {
        params.set('alpn', alpn);
    }
    if (stream?.tlsSettings?.allowInsecure === true) {
        params.set('allow_insecure', '1');
    }
    const congestionControl = tuicServer.congestion_control || settings?.congestion_control;
    if (congestionControl) {
        params.set('congestion_control', congestionControl);
    }
    const udpRelayMode = tuicServer.udp_relay_mode || settings?.udp_relay_mode;
    if (udpRelayMode) {
        params.set('udp_relay_mode', udpRelayMode);
    }
    if (tuicServer.zero_rtt_handshake === true || settings?.zero_rtt_handshake === true) {
        params.set('zero-rtt', '1');
    }

    const queryStr = params.toString();
    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `tuic://${encodeURIComponent(uuid)}:${encodeURIComponent(password)}@${host}:${inbound.port}${queryStr ? `?${queryStr}` : ''}#${tag}`;
}

function buildHysteria1Link({ server, inbound, client, settings, stream, diagnostics, extraBinding = null }: any) {
    const auth = client.auth || client.password || client.auth_str || settings?.auth_str;
    if (!auth) {
        diagnostics.push('missing hysteria auth');
        return null;
    }
    const host = getServerHost(server.url);
    const params = new URLSearchParams();
    params.set('auth', String(auth));
    const tlsSettings = stream?.tlsSettings || {};
    const sni = tlsSettings.serverName || stream?.externalProxy?.[0]?.dest || '';
    if (sni) params.set('peer', sni);
    const alpn = joinCsv(tlsSettings.alpn);
    if (alpn) params.set('alpn', alpn);
    if (tlsSettings.allowInsecure === true || tlsSettings.settings?.allowInsecure === true) {
        params.set('insecure', '1');
    }
    if (settings?.up_mbps) params.set('upmbps', String(settings.up_mbps));
    if (settings?.down_mbps) params.set('downmbps', String(settings.down_mbps));
    if (settings?.obfs && typeof settings.obfs === 'string') {
        params.set('obfsParam', settings.obfs);
    }
    const queryStr = params.toString();
    const tag = encodeURIComponent(getTag(server, inbound, client.email || '', extraBinding));
    return `hysteria://${host}:${inbound.port}${queryStr ? `?${queryStr}` : ''}#${tag}`;
}

function buildClientLink({ server, inbound, client, settings, stream, diagnostics, extraBinding = null }: any) {
    switch ((inbound.protocol || '').toLowerCase()) {
        case 'vmess':
            return buildVmessLink({ server, inbound, client, stream, diagnostics, extraBinding });
        case 'vless':
            return buildVlessLink({ server, inbound, client, stream, diagnostics, extraBinding });
        case 'trojan':
            return buildTrojanLink({ server, inbound, client, stream, diagnostics, extraBinding });
        case 'shadowsocks':
            return buildShadowsocksLink({ server, inbound, client, settings, stream, diagnostics, extraBinding });
        // 3x-ui v3 stores Hysteria2 as `hysteria` (version 2); s-ui distinguishes `hysteria` (v1) vs `hysteria2`.
        case 'hysteria':
            if (Number(settings?.version) === 1 || (server?.panelType === 'sui' && Number(settings?.version) !== 2)) {
                return buildHysteria1Link({ server, inbound, client, settings, stream, diagnostics, extraBinding });
            }
            return buildHysteria2Link({ server, inbound, client, settings, stream, diagnostics, extraBinding });
        case 'hysteria2':
        case 'hy2':
            return buildHysteria2Link({ server, inbound, client, settings, stream, diagnostics, extraBinding });
        case 'tuic':
            return buildTuicLink({ server, inbound, client, settings, stream, diagnostics, extraBinding });
        case 'masque':
            return buildMasqueLink({ server, inbound, client, stream, diagnostics, extraBinding });
        default:
            return null;
    }
}

function parseSubscriptionLinks(rawPayload) {
    const payload = String(rawPayload || '').trim();
    if (!payload) return [];

    const splitLines = (text) => text
        .split(/\r?\n/g)
        .map((line) => line.trim())
        .filter((line) => line && LINK_PATTERN.test(line));

    const directLines = splitLines(payload);
    if (directLines.length > 0) return directLines;

    const compact = payload.replace(/\s+/g, '');
    const normalizedBase64 = compact.replace(/-/g, '+').replace(/_/g, '/');
    const base64Like = normalizedBase64.length >= 16 && /^[A-Za-z0-9+/=]+$/.test(normalizedBase64);
    if (!base64Like) return [];

    try {
        const padding = normalizedBase64.length % 4 === 0
            ? ''
            : '='.repeat(4 - (normalizedBase64.length % 4));
        const decoded = Buffer.from(normalizedBase64 + padding, 'base64').toString('utf8');
        return splitLines(decoded);
    } catch {
        return [];
    }
}

function isNativeLinkAllowedByPolicy(link: string, protocolScopeMode: string = 'all', allowedProtocols: Set<string> = new Set()): boolean {
    const mode = String(protocolScopeMode || 'all').trim().toLowerCase();
    if (mode === 'none') return false;
    if (mode !== 'selected') return true;
    const raw = String(link || '').trim();
    const schemeMatch = raw.match(/^([a-z0-9+.-]+):\/\//i);
    if (!schemeMatch) return false;
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'ss') {
        return allowedProtocols.has('shadowsocks') || allowedProtocols.has('ss');
    }
    if (scheme === 'hy2' || scheme === 'hysteria2' || scheme === 'hysteria') {
        return allowedProtocols.has('hysteria2') || allowedProtocols.has('hy2') || allowedProtocols.has('hysteria');
    }
    if (scheme === 'socks' || scheme === 'socks5') {
        return allowedProtocols.has('socks') || allowedProtocols.has('mixed');
    }
    if (scheme === 'http' || scheme === 'https' || scheme === 'http2') {
        return allowedProtocols.has('http') || allowedProtocols.has('mixed');
    }
    if (scheme === 'naive+https' || scheme === 'naive+quic') {
        return allowedProtocols.has('naive');
    }
    return allowedProtocols.has(scheme);
}

export {
    getServerHost,
    sanitizeNodeLabel,
    buildSafeTag,
    getTag,
    sortInboundsForServer,
    sortServersForSubscription,
    rewriteLinkFragment,
    rewriteNativeLinkLabel,
    selectNativeSubIds,
    setParamIfPresent,
    firstNonEmpty,
    toTrimmedList,
    joinCsv,
    buildXhttpExtra,
    buildVmessLink,
    buildVlessLink,
    buildTrojanLink,
    buildShadowsocksLink,
    buildHysteria2Link,
    buildMasqueLink,
    buildTuicLink,
    buildHysteria1Link,
    buildClientLink,
    parseSubscriptionLinks,
    isNativeLinkAllowedByPolicy,
};
