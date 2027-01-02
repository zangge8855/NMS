import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useServer } from '../../contexts/ServerContext';
import { useOptionalAuth } from '../../contexts/AuthContext';
import { useI18n } from '../../contexts/LanguageContext';
import Header from '../Layout/Header';
import { copyToClipboard, formatDateTime, getErrorMessage } from '../../utils/format';
import toast from 'react-hot-toast';
import api from '../../api/client';
import {
    HiOutlineClipboard,
    HiOutlineArrowPath,
    HiOutlineWrench,
    HiOutlineLockClosed,
    HiOutlineGlobeAlt,
    HiOutlineEye,
    HiOutlineEyeSlash,
    HiOutlinePaperAirplane,
    HiOutlineTrash,
    HiOutlineKey,
    HiOutlineShieldCheck,
    HiOutlineXMark,
} from 'react-icons/hi2';
import EmptyState from '../UI/EmptyState';
import ModalShell from '../UI/ModalShell';
import PageToolbar from '../UI/PageToolbar';
import PageServerSelector from '../UI/PageServerSelector';
import SectionHeader from '../UI/SectionHeader';
import CountryFlag from '../UI/CountryFlag';
import { resolveServerFlag } from '../../utils/accessGeo';
import { isSuiServer, normalizePanelType } from '../../utils/panelType';
import usePageServerTarget from '../../hooks/usePageServerTarget';
import { readSessionSnapshot, writeSessionSnapshot } from '../../utils/sessionSnapshot';
import { handleRovingTabKeyDown } from '../../utils/rovingTabs';

const TOOLS_SNAPSHOT_TTL_MS = 2 * 60_000;
const TOOLS_TABS = ['node', 'ssl', 'ip'] as const;
type ToolsTabId = typeof TOOLS_TABS[number];
const TOOLS_ROVING_TABS = TOOLS_TABS.map((id) => ({ id }));
function normalizeToolsTab(value: unknown): ToolsTabId {
    const raw = String(value || '').trim().toLowerCase();
    return (TOOLS_TABS as readonly string[]).includes(raw) ? (raw as ToolsTabId) : 'node';
}

function buildToolsSnapshotKey(serverId: string | number) {
    return `tools_view_v1:${String(serverId || '').trim()}`;
}

function readToolsSnapshot(serverId: string | number) {
    const normalizedServerId = String(serverId || '').trim();
    if (!normalizedServerId) return null;

    const snapshot = readSessionSnapshot<any>(buildToolsSnapshotKey(normalizedServerId), {
        maxAgeMs: TOOLS_SNAPSHOT_TTL_MS,
        fallback: null,
    });
    if (!snapshot || typeof snapshot !== 'object') return null;

    return {
        tools: Array.isArray(snapshot?.tools) ? snapshot.tools : [],
        results: snapshot?.results && typeof snapshot.results === 'object' ? snapshot.results : {},
    };
}

function formatToolValue(value: any): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'object') return JSON.stringify(value, null, 2);
    return String(value);
}

export interface ToolItem {
    key: string;
    label?: string;
    description?: string;
    uiAction?: string;
    supportedByNms?: boolean;
    available?: boolean;
    path?: string;
    method?: string;
    [key: string]: any;
}

// The capability catalog ships English descriptions; localize the node tools shown in zh-CN.
const TOOL_DESCRIPTIONS_ZH: Record<string, string> = {
    uuid: '通过节点面板生成 VMess / VLESS 使用的 UUID。',
    x25519: '生成 REALITY 传输所需的 X25519 密钥对。',
    mldsa65: '生成 3x-ui 新版节点加密流程使用的 ML-DSA-65 材料。',
    mlkem768: '通过节点面板生成 ML-KEM-768 密钥材料。',
    vlessEnc: '生成节点面板支持的 VLESS 加密参数。',
    echCert: '节点提供辅助接口时生成 ECH 证书，支持自定义 ECH 公共域名。',
    wireguardKeypair: '通过节点面板生成 Curve25519 WireGuard 密钥对。',
    panelUpdateInfo: '维护前查看面板当前版本与最新版本。',
    xrayMetricsState: '查看新版 3x-ui 暴露的运行时指标采集状态。',
    xrayObservatory: '查看新版 3x-ui 暴露的 Observatory 探测结果。',
    realityWatch: '查看 3x-ui v3.12+ REALITY 备用目标自动切换状态。',
    openvpnStatus: '查看 3x-ui v3.13+ OpenVPN 出站运行状态。',
    remoteCertHash: '探测目标服务器并提取 TLS 证书 SHA-256 指纹（3x-ui v3.13+）。',
    scanRealityTarget: '探测候选 REALITY 伪装目标可行性与延迟（3x-ui v3.12+）。',
    sharedNodeRouting: '同步主控共享路由规则至下级面板节点（3x-ui v3.13+）。',
    serverStatus: '获取节点实时系统指标（CPU、内存、流量与核心状态）。',
    xrayVersionGet: '查看当前 Xray 核心版本及可用版本列表。',
    inboundList: '列出节点的 sing-box 入站及其 TLS 配置与客户端。',
    clientList: '可同时挂载到多个入站的面板级客户端。',
    inboundOnlines: '当前正在产生流量的客户端与入站。',
    tlsProfiles: 's-ui 中保存的可复用 TLS、ACME 与 REALITY 配置。',
    realityKeypair: '在节点上通过 sing-box 生成 REALITY 密钥对。',
    routeRules: 's-ui v1.7+ 独立管理的 sing-box 路由规则对象。',
    dnsServers: 's-ui v1.7+ 独立管理的 sing-box DNS 服务器对象。',
    dnsRules: 's-ui v1.7+ 独立管理的 sing-box DNS 规则对象。',
};

function normalizeLookupInput(rawInput: string): string {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) return '';
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(trimmed)) {
        try {
            return new URL(trimmed).hostname.replace(/^\[(.*)\]$/, '$1');
        } catch {
            return trimmed;
        }
    }
    if (trimmed.startsWith('[')) {
        return trimmed.replace(/^\[([^\]]+)\](?::\d{1,5})?$/, '$1');
    }
    const colonCount = (trimmed.match(/:/g) || []).length;
    if (colonCount === 1) {
        return trimmed.replace(/:\d{1,5}$/, '');
    }
    return trimmed;
}

export interface ManagedCertificate {
    id: string;
    domain: string;
    sans?: string[];
    provider: string;
    acmeDirectoryUrl?: string;
    challengeType: string;
    email?: string;
    status: 'valid' | 'expiring_soon' | 'expired' | 'pending' | 'error' | string;
    issuedAt?: string | null;
    expiresAt?: string | null;
    certificate?: string;
    hasPrivateKey?: boolean;
    assignedServerIds?: string[];
    lastError?: string | null;
    lastDispatchAt?: string | null;
}

const INSPECT_TOOL_KEYS = new Set([
    'panelUpdateInfo',
    'xrayMetricsState',
    'xrayObservatory',
    'realityWatch',
    'openvpnStatus',
    'serverStatus',
    'xrayVersionGet',
    'inboundList',
    'clientList',
    'inboundOnlines',
    'tlsProfiles',
    'routeRules',
    'dnsServers',
    'dnsRules',
]);

function getToolActionLabel(toolKey: string, locale: string, fallback: string): string {
    if (toolKey === 'panelUpdateInfo') {
        return locale === 'en-US' ? 'Check Update' : '检查更新';
    }
    if (INSPECT_TOOL_KEYS.has(toolKey)) {
        return locale === 'en-US' ? 'Fetch' : '获取';
    }
    return fallback;
}

export default function Tools() {
    const { activeServerId, servers = [], panelApi } = useServer();
    const auth = useOptionalAuth();
    const { locale, t } = useI18n();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const [activeTab, setActiveTabState] = useState<ToolsTabId>(() => normalizeToolsTab(searchParams.get('tab')));
    const setActiveTab = useCallback((nextTab: ToolsTabId) => {
        const normalized = normalizeToolsTab(nextTab);
        setActiveTabState(normalized);
        setSearchParams((prev) => {
            const next = new URLSearchParams(prev);
            if (normalized === 'node') {
                next.delete('tab');
            } else {
                next.set('tab', normalized);
            }
            return next;
        }, { replace: true });
    }, [setSearchParams]);
    useEffect(() => {
        const fromUrl = normalizeToolsTab(searchParams.get('tab'));
        setActiveTabState((prev) => (prev === fromUrl ? prev : fromUrl));
    }, [searchParams]);
    const canManageCertificates = !auth?.user || auth.user.role === 'admin' || auth.user.role === 'operator';

    // Page Server Selection Target
    const {
        serverList,
        hasServers,
        targetServerId,
        hasTargetServer,
        isUsingPageServer,
        draftServerId,
        setDraftServerId,
        setPageTargetServerId,
        commitDraftServer,
    } = usePageServerTarget({ activeServerId, servers });
    const cachedState = hasTargetServer ? readToolsSnapshot(targetServerId) : null;
    const toolsCatalogRequestIdRef = useRef(0);
    const toolExecutionRequestIdRef = useRef<Record<string, number>>({});
    const [results, setResults] = useState<Record<string, string>>(() => cachedState?.results || {});
    const [loading, setLoading] = useState<Record<string, boolean>>({});
    const [catalogLoading, setCatalogLoading] = useState(() => hasTargetServer && cachedState == null);
    const [tools, setTools] = useState<ToolItem[]>(() => cachedState?.tools || []);
    const [echPublicName, setEchPublicName] = useState('');

    // SSL Assistant States
    const [sslDomain, setSslDomain] = useState('');
    const [sslSans, setSslSans] = useState('');
    const [sslProvider, setSslProvider] = useState<'selfsigned' | 'letsencrypt' | 'letsencrypt-staging' | 'zerossl' | 'custom'>('letsencrypt');
    const [sslKeyType, setSslKeyType] = useState<'rsa2048' | 'ecdsa-p256'>('ecdsa-p256');
    const [sslChallengeType, setSslChallengeType] = useState<'dns-cloudflare' | 'dns-aliyun' | 'dns-tencent' | 'http' | 'manual'>('dns-cloudflare');
    const [sslAcmeDirectoryUrl, setSslAcmeDirectoryUrl] = useState('');
    const [sslEabKid, setSslEabKid] = useState('');
    const [sslEabHmacKey, setSslEabHmacKey] = useState('');
    const [sslDnsAccessKeyId, setSslDnsAccessKeyId] = useState('');
    const [sslDnsAccessKeySecret, setSslDnsAccessKeySecret] = useState('');
    const [sslCustomCertPem, setSslCustomCertPem] = useState('');
    const [sslCustomKeyPem, setSslCustomKeyPem] = useState('');
    const [sslTargetServerIds, setSslTargetServerIds] = useState<string[]>([]);
    const [cfEmail, setCfEmail] = useState('');
    const [cfToken, setCfToken] = useState('');
    const [showCfToken, setShowCfToken] = useState(false);
    const [sslCertPath, setSslCertPath] = useState('/root/cert/cert.crt');
    const [sslKeyPath, setSslKeyPath] = useState('/root/cert/private.key');
    const [certificates, setCertificates] = useState<ManagedCertificate[]>([]);
    const [certsLoading, setCertsLoading] = useState(false);
    const [issuingCert, setIssuingCert] = useState(false);
    const [certActionBusy, setCertActionBusy] = useState<Record<string, boolean>>({});
    const [deleteConfirmCert, setDeleteConfirmCert] = useState<ManagedCertificate | null>(null);

    // IP Diagnostics States
    const [queryIp, setQueryIp] = useState('');
    const [ipResult, setIpResult] = useState<any>(null);
    const [ipLoading, setIpLoading] = useState(false);

    const isMountedRef = useRef(true);
    const ipLookupRequestIdRef = useRef(0);
    const activeTabRef = useRef(activeTab);
    activeTabRef.current = activeTab;
    const hasTargetServerRef = useRef(hasTargetServer);
    hasTargetServerRef.current = hasTargetServer;

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            toolsCatalogRequestIdRef.current += 1;
            ipLookupRequestIdRef.current += 1;
        };
    }, []);

    const copy = useMemo(() => (
        locale === 'en-US'
            ? {
                tabs: {
                    nodeTools: 'Node Panel Tools',
                    sslAssistant: 'SSL & ACME Assistant',
                    ipDiagnostics: 'IP & Geo Diagnostics',
                },
                catalogLoadFailed: 'Failed to load node tools',
                selectServerFirst: 'Select a server first',
                selectServerHint: 'Node tools only run against a single server. Choose a node to continue.',
                confirmServerTitle: 'Confirm target node',
                confirmServerHint: 'A node is preselected. Open it to load the available tools.',
                noServersHint: 'Add a server before running node tools.',
                goToServers: 'Open Servers',
                serverSelectorLabel: 'Target node',
                serverPlaceholder: 'Select node',
                openSelectedServer: 'Open Node',
                executeFailed: 'Run failed',
                copied: 'Copied to clipboard',
                toolbarTitle: 'Node Tooling',
                toolbarSubtitle: 'Run helper endpoints exposed by the current node and copy the result when needed.',
                refresh: 'Refresh',
                executable: 'Available',
                unavailable: 'Unavailable',
                currentTool: 'Current node tool',
                generate: 'Run',
                copy: 'Copy',
                meta: 'Available {enabled} / {total}',
                emptyTitle: 'No node tools available',
                emptySubtitle: 'Refresh once first. If it is still empty, check whether the node panel exposes any tool endpoints.',
                refreshCatalog: 'Refresh Tool Catalog',
                ssl: {
                    title: 'Cloudflare ACME Certificate Script',
                    subtitle: 'Generate acme.sh wildcard TLS certificate scripts using Cloudflare DNS API for 3x-ui nodes.',
                    domainLabel: 'Domain Name (Root or Subdomain)',
                    domainPlaceholder: 'e.g. node.yourdomain.com or *.yourdomain.com',
                    emailLabel: 'Cloudflare Account Email (Optional)',
                    emailPlaceholder: 'e.g. your-cloudflare-account@example.com',
                    tokenLabel: 'Cloudflare API Token / Global Key',
                    tokenPlaceholder: 'Enter Cloudflare DNS API Token',
                    certPathLabel: 'Target Certificate Path on Node',
                    keyPathLabel: 'Target Private Key Path on Node',
                    scriptTitle: 'Shell Script',
                    copyScript: 'Copy ACME Script',
                    pathTip: 'Copy the certificate path and fill into your 3x-ui / Xray Inbound TLS configuration.',
                    managedTitle: 'Managed TLS & ACME Certificates',
                    managedSubtitle: 'Issue real X.509 v3 / RFC 8555 ACME v2 certificates and push inline PEM to matching 3x-ui TLS inbounds.',
                    sansLabel: 'SAN Domains / IPs (Optional, IPv6 supported)',
                    sansPlaceholder: 'e.g. *.example.com, 2001:db8::1',
                    providerLabel: 'Issuer / CA',
                    challengeLabel: 'Challenge Method',
                    directoryLabel: 'Custom ACME Directory URL',
                    directoryPlaceholder: 'https://acme.example.com/directory',
                    targetNodesLabel: 'Bind Nodes for TLS Push (Optional)',
                    issueButton: 'Issue Certificate',
                    issuing: 'Issuing...',
                    refreshCerts: 'Refresh List',
                    noCerts: 'No managed certificates yet',
                    noCertsHint: 'Enter a domain or IP above to issue a real X.509 / ACME certificate.',
                    copyCert: 'Copy Cert PEM',
                    copyKey: 'Copy Key PEM',
                    renew: 'Renew',
                    dispatch: 'Push to Nodes',
                    deleteCert: 'Delete',
                    expiresAtLabel: 'Expires',
                    lastErrorLabel: 'Last error',
                    domainRequired: 'Please enter a domain or IP first',
                    issueSuccess: 'Certificate issued',
                    issueWarning: 'Certificate saved with issuance warning',
                    issueFailed: 'Failed to issue certificate',
                    renewSuccess: 'Certificate renewed',
                    renewFailed: 'Failed to renew certificate',
                    dispatchSuccess: 'Pushed certificate to {servers} ({inbounds} inbound(s) updated)',
                    dispatchPartial: 'Dispatched: {ok}; Failed: {failed}',
                    dispatchFailed: 'Failed to dispatch certificate',
                    selectDispatchServer: 'Select or bind at least one node first',
                    deleteSuccess: 'Certificate deleted',
                    deleteFailed: 'Failed to delete certificate',
                    deleteConfirmTitle: 'Delete Certificate',
                    deleteConfirmMessage: 'Are you sure you want to delete certificate "{domain}"? This action cannot be undone.',
                    cancel: 'Cancel',
                    confirmDelete: 'Delete',
                    statusValid: 'Valid',
                    statusExpiringSoon: 'Expiring soon',
                    statusExpired: 'Expired',
                    statusPending: 'Pending',
                    statusError: 'Error',
                },
                ip: {
                    unknownCountry: 'Unknown',
                    lookupFailed: 'Lookup failed',
                    title: 'IP Geolocation & Routing Diagnostics',
                    subtitle: 'Inspect network ASN, location, carrier ISP, and reachability for any IP or server hostname.',
                    inputPlaceholder: 'Enter IP address or hostname (e.g. 1.1.1.1 or google.com)',
                    lookup: 'Query',
                    querying: 'Querying...',
                    ipLabel: 'IP Address',
                    locationLabel: 'Location & Country',
                    carrierLabel: 'Carrier / ISP',
                    asnLabel: 'ASN & Organization',
                    bogonLabel: 'Bogon / Private IP',
                }
            }
            : {
                tabs: {
                    nodeTools: '节点原生工具',
                    sslAssistant: 'SSL & ACME 证书助手',
                    ipDiagnostics: 'IP 归属地与网络诊断',
                },
                catalogLoadFailed: '加载节点工具失败',
                selectServerFirst: '请先选择一台服务器',
                selectServerHint: '节点工具仅支持单节点执行，选择一个节点后继续。',
                confirmServerTitle: '确认目标节点',
                confirmServerHint: '已预选节点，点击打开节点后加载可用工具。',
                noServersHint: '请先添加服务器，再运行节点工具。',
                goToServers: '前往服务器管理',
                serverSelectorLabel: '目标节点',
                serverPlaceholder: '选择节点',
                openSelectedServer: '打开节点',
                executeFailed: '执行失败',
                copied: '已复制到剪贴板',
                toolbarTitle: '节点工具集',
                toolbarSubtitle: '执行当前节点暴露的辅助工具接口，并支持直接复制结果。',
                refresh: '刷新',
                executable: '可执行',
                unavailable: '不可用',
                currentTool: '当前节点工具',
                generate: '生成',
                copy: '复制',
                meta: '可执行 {enabled} / {total}',
                emptyTitle: '暂无可用节点工具',
                emptySubtitle: '可以先刷新一次；如果仍为空，请检查节点面板是否暴露工具接口。',
                refreshCatalog: '刷新工具目录',
                ssl: {
                    title: 'Cloudflare ACME 证书签发脚本',
                    subtitle: '生成基于 acme.sh 与 Cloudflare DNS API 的通配符证书申请及配置脚本。',
                    domainLabel: '申请域名（支持通配符）',
                    domainPlaceholder: '例如 node.example.com 或 *.example.com',
                    emailLabel: 'Cloudflare 账号邮箱（可选）',
                    emailPlaceholder: '例如 your-cloudflare-account@example.com',
                    tokenLabel: 'Cloudflare DNS API Token',
                    tokenPlaceholder: '输入 Cloudflare API Token',
                    certPathLabel: '节点目标公钥路径（Public Cert）',
                    keyPathLabel: '节点目标私钥路径（Private Key）',
                    scriptTitle: 'Shell 脚本',
                    copyScript: '复制 ACME 脚本',
                    pathTip: '申请成功后，请将公钥与私钥路径直接填写入站节点的 TLS 证书路径中。',
                    managedTitle: '托管 TLS & ACME 证书签发与下发',
                    managedSubtitle: '在控制台直接签发标准 X.509 v3 / RFC 8555 ACME v2 证书，并将内联 PEM 下发到匹配的 3x-ui TLS 入站。',
                    sansLabel: '附加 SAN 域名/IP（可选，支持 IPv6）',
                    sansPlaceholder: '例如 *.example.com, 2001:db8::1',
                    providerLabel: '签发机构 (CA)',
                    challengeLabel: '验证方式',
                    directoryLabel: '自定义 ACME Directory URL',
                    directoryPlaceholder: 'https://acme.example.com/directory',
                    targetNodesLabel: '绑定自动下发节点（可选）',
                    issueButton: '签发托管证书',
                    issuing: '签发中...',
                    refreshCerts: '刷新证书',
                    noCerts: '暂无托管证书',
                    noCertsHint: '在上方填写域名/IP 与签发参数即可直接生成并管理 TLS 证书。',
                    copyCert: '复制证书 PEM',
                    copyKey: '复制私钥 PEM',
                    renew: '续期',
                    dispatch: '下发至节点',
                    deleteCert: '删除',
                    expiresAtLabel: '到期时间',
                    lastErrorLabel: '最近错误',
                    domainRequired: '请先输入主域名或 IP',
                    issueSuccess: '证书已签发',
                    issueWarning: '证书记录已创建，但签发存在警告',
                    issueFailed: '签发证书失败',
                    renewSuccess: '证书已续期',
                    renewFailed: '证书续期失败',
                    dispatchSuccess: '已下发至 {servers}（更新 {inbounds} 个 TLS 入站）',
                    dispatchPartial: '成功: {ok}；失败: {failed}',
                    dispatchFailed: '下发证书失败',
                    selectDispatchServer: '请先在上方或节点选择器中选择目标节点',
                    deleteSuccess: '证书已删除',
                    deleteFailed: '删除证书失败',
                    deleteConfirmTitle: '删除证书',
                    deleteConfirmMessage: '确定要删除证书 "{domain}" 吗？此操作不可撤销。',
                    cancel: '取消',
                    confirmDelete: '确认删除',
                    statusValid: '有效',
                    statusExpiringSoon: '即将过期',
                    statusExpired: '已过期',
                    statusPending: '待签发',
                    statusError: '异常',
                },
                ip: {
                    unknownCountry: '未知',
                    lookupFailed: '查询失败',
                    title: 'IP 归属地与网络路由快速诊断',
                    subtitle: '查询任意 IP 或主机名的地理位置、ASN 机构、运营商网络及连通性。',
                    inputPlaceholder: '输入 IP 地址或主机名（例如 1.1.1.1 或 google.com）',
                    lookup: '诊断查询',
                    querying: '查询中...',
                    ipLabel: 'IP 地址',
                    locationLabel: '地理位置与国家',
                    carrierLabel: '网络运营商',
                    asnLabel: 'ASN 归属组织',
                    bogonLabel: '私有/保留地址',
                }
            }
    ), [locale]);

    const hydratedToolsServerIdRef = useRef('');
    const fetchCatalog = async (options: { preserveCurrent?: boolean } = {}) => {
        if (!hasTargetServer) {
            toolsCatalogRequestIdRef.current += 1;
            hydratedToolsServerIdRef.current = '';
            setTools([]);
            return;
        }
        const requestServerId = targetServerId;
        const preserveCurrent = options.preserveCurrent === true;
        const requestId = toolsCatalogRequestIdRef.current + 1;
        toolsCatalogRequestIdRef.current = requestId;
        if (!preserveCurrent) {
            setCatalogLoading(true);
        }
        try {
            const res = await api.get(`/capabilities/${requestServerId}`);
            if (!isMountedRef.current || requestId !== toolsCatalogRequestIdRef.current) return;
            const entries = Object.values<any>(res.data?.obj?.tools || {})
                .filter((item) => item.uiAction === 'node_console' || item.uiAction === 'node_tools')
                .filter((item) => item.supportedByNms === true)
                // Unprobed entries are console actions (restart core, import DB, install Xray…)
                // that must not sit behind a one-click "generate" button.
                .filter((item) => item.source !== 'unprobed' && !String(item.path || '').includes('/:'));
            hydratedToolsServerIdRef.current = requestServerId;
            setTools(entries);
        } catch (error) {
            if (!isMountedRef.current || requestId !== toolsCatalogRequestIdRef.current) return;
            const msg = getErrorMessage(error, copy.catalogLoadFailed, locale);
            toast.error(msg);
            if (!preserveCurrent) {
                setTools([]);
            }
        } finally {
            if (isMountedRef.current && requestId === toolsCatalogRequestIdRef.current) {
                setCatalogLoading(false);
            }
        }
    };
    const fetchCatalogRef = useRef(fetchCatalog);
    fetchCatalogRef.current = fetchCatalog;

    useEffect(() => {
        if (!hasTargetServer) {
            toolsCatalogRequestIdRef.current += 1;
            hydratedToolsServerIdRef.current = '';
            toolExecutionRequestIdRef.current = {};
            setResults({});
            setTools([]);
            setCatalogLoading(false);
            return;
        }
        hydratedToolsServerIdRef.current = '';
        toolExecutionRequestIdRef.current = {};
        const snapshot = readToolsSnapshot(targetServerId);
        setResults(snapshot?.results || {});
        setTools(snapshot?.tools || []);
        setCatalogLoading(snapshot == null);
        fetchCatalogRef.current({ preserveCurrent: snapshot != null });
    }, [targetServerId, hasTargetServer]);

    useEffect(() => {
        if (!hasTargetServer || hydratedToolsServerIdRef.current !== targetServerId) return;
        writeSessionSnapshot(buildToolsSnapshotKey(targetServerId), {
            tools,
            results,
        });
    }, [hasTargetServer, results, targetServerId, tools]);

    const enabledTools = useMemo(
        () => tools.filter((item) => item.available !== false),
        [tools]
    );
    const toolbarMeta = copy.meta
        .replace('{enabled}', String(enabledTools.length))
        .replace('{total}', String(tools.length));
    const hasDraftServer = hasServers && Boolean(draftServerId);

    const handleGenerate = async (tool: ToolItem) => {
        if (!hasTargetServer) {
            toast.error(copy.selectServerFirst);
            return;
        }
        const requestId = (toolExecutionRequestIdRef.current[tool.key] || 0) + 1;
        toolExecutionRequestIdRef.current[tool.key] = requestId;
        setLoading((prev) => ({ ...prev, [tool.key]: true }));
        try {
            const method = tool.method || 'get';
            const body = tool.key === 'echCert' && echPublicName.trim()
                ? { sni: echPublicName.trim() }
                : undefined;
            const res = targetServerId === activeServerId && typeof panelApi === 'function'
                ? (body !== undefined ? await panelApi(method, tool.path, body) : await panelApi(method, tool.path))
                : await api({ method, url: `/panel/${encodeURIComponent(targetServerId)}${tool.path}`, ...(body !== undefined ? { data: body } : {}) });
            if (!isMountedRef.current || requestId !== toolExecutionRequestIdRef.current[tool.key]) return;
            setResults((prev) => ({
                ...prev,
                [tool.key]: formatToolValue(res.data?.obj),
            }));
        } catch (error) {
            if (!isMountedRef.current || requestId !== toolExecutionRequestIdRef.current[tool.key]) return;
            toast.error(getErrorMessage(error, copy.executeFailed, locale));
        }
        if (isMountedRef.current && requestId === toolExecutionRequestIdRef.current[tool.key]) {
            setLoading((prev) => ({ ...prev, [tool.key]: false }));
        }
    };

    const handleCopy = async (text: string) => {
        const copied = await copyToClipboard(text);
        if (copied) {
            toast.success(copy.copied);
        } else {
            toast.error(t('comp.common.copyFailed'));
        }
    };

    const fetchCertificatesRequestIdRef = useRef(0);
    const fetchCertificates = useCallback(async () => {
        if (typeof api.get !== 'function') return;
        const requestId = fetchCertificatesRequestIdRef.current + 1;
        fetchCertificatesRequestIdRef.current = requestId;
        setCertsLoading(true);
        try {
            const res = await api.get('/certificates');
            if (!isMountedRef.current || requestId !== fetchCertificatesRequestIdRef.current) return;
            const list = Array.isArray(res?.data?.obj) ? res.data.obj : [];
            setCertificates(list);
        } catch (error) {
            if (!isMountedRef.current || requestId !== fetchCertificatesRequestIdRef.current) return;
            toast.error(getErrorMessage(error, copy.catalogLoadFailed, locale));
        } finally {
            if (isMountedRef.current && requestId === fetchCertificatesRequestIdRef.current) {
                setCertsLoading(false);
            }
        }
    }, [copy.catalogLoadFailed, locale]);
    const fetchCertificatesRef = useRef(fetchCertificates);
    fetchCertificatesRef.current = fetchCertificates;

    useEffect(() => {
        const handlePageRefresh = (event: Event) => {
            event.preventDefault();
            if (hasTargetServerRef.current) {
                fetchCatalogRef.current({ preserveCurrent: true });
            }
            if (activeTabRef.current === 'ssl') {
                fetchCertificatesRef.current();
            }
        };
        window.addEventListener('nms:page-refresh', handlePageRefresh);
        return () => window.removeEventListener('nms:page-refresh', handlePageRefresh);
    }, []);

    useEffect(() => {
        if (activeTab === 'ssl') {
            fetchCertificates();
        }
    }, [activeTab, fetchCertificates]);

    const toggleSslTargetServer = (serverId: string) => {
        setSslTargetServerIds((prev) =>
            prev.includes(serverId) ? prev.filter((id) => id !== serverId) : [...prev, serverId]
        );
    };

    const handleIssueCertificate = async () => {
        const domain = sslDomain.trim();
        if (!domain) {
            toast.error(copy.ssl.domainRequired);
            return;
        }
        const sans = sslSans
            .split(/[,\s]+/)
            .map((item) => item.trim())
            .filter(Boolean);
        setIssuingCert(true);
        try {
            const isCustomPemUpload = sslProvider === 'custom' && (sslCustomCertPem.trim() || sslCustomKeyPem.trim());
            const res = await api.post('/certificates', {
                domain,
                sans,
                provider: sslProvider,
                keyType: sslKeyType,
                challengeType: sslProvider === 'selfsigned' || isCustomPemUpload ? 'manual' : sslChallengeType,
                acmeDirectoryUrl: sslProvider === 'custom' && !isCustomPemUpload ? sslAcmeDirectoryUrl.trim() : undefined,
                eabKid: sslProvider === 'zerossl' ? (sslEabKid.trim() || undefined) : undefined,
                eabHmacKey: sslProvider === 'zerossl' ? (sslEabHmacKey.trim() || undefined) : undefined,
                cfApiToken: sslChallengeType === 'dns-cloudflare' ? (cfToken.trim() || undefined) : undefined,
                dnsAccessKeyId: (sslChallengeType === 'dns-aliyun' || sslChallengeType === 'dns-tencent')
                    ? (sslDnsAccessKeyId.trim() || undefined)
                    : undefined,
                dnsAccessKeySecret: (sslChallengeType === 'dns-aliyun' || sslChallengeType === 'dns-tencent')
                    ? (sslDnsAccessKeySecret.trim() || undefined)
                    : undefined,
                certificate: isCustomPemUpload ? sslCustomCertPem.trim() : undefined,
                privateKey: isCustomPemUpload ? sslCustomKeyPem.trim() : undefined,
                email: cfEmail.trim() || undefined,
                assignedServerIds: sslTargetServerIds,
            });
            if (!isMountedRef.current) return;
            if (res?.data?.warning) {
                toast(res.data.warning);
            } else {
                toast.success(copy.ssl.issueSuccess);
            }
            await fetchCertificates();
        } catch (error) {
            if (!isMountedRef.current) return;
            toast.error(getErrorMessage(error, copy.ssl.issueFailed, locale));
        } finally {
            if (isMountedRef.current) {
                setIssuingCert(false);
            }
        }
    };

    const handleRenewCertificate = async (certId: string) => {
        setCertActionBusy((prev) => ({ ...prev, [`renew:${certId}`]: true }));
        try {
            await api.post(`/certificates/${encodeURIComponent(certId)}/renew`);
            if (!isMountedRef.current) return;
            toast.success(copy.ssl.renewSuccess);
            await fetchCertificates();
        } catch (error) {
            if (!isMountedRef.current) return;
            toast.error(getErrorMessage(error, copy.ssl.renewFailed, locale));
        } finally {
            if (isMountedRef.current) {
                setCertActionBusy((prev) => ({ ...prev, [`renew:${certId}`]: false }));
            }
        }
    };

    const handleCopyPrivateKey = async (certId: string) => {
        setCertActionBusy((prev) => ({ ...prev, [`key:${certId}`]: true }));
        try {
            const res = await api.get(`/certificates/${encodeURIComponent(certId)}?includeSecrets=true`);
            if (!isMountedRef.current) return;
            const privateKey = String(res?.data?.obj?.privateKey || '').trim();
            if (!privateKey) {
                toast.error(copy.ssl.issueFailed);
                return;
            }
            const copied = await copyToClipboard(privateKey);
            if (copied) {
                toast.success(copy.copied);
            } else {
                toast.error(t('comp.common.copyFailed'));
            }
        } catch (error) {
            if (!isMountedRef.current) return;
            toast.error(getErrorMessage(error, copy.executeFailed, locale));
        } finally {
            if (isMountedRef.current) {
                setCertActionBusy((prev) => ({ ...prev, [`key:${certId}`]: false }));
            }
        }
    };

    const handleDispatchCertificate = async (cert: ManagedCertificate) => {
        const candidateIds = sslTargetServerIds.length > 0
            ? sslTargetServerIds
            : (Array.isArray(cert.assignedServerIds) && cert.assignedServerIds.length > 0
                ? cert.assignedServerIds
                : (hasTargetServer ? [String(targetServerId)] : []));
        if (candidateIds.length === 0) {
            toast.error(copy.ssl.selectDispatchServer);
            return;
        }
        setCertActionBusy((prev) => ({ ...prev, [`dispatch:${cert.id}`]: true }));
        try {
            const res = await api.post(`/certificates/${encodeURIComponent(cert.id)}/dispatch`, {
                serverIds: candidateIds,
            });
            if (!isMountedRef.current) return;
            const obj = res?.data?.obj || {};
            const dispatched = Array.isArray(obj.dispatchedServers) ? obj.dispatchedServers : [];
            const failed = Array.isArray(obj.failedServers) ? obj.failedServers : [];
            const updatedInbounds = Number(obj.updatedInboundCount || 0);
            if (failed.length > 0) {
                toast.error(
                    copy.ssl.dispatchPartial
                        .replace('{ok}', dispatched.join(', ') || '—')
                        .replace('{failed}', failed.join(', '))
                );
            } else {
                toast.success(
                    copy.ssl.dispatchSuccess
                        .replace('{servers}', dispatched.join(', ') || String(candidateIds.length))
                        .replace('{inbounds}', String(updatedInbounds))
                );
            }
            await fetchCertificates();
        } catch (error) {
            if (!isMountedRef.current) return;
            toast.error(getErrorMessage(error, copy.ssl.dispatchFailed, locale));
        } finally {
            if (isMountedRef.current) {
                setCertActionBusy((prev) => ({ ...prev, [`dispatch:${cert.id}`]: false }));
            }
        }
    };

    const confirmDeleteCertificate = async () => {
        const target = deleteConfirmCert;
        if (!target) return;
        const certId = target.id;
        setCertActionBusy((prev) => ({ ...prev, [`delete:${certId}`]: true }));
        try {
            await api.delete(`/certificates/${encodeURIComponent(certId)}`);
            if (!isMountedRef.current) return;
            toast.success(copy.ssl.deleteSuccess);
            setCertificates((prev) => prev.filter((item) => item.id !== certId));
            setDeleteConfirmCert(null);
        } catch (error) {
            if (!isMountedRef.current) return;
            toast.error(getErrorMessage(error, copy.ssl.deleteFailed, locale));
        } finally {
            if (isMountedRef.current) {
                setCertActionBusy((prev) => ({ ...prev, [`delete:${certId}`]: false }));
            }
        }
    };

    const getCertStatusMeta = (status: string) => {
        switch (status) {
            case 'valid':
                return { cls: 'badge-success', label: copy.ssl.statusValid };
            case 'expiring_soon':
                return { cls: 'badge-warning', label: copy.ssl.statusExpiringSoon };
            case 'expired':
                return { cls: 'badge-danger', label: copy.ssl.statusExpired };
            case 'error':
                return { cls: 'badge-danger', label: copy.ssl.statusError };
            default:
                return { cls: 'badge-neutral', label: copy.ssl.statusPending };
        }
    };

    // Generated ACME script
    const generatedAcmeScript = useMemo(() => {
        const domain = sslDomain.trim() || 'yourdomain.com';
        const isWildcard = domain.startsWith('*.');
        const cleanDomain = domain.replace(/^\*\./, '');
        const domainsParam = isWildcard ? `-d ${cleanDomain} -d *.${cleanDomain}` : `-d ${domain}`;
        const keyPath = sslKeyPath.trim() || '/root/cert/private.key';
        const certPath = sslCertPath.trim() || '/root/cert/cert.crt';

        const lines = [
            '# ==========================================',
            '# NMS 3X-UI / S-UI Cloudflare ACME Automated Cert Issue',
            '# ==========================================',
            `mkdir -p "$(dirname "${certPath}")" "$(dirname "${keyPath}")"`,
            `curl https://get.acme.sh | sh -s email=${cfEmail.trim() || 'admin@example.com'}`,
            'source ~/.bashrc',
            '',
            `export CF_Token="${cfToken.trim() || 'YOUR_CLOUDFLARE_API_TOKEN'}"`,
        ];
        if (cfEmail.trim()) {
            lines.push(`export CF_Email="${cfEmail.trim()}"`);
        }
        lines.push(
            '',
            '~/.acme.sh/acme.sh --set-default-ca --server letsencrypt',
            `~/.acme.sh/acme.sh --issue --dns dns_cf ${domainsParam} --force`,
            '',
            `~/.acme.sh/acme.sh --install-cert ${domainsParam} \\`,
            `  --key-file "${keyPath}" \\`,
            `  --fullchain-file "${certPath}" \\`,
            '  --reloadcmd "x-ui restart || systemctl restart x-ui || systemctl restart s-ui"',
            '',
            '~/.acme.sh/acme.sh --upgrade --auto-upgrade',
            ''
        );
        return lines.join('\n');
    }, [cfEmail, cfToken, sslCertPath, sslDomain, sslKeyPath]);

    // Handle IP Lookup
    const handleIpLookup = async () => {
        const rawTarget = queryIp.trim();
        if (!rawTarget) return;
        const target = normalizeLookupInput(rawTarget);
        const requestId = ipLookupRequestIdRef.current + 1;
        ipLookupRequestIdRef.current = requestId;
        setIpLoading(true);
        try {
            let res: any = null;
            try {
                res = await fetch(`https://ipwho.is/${encodeURIComponent(target)}`, { signal: AbortSignal.timeout(4000) })
                    .then((r) => r.json());
            } catch {
                res = null;
            }
            if (!isMountedRef.current || requestId !== ipLookupRequestIdRef.current) return;

            if (res && res.success !== false) {
                setIpResult({
                    ip: res.ip || target,
                    country: res.country || '—',
                    countryCode: res.country_code,
                    flag: res.flag?.emoji || '🌐',
                    region: res.region || '—',
                    city: res.city || '—',
                    isp: res.connection?.isp || res.connection?.org || '—',
                    asn: res.connection?.asn ? `AS${res.connection.asn} (${res.connection.org || ''})` : '—',
                    isBogon: res.is_bogon === true,
                });
                return;
            }

            // Fallback to backend NMS resolver
            const backendRes = await api.post('/audit/ip-lookup', { ip: target }).catch(() => null);
            if (!isMountedRef.current || requestId !== ipLookupRequestIdRef.current) return;
            if (backendRes?.data?.success && backendRes.data?.obj) {
                const obj = backendRes.data.obj;
                setIpResult({
                    ip: obj.ip || target,
                    country: obj.ipLocation || copy.ip.unknownCountry || '未知',
                    flag: '🌐',
                    region: '—',
                    city: '—',
                    isp: obj.ipCarrier || '—',
                    asn: '—',
                    isBogon: false,
                });
                return;
            }

            setIpResult({
                ip: target,
                country: copy.ip.unknownCountry || '未知',
                flag: '🌐',
                region: '—',
                city: '—',
                isp: '—',
                asn: '—',
                isBogon: false,
            });
        } catch {
            if (!isMountedRef.current || requestId !== ipLookupRequestIdRef.current) return;
            setIpResult({
                ip: target,
                country: copy.ip.lookupFailed || '查询失败',
                flag: '',
                region: '—',
                city: '—',
                isp: '—',
                asn: '—',
                isBogon: false,
            });
        } finally {
            if (isMountedRef.current && requestId === ipLookupRequestIdRef.current) {
                setIpLoading(false);
            }
        }
    };

    return (
        <>
            <Header title={t('pages.tools.title')} />
            <div className="page-content page-content--wide page-enter tools-page">
                {/* Sub-nav Tabs */}
                <div
                    className="tools-mode-tabs"
                    role="tablist"
                    aria-label={t('pages.tools.title')}
                    onKeyDown={(e) => handleRovingTabKeyDown(e, TOOLS_ROVING_TABS, activeTab, (id) => setActiveTab(id as ToolsTabId))}
                >
                    <button
                        type="button"
                        role="tab"
                        id="tools-tab-node"
                        className={`tools-mode-tab${activeTab === 'node' ? ' is-active' : ''}`}
                        aria-selected={activeTab === 'node'}
                        tabIndex={activeTab === 'node' ? 0 : -1}
                        onClick={() => setActiveTab('node')}
                    >
                        <HiOutlineWrench /> {copy.tabs.nodeTools}
                    </button>
                    <button
                        type="button"
                        role="tab"
                        id="tools-tab-ssl"
                        className={`tools-mode-tab${activeTab === 'ssl' ? ' is-active' : ''}`}
                        aria-selected={activeTab === 'ssl'}
                        tabIndex={activeTab === 'ssl' ? 0 : -1}
                        onClick={() => setActiveTab('ssl')}
                    >
                        <HiOutlineLockClosed /> {copy.tabs.sslAssistant}
                    </button>
                    <button
                        type="button"
                        role="tab"
                        id="tools-tab-ip"
                        className={`tools-mode-tab${activeTab === 'ip' ? ' is-active' : ''}`}
                        aria-selected={activeTab === 'ip'}
                        tabIndex={activeTab === 'ip' ? 0 : -1}
                        onClick={() => setActiveTab('ip')}
                    >
                        <HiOutlineGlobeAlt /> {copy.tabs.ipDiagnostics}
                    </button>
                </div>

                {activeTab === 'node' && (
                    <>
                        {!hasTargetServer ? (
                            <EmptyState
                                title={hasDraftServer ? copy.confirmServerTitle : copy.selectServerFirst}
                                subtitle={hasServers ? (hasDraftServer ? copy.confirmServerHint : copy.selectServerHint) : copy.noServersHint}
                                icon={<HiOutlineWrench className="empty-state-svg" />}
                                surface
                                action={hasServers ? (
                                    <div className="page-server-picker-stack">
                                        <div className="page-server-selection-action">
                                            <PageServerSelector
                                                servers={serverList}
                                                value={draftServerId}
                                                onChange={setDraftServerId}
                                                label={copy.serverSelectorLabel}
                                                placeholder={copy.serverPlaceholder}
                                            />
                                            <button
                                                type="button"
                                                className="btn btn-primary"
                                                onClick={commitDraftServer}
                                                disabled={!draftServerId}
                                            >
                                                {copy.openSelectedServer}
                                            </button>
                                        </div>
                                        {serverList.length > 1 && (
                                            <div className="page-server-quick-grid" role="list" aria-label={copy.serverSelectorLabel}>
                                                {serverList.slice(0, 6).map((srv) => (
                                                    <button
                                                        key={srv.id}
                                                        type="button"
                                                        role="listitem"
                                                        className={`page-server-quick-card${draftServerId === srv.id ? ' is-selected' : ''}`}
                                                        onClick={() => setPageTargetServerId(srv.id)}
                                                    >
                                                        <span className="page-server-quick-name">
                                                            <CountryFlag flag={resolveServerFlag(srv)} label={srv.name || srv.id} />
                                                            <span>{srv.name || srv.url || srv.id}</span>
                                                        </span>
                                                        <span className={`page-server-quick-meta${isSuiServer(srv) ? ' is-sui' : ''}`}>
                                                            {normalizePanelType(srv.panelType)}
                                                        </span>
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                ) : (
                                    <button type="button" className="btn btn-primary" onClick={() => navigate('/servers')}>
                                        {copy.goToServers}
                                    </button>
                                )}
                            />
                        ) : (
                            <>
                                <PageToolbar
                                    className="card mb-6 tools-toolbar"
                                    compact
                                    main={(
                                        <div className="tools-toolbar-copy">
                                            <div className="tools-toolbar-title">{copy.toolbarTitle}</div>
                                        </div>
                                    )}
                                    actions={(
                                        <>
                                        {isUsingPageServer && hasServers ? (
                                            <PageServerSelector
                                                servers={serverList}
                                                value={targetServerId}
                                                onChange={setPageTargetServerId}
                                                label={copy.serverSelectorLabel}
                                                placeholder={copy.serverPlaceholder}
                                            />
                                        ) : null}
                                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => fetchCatalog()} disabled={catalogLoading}>
                                            <HiOutlineArrowPath className={catalogLoading ? 'spinning' : ''} /> {copy.refresh}
                                        </button>
                                        </>
                                    )}
                                    meta={<span>{toolbarMeta}</span>}
                                />
                                {tools.length === 0 && !catalogLoading ? (
                                    <EmptyState
                                        title={copy.emptyTitle}
                                        subtitle={copy.emptySubtitle}
                                        surface
                                        action={(
                                            <button type="button" className="btn btn-secondary" onClick={() => fetchCatalog()}>
                                                <HiOutlineArrowPath /> {copy.refreshCatalog}
                                            </button>
                                        )}
                                    />
                                ) : (
                                    <div className="tools-grid">
                                        {(enabledTools.length > 0 ? enabledTools : tools).map((tool) => (
                                            <div className="card tool-card" key={tool.key}>
                                                <SectionHeader
                                                    compact divider
                                                    title={tool.label || tool.key}
                                                    subtitle={(locale === 'en-US' ? '' : TOOL_DESCRIPTIONS_ZH[tool.key]) || tool.description || copy.currentTool}
                                                    meta={tool.available === false ? (
                                                        <span className="badge badge-danger">{copy.unavailable}</span>
                                                    ) : undefined}
                                                />

                                                {tool.key === 'echCert' && (
                                                    <div className="form-group mb-3">
                                                        <label htmlFor="tools-ech-public-name" className="form-label text-xs">
                                                            {locale === 'en-US' ? 'ECH Public Name / SNI (Optional)' : 'ECH 公共域名 / SNI（可选）'}
                                                        </label>
                                                        <input
                                                            id="tools-ech-public-name"
                                                            name="toolsEchPublicName"
                                                            className="form-input form-input-sm font-mono"
                                                            value={echPublicName}
                                                            placeholder="cloudflare-ech.com"
                                                            onChange={(e) => setEchPublicName(e.target.value)}
                                                        />
                                                    </div>
                                                )}

                                                {results[tool.key] && (
                                                    <div className="tool-card-result">
                                                        {results[tool.key]}
                                                    </div>
                                                )}

                                                <div className="tool-card-actions">
                                                    <button
                                                        type="button"
                                                        className="btn btn-secondary btn-sm"
                                                        onClick={() => handleGenerate(tool)}
                                                        disabled={loading[tool.key] || tool.available === false}
                                                    >
                                                        {loading[tool.key] ? <span className="spinner" /> : <HiOutlineArrowPath />}
                                                        {getToolActionLabel(tool.key, locale, copy.generate)}
                                                    </button>

                                                    {results[tool.key] && (
                                                        <button
                                                            type="button"
                                                            className="btn btn-primary btn-sm"
                                                            onClick={() => handleCopy(results[tool.key])}
                                                        >
                                                            <HiOutlineClipboard /> {copy.copy}
                                                        </button>
                                                    )}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </>
                        )}
                    </>
                )}

                {activeTab === 'ssl' && (
                    <div className="space-y-6">
                        <div className="card p-6 space-y-6">
                            <SectionHeader
                                title={copy.ssl.managedTitle}
                                subtitle={copy.ssl.managedSubtitle}
                                divider
                                meta={(
                                    <button
                                        type="button"
                                        className="btn btn-secondary btn-sm"
                                        onClick={fetchCertificates}
                                        disabled={certsLoading}
                                    >
                                        <HiOutlineArrowPath className={certsLoading ? 'spinning' : ''} /> {copy.ssl.refreshCerts}
                                    </button>
                                )}
                            />

                            <form
                                className="space-y-4"
                                onSubmit={(event) => {
                                    event.preventDefault();
                                    if (canManageCertificates && !issuingCert) {
                                        handleIssueCertificate();
                                    }
                                }}
                            >
                            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                                <div className="form-group">
                                    <label className="form-label font-semibold" htmlFor="tools-ssl-domain">{copy.ssl.domainLabel}</label>
                                    <input
                                        id="tools-ssl-domain"
                                        name="sslDomain"
                                        type="text"
                                        className="form-input"
                                        placeholder={copy.ssl.domainPlaceholder}
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={sslDomain}
                                        onChange={(e) => setSslDomain(e.target.value)}
                                    />
                                </div>
                                <div className="form-group">
                                    <label className="form-label font-semibold" htmlFor="tools-ssl-sans">{copy.ssl.sansLabel}</label>
                                    <input
                                        id="tools-ssl-sans"
                                        name="sslSans"
                                        type="text"
                                        className="form-input font-mono text-sm"
                                        placeholder={copy.ssl.sansPlaceholder}
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={sslSans}
                                        onChange={(e) => setSslSans(e.target.value)}
                                    />
                                </div>
                                <div className="form-group">
                                    <label className="form-label font-semibold" htmlFor="tools-ssl-provider">{copy.ssl.providerLabel}</label>
                                    <select
                                        id="tools-ssl-provider"
                                        name="sslProvider"
                                        className="form-select"
                                        value={sslProvider}
                                        onChange={(e) => {
                                            const next = e.target.value as any;
                                            setSslProvider(next);
                                            if (next === 'selfsigned') {
                                                setSslChallengeType('manual');
                                            } else if (sslChallengeType === 'manual') {
                                                setSslChallengeType('dns-cloudflare');
                                            }
                                        }}
                                    >
                                        <option value="letsencrypt">Let&apos;s Encrypt (ACME v2)</option>
                                        <option value="letsencrypt-staging">Let&apos;s Encrypt Staging</option>
                                        <option value="zerossl">ZeroSSL (ACME v2 + EAB)</option>
                                        <option value="selfsigned">X.509 v3 Self-Signed</option>
                                        <option value="custom">{locale === 'en-US' ? 'Custom ACME / Upload PEM' : '自定义 ACME / 上传 PEM 证书'}</option>
                                    </select>
                                </div>
                                <div className="form-group">
                                    <label className="form-label font-semibold" htmlFor="tools-ssl-keytype">
                                        {locale === 'en-US' ? 'Key Algorithm' : '密钥算法'}
                                    </label>
                                    <select
                                        id="tools-ssl-keytype"
                                        name="sslKeyType"
                                        className="form-select"
                                        value={sslKeyType}
                                        onChange={(e) => setSslKeyType(e.target.value as 'rsa2048' | 'ecdsa-p256')}
                                    >
                                        <option value="ecdsa-p256">ECDSA P-256 (Recommended)</option>
                                        <option value="rsa2048">RSA 2048</option>
                                    </select>
                                </div>
                                <div className="form-group">
                                    <label className="form-label font-semibold" htmlFor="tools-ssl-challenge">{copy.ssl.challengeLabel}</label>
                                    <select
                                        id="tools-ssl-challenge"
                                        name="sslChallengeType"
                                        className="form-select"
                                        value={sslProvider === 'selfsigned' ? 'manual' : sslChallengeType}
                                        disabled={sslProvider === 'selfsigned'}
                                        onChange={(e) => setSslChallengeType(e.target.value as any)}
                                    >
                                        <option value="dns-cloudflare">Cloudflare DNS-01</option>
                                        <option value="dns-aliyun">{locale === 'en-US' ? 'Aliyun DNS (Alidns) DNS-01' : '阿里云 DNS (DNS-01)'}</option>
                                        <option value="dns-tencent">{locale === 'en-US' ? 'Tencent Cloud DNSPod DNS-01' : '腾讯云 DNSPod (DNS-01)'}</option>
                                        <option value="http">HTTP-01 (/.well-known/acme-challenge)</option>
                                        <option value="manual">{locale === 'en-US' ? 'Manual / Local X.509 / Custom PEM' : '手动 / 本地自签 / 自定义 PEM'}</option>
                                    </select>
                                </div>
                                {sslProvider === 'zerossl' && (
                                    <>
                                        <div className="form-group">
                                            <label className="form-label font-semibold" htmlFor="tools-ssl-eab-kid">ZeroSSL EAB KID</label>
                                            <input
                                                id="tools-ssl-eab-kid"
                                                name="sslEabKid"
                                                type="text"
                                                className="form-input font-mono text-sm"
                                                placeholder="EAB Key ID"
                                                value={sslEabKid}
                                                onChange={(e) => setSslEabKid(e.target.value)}
                                            />
                                        </div>
                                        <div className="form-group">
                                            <label className="form-label font-semibold" htmlFor="tools-ssl-eab-hmac">ZeroSSL EAB HMAC Key</label>
                                            <input
                                                id="tools-ssl-eab-hmac"
                                                name="sslEabHmacKey"
                                                type="password"
                                                className="form-input font-mono text-sm"
                                                placeholder="Base64URL HMAC Key"
                                                autoComplete="new-password"
                                                value={sslEabHmacKey}
                                                onChange={(e) => setSslEabHmacKey(e.target.value)}
                                            />
                                        </div>
                                    </>
                                )}
                                {(sslChallengeType === 'dns-aliyun' || sslChallengeType === 'dns-tencent') && sslProvider !== 'selfsigned' && (
                                    <>
                                        <div className="form-group">
                                            <label className="form-label font-semibold" htmlFor="tools-ssl-dns-ak">
                                                {sslChallengeType === 'dns-aliyun' ? 'Aliyun AccessKey ID' : 'Tencent SecretId'}
                                            </label>
                                            <input
                                                id="tools-ssl-dns-ak"
                                                name="sslDnsAccessKeyId"
                                                type="text"
                                                className="form-input font-mono text-sm"
                                                autoComplete="off"
                                                value={sslDnsAccessKeyId}
                                                onChange={(e) => setSslDnsAccessKeyId(e.target.value)}
                                            />
                                        </div>
                                        <div className="form-group">
                                            <label className="form-label font-semibold" htmlFor="tools-ssl-dns-sk">
                                                {sslChallengeType === 'dns-aliyun' ? 'Aliyun AccessKey Secret' : 'Tencent SecretKey'}
                                            </label>
                                            <input
                                                id="tools-ssl-dns-sk"
                                                name="sslDnsAccessKeySecret"
                                                type="password"
                                                className="form-input font-mono text-sm"
                                                autoComplete="new-password"
                                                value={sslDnsAccessKeySecret}
                                                onChange={(e) => setSslDnsAccessKeySecret(e.target.value)}
                                            />
                                        </div>
                                    </>
                                )}
                                {sslProvider === 'custom' && (
                                    <>
                                        <div className="form-group">
                                            <label className="form-label font-semibold" htmlFor="tools-ssl-directory">{copy.ssl.directoryLabel}</label>
                                            <input
                                                id="tools-ssl-directory"
                                                name="sslAcmeDirectoryUrl"
                                                type="url"
                                                className="form-input font-mono text-sm"
                                                placeholder={copy.ssl.directoryPlaceholder}
                                                value={sslAcmeDirectoryUrl}
                                                onChange={(e) => setSslAcmeDirectoryUrl(e.target.value)}
                                            />
                                        </div>
                                        <div className="form-group">
                                            <label className="form-label font-semibold" htmlFor="tools-ssl-custom-cert">
                                                {locale === 'en-US' ? 'Custom Certificate PEM (Optional)' : '自定义证书公钥 PEM（可选）'}
                                            </label>
                                            <textarea
                                                id="tools-ssl-custom-cert"
                                                rows={3}
                                                className="form-textarea font-mono text-xs"
                                                placeholder="-----BEGIN CERTIFICATE-----"
                                                value={sslCustomCertPem}
                                                onChange={(e) => setSslCustomCertPem(e.target.value)}
                                            />
                                        </div>
                                        <div className="form-group">
                                            <label className="form-label font-semibold" htmlFor="tools-ssl-custom-key">
                                                {locale === 'en-US' ? 'Custom Private Key PEM (Optional)' : '自定义私钥 PEM（可选）'}
                                            </label>
                                            <textarea
                                                id="tools-ssl-custom-key"
                                                rows={3}
                                                className="form-textarea font-mono text-xs"
                                                placeholder="-----BEGIN PRIVATE KEY-----"
                                                value={sslCustomKeyPem}
                                                onChange={(e) => setSslCustomKeyPem(e.target.value)}
                                            />
                                        </div>
                                    </>
                                )}
                                <div className="form-group">
                                    <label className="form-label font-semibold" htmlFor="tools-cf-token">{copy.ssl.tokenLabel}</label>
                                    <div className="input-icon-wrapper">
                                        <input
                                            id="tools-cf-token"
                                            name="cfToken"
                                            type={showCfToken ? 'text' : 'password'}
                                            className="form-input input-with-trailing-action"
                                            placeholder={copy.ssl.tokenPlaceholder}
                                            autoComplete="new-password"
                                            spellCheck={false}
                                            value={cfToken}
                                            onChange={(e) => setCfToken(e.target.value)}
                                        />
                                        <button
                                            type="button"
                                            className="input-trailing-action-btn"
                                            onClick={() => setShowCfToken((prev) => !prev)}
                                            aria-pressed={showCfToken}
                                            aria-label={locale === 'en-US'
                                                ? (showCfToken ? 'Hide token' : 'Show token')
                                                : (showCfToken ? '隐藏 Token' : '显示 Token')}
                                        >
                                            {showCfToken ? <HiOutlineEyeSlash aria-hidden="true" /> : <HiOutlineEye aria-hidden="true" />}
                                        </button>
                                    </div>
                                </div>
                                <div className="form-group">
                                    <label className="form-label font-semibold" htmlFor="tools-cf-email">{copy.ssl.emailLabel}</label>
                                    <input
                                        id="tools-cf-email"
                                        name="cfEmail"
                                        type="email"
                                        className="form-input"
                                        placeholder={copy.ssl.emailPlaceholder || 'admin@example.com'}
                                        autoComplete="off"
                                        value={cfEmail}
                                        onChange={(e) => setCfEmail(e.target.value)}
                                    />
                                </div>
                            </div>

                            {serverList.length > 0 && (
                                <div className="space-y-2">
                                    <div className="text-xs font-semibold text-secondary">{copy.ssl.targetNodesLabel}</div>
                                    <div className="flex flex-wrap gap-2">
                                        {serverList.map((srv: any) => {
                                            const sid = String(srv?.id || '').trim();
                                            const checked = sslTargetServerIds.includes(sid);
                                            return (
                                                <button
                                                    key={sid}
                                                    type="button"
                                                    className="btn btn-sm btn-secondary"
                                                    aria-pressed={checked}
                                                    onClick={() => toggleSslTargetServer(sid)}
                                                >
                                                    {srv?.name || sid}
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>
                            )}

                            {canManageCertificates && (
                                <div className="flex flex-wrap gap-3">
                                    <button
                                        type="submit"
                                        className="btn btn-primary"
                                        disabled={issuingCert}
                                    >
                                        {issuingCert ? <span className="spinner" /> : <HiOutlineShieldCheck />}
                                        {issuingCert ? copy.ssl.issuing : copy.ssl.issueButton}
                                    </button>
                                </div>
                            )}
                            </form>

                            <div className="pt-4 border-t border-stroke-soft space-y-3">
                                {certificates.length === 0 && !certsLoading ? (
                                    <EmptyState
                                        size="compact"
                                        hideIcon
                                        surface
                                        title={copy.ssl.noCerts}
                                        subtitle={copy.ssl.noCertsHint}
                                    />
                                ) : (
                                    <div className="space-y-3">
                                        {certificates.map((cert) => {
                                            const statusMeta = getCertStatusMeta(cert.status);
                                            const isRenewing = Boolean(certActionBusy[`renew:${cert.id}`]);
                                            const isDispatching = Boolean(certActionBusy[`dispatch:${cert.id}`]);
                                            const isCopyingKey = Boolean(certActionBusy[`key:${cert.id}`]);
                                            const isDeleting = Boolean(certActionBusy[`delete:${cert.id}`]);
                                            return (
                                                <div
                                                    key={cert.id}
                                                    className="p-4 rounded-xl bg-surface-panel border border-stroke-soft space-y-3"
                                                >
                                                    <div className="flex flex-wrap justify-between items-start gap-2">
                                                        <div className="min-w-0 space-y-1">
                                                            <div className="flex flex-wrap items-center gap-2">
                                                                <span className="font-mono font-semibold text-sm break-all">
                                                                    {cert.domain}
                                                                </span>
                                                                <span className={`badge ${statusMeta.cls}`}>
                                                                    {statusMeta.label}
                                                                </span>
                                                                <span className="badge badge-neutral">
                                                                    {cert.provider} / {cert.challengeType}
                                                                </span>
                                                            </div>
                                                            {Array.isArray(cert.sans) && cert.sans.length > 0 && (
                                                                <div className="text-xs font-mono text-muted break-all">
                                                                    SAN: {cert.sans.join(', ')}
                                                                </div>
                                                            )}
                                                            <div className="text-xs text-muted">
                                                                {copy.ssl.expiresAtLabel}:{' '}
                                                                {cert.expiresAt ? formatDateTime(cert.expiresAt, locale) : '—'}
                                                            </div>
                                                            {cert.lastError && (
                                                                <div className="text-xs text-danger break-all">
                                                                    {copy.ssl.lastErrorLabel}: {cert.lastError}
                                                                </div>
                                                            )}
                                                        </div>

                                                        <div className="flex flex-wrap gap-2 shrink-0">
                                                            {cert.certificate && (
                                                                <button
                                                                    type="button"
                                                                    className="btn btn-secondary btn-sm"
                                                                    onClick={() => handleCopy(cert.certificate || '')}
                                                                >
                                                                    <HiOutlineClipboard /> {copy.ssl.copyCert}
                                                                </button>
                                                            )}
                                                            {canManageCertificates && cert.hasPrivateKey && (
                                                                <button
                                                                    type="button"
                                                                    className="btn btn-secondary btn-sm"
                                                                    onClick={() => handleCopyPrivateKey(cert.id)}
                                                                    disabled={isCopyingKey}
                                                                >
                                                                    <HiOutlineKey /> {copy.ssl.copyKey}
                                                                </button>
                                                            )}
                                                            {canManageCertificates && (
                                                                <button
                                                                    type="button"
                                                                    className="btn btn-secondary btn-sm"
                                                                    onClick={() => handleRenewCertificate(cert.id)}
                                                                    disabled={isRenewing}
                                                                >
                                                                    <HiOutlineArrowPath className={isRenewing ? 'spinning' : ''} /> {copy.ssl.renew}
                                                                </button>
                                                            )}
                                                            {canManageCertificates && cert.certificate && (
                                                                <button
                                                                    type="button"
                                                                    className="btn btn-primary btn-sm"
                                                                    onClick={() => handleDispatchCertificate(cert)}
                                                                    disabled={isDispatching}
                                                                >
                                                                    <HiOutlinePaperAirplane /> {copy.ssl.dispatch}
                                                                </button>
                                                            )}
                                                            {canManageCertificates && (
                                                                <button
                                                                    type="button"
                                                                    className="btn btn-danger btn-sm"
                                                                    onClick={() => setDeleteConfirmCert(cert)}
                                                                    disabled={isDeleting}
                                                                >
                                                                    <HiOutlineTrash /> {copy.ssl.deleteCert}
                                                                </button>
                                                            )}
                                                        </div>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                        </div>

                        <div className="card p-6 space-y-6">
                            <SectionHeader
                                title={copy.ssl.title}
                                subtitle={copy.ssl.subtitle}
                                divider
                            />

                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div className="form-group">
                                    <label className="form-label font-semibold" htmlFor="tools-ssl-cert-path">{copy.ssl.certPathLabel}</label>
                                    <input
                                        id="tools-ssl-cert-path"
                                        name="sslCertPath"
                                        type="text"
                                        className="form-input font-mono text-sm"
                                        value={sslCertPath}
                                        onChange={(e) => setSslCertPath(e.target.value)}
                                    />
                                </div>
                                <div className="form-group">
                                    <label className="form-label font-semibold" htmlFor="tools-ssl-key-path">{copy.ssl.keyPathLabel}</label>
                                    <input
                                        id="tools-ssl-key-path"
                                        name="sslKeyPath"
                                        type="text"
                                        className="form-input font-mono text-sm"
                                        value={sslKeyPath}
                                        onChange={(e) => setSslKeyPath(e.target.value)}
                                    />
                                </div>
                            </div>

                            <div className="space-y-3 pt-2">
                                <div className="flex flex-wrap justify-between items-center gap-2">
                                    <div className="form-label font-semibold mb-0">{copy.ssl.scriptTitle}</div>
                                    <button
                                        type="button"
                                        className="btn btn-primary btn-sm"
                                        onClick={() => handleCopy(generatedAcmeScript)}
                                    >
                                        <HiOutlineClipboard /> {copy.ssl.copyScript}
                                    </button>
                                </div>
                                <pre className="p-4 rounded-xl bg-surface-panel border border-stroke-soft font-mono text-xs overflow-x-auto text-primary leading-relaxed">
                                    {generatedAcmeScript}
                                </pre>
                                <p className="text-xs text-muted">{copy.ssl.pathTip}</p>
                            </div>
                        </div>
                    </div>
                )}

                {activeTab === 'ip' && (
                    <div className="card p-6 space-y-6">
                        <SectionHeader
                            title={copy.ip.title}
                            subtitle={copy.ip.subtitle}
                            divider
                        />

                        <div className="flex flex-col sm:flex-row gap-3">
                            <input name="toolsIpTitle"
                                type="text"
                                className="form-input flex-1 min-w-0 font-mono text-sm"
                                aria-label={copy.ip.title}
                                placeholder={copy.ip.inputPlaceholder}
                                value={queryIp}
                                onChange={(e) => setQueryIp(e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                        if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
                                        handleIpLookup();
                                    }
                                }}
                            />
                            <button
                                type="button"
                                className="btn btn-primary shrink-0"
                                onClick={handleIpLookup}
                                disabled={ipLoading || !queryIp.trim()}
                            >
                                {ipLoading ? <span className="spinner" /> : copy.ip.lookup}
                            </button>
                        </div>

                        {ipResult && (
                            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4 pt-4 border-t border-stroke-soft animate-fade-in">
                                <div className="p-4 rounded-xl bg-surface-panel border border-stroke-soft min-w-0">
                                    <div className="text-xs text-muted mb-1">{copy.ip.ipLabel}</div>
                                    <div className="text-base font-mono font-bold break-all">{ipResult.ip}</div>
                                </div>
                                <div className="p-4 rounded-xl bg-surface-panel border border-stroke-soft min-w-0">
                                    <div className="text-xs text-muted mb-1">{copy.ip.locationLabel}</div>
                                    <div className="text-base font-bold flex items-center gap-2 min-w-0">
                                        <span className="shrink-0">{ipResult.flag}</span>
                                        <span className="break-all">{ipResult.country} {ipResult.city && ipResult.city !== '—' ? `(${ipResult.city})` : ''}</span>
                                    </div>
                                </div>
                                <div className="p-4 rounded-xl bg-surface-panel border border-stroke-soft min-w-0">
                                    <div className="text-xs text-muted mb-1">{copy.ip.carrierLabel}</div>
                                    <div className="text-sm font-semibold break-all">{ipResult.isp || '—'}</div>
                                </div>
                                <div className="p-4 rounded-xl bg-surface-panel border border-stroke-soft min-w-0">
                                    <div className="text-xs text-muted mb-1">{copy.ip.asnLabel}</div>
                                    <div className="text-xs font-mono text-muted break-all">{ipResult.asn || '—'}</div>
                                </div>
                            </div>
                        )}
                    </div>
                )}
            </div>

            {deleteConfirmCert && (
                <ModalShell
                    isOpen={!!deleteConfirmCert}
                    onClose={() => {
                        if (!certActionBusy[`delete:${deleteConfirmCert.id}`]) {
                            setDeleteConfirmCert(null);
                        }
                    }}
                >
                    <div className="modal modal-sm">
                        <div className="modal-header">
                            <h3 className="modal-title">{copy.ssl.deleteConfirmTitle}</h3>
                            <button
                                type="button"
                                className="modal-close"
                                onClick={() => setDeleteConfirmCert(null)}
                                disabled={Boolean(certActionBusy[`delete:${deleteConfirmCert.id}`])}
                                aria-label={t('comp.common.close')}
                                title={t('comp.common.close')}
                            >
                                <HiOutlineXMark />
                            </button>
                        </div>
                        <div className="modal-body">
                            <p className="text-sm text-secondary">
                                {copy.ssl.deleteConfirmMessage.replace('{domain}', deleteConfirmCert.domain || '')}
                            </p>
                        </div>
                        <div className="modal-footer">
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => setDeleteConfirmCert(null)}
                                disabled={Boolean(certActionBusy[`delete:${deleteConfirmCert.id}`])}
                            >
                                {copy.ssl.cancel}
                            </button>
                            <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                onClick={confirmDeleteCertificate}
                                disabled={Boolean(certActionBusy[`delete:${deleteConfirmCert.id}`])}
                            >
                                {certActionBusy[`delete:${deleteConfirmCert.id}`] ? <span className="spinner" /> : <HiOutlineTrash />}
                                {copy.ssl.confirmDelete}
                            </button>
                        </div>
                    </div>
                </ModalShell>
            )}
        </>
    );
}
