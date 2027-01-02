import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { HiOutlineArrowPath, HiOutlineCheck, HiOutlineCommandLine, HiOutlineExclamationTriangle } from 'react-icons/hi2';
import Header from '../Layout/Header';
import PageToolbar from '../UI/PageToolbar';
import PageServerSelector from '../UI/PageServerSelector';
import CountryFlag from '../UI/CountryFlag';
import { resolveServerFlag } from '../../utils/accessGeo';
import { isSuiServer, normalizePanelType } from '../../utils/panelType';
import EmptyState from '../UI/EmptyState';
import { useServer } from '../../contexts/ServerContext';
import { useI18n } from '../../contexts/LanguageContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import usePageServerTarget from '../../hooks/usePageServerTarget';
import api from '../../api/client';
import toast from 'react-hot-toast';
import { getErrorMessage } from '../../utils/format';
import { handleRovingTabKeyDown } from '../../utils/rovingTabs';
import RoutingRulesEditor from './tabs/RoutingRulesEditor';
import OutboundsEditor from './tabs/OutboundsEditor';
import DnsEditor from './tabs/DnsEditor';
import BalancersEditor from './tabs/BalancersEditor';
import LogEditor from './tabs/LogEditor';
import PolicyEditor from './tabs/PolicyEditor';
import AdvancedEditor from './tabs/AdvancedEditor';

const TABS = ['routing', 'outbounds', 'dns', 'balancers', 'log', 'policy', 'advanced'];
const ROVING_TABS = TABS.map((id) => ({ id }));

function getCopy(locale = 'zh-CN') {
    if (locale === 'en-US') {
        return {
            title: 'Xray Settings',
            subtitle: 'Manage routing rules, outbounds, DNS and balancers on a single node.',
            refresh: 'Refresh',
            selectServer: 'Select a server',
            selectServerHint: 'Choose a node to manage its Xray settings.',
            confirmServerTitle: 'Confirm target node',
            confirmServerHint: 'A node is preselected. Open it to load Xray settings.',
            noServersHint: 'Add a server before managing Xray settings.',
            goToServers: 'Open Servers',
            serverSelectorLabel: 'Target node',
            serverPlaceholder: 'Select node',
            openSelectedServer: 'Open Node',
            loadError: 'Failed to load Xray configuration',
            loadingTitle: 'Loading Xray configuration...',
            unsupported: 'This node did not return a parseable Xray template configuration.',
            suiActiveTitle: 'This node runs sing-box',
            suiActiveHint: (name: string) => `"${name}" is an s-ui node. Manage its routing, outbounds and DNS in the s-ui panel, or pick a 3x-ui node below.`,
            suiOnlyHint: 'Only s-ui nodes are connected. Their routing, outbounds and DNS are managed in the s-ui panel.',
            sources: { xrayTemplateConfig: 'Panel template', xraySetting: 'Panel template', xrayConfig: 'Wrapped config', inline: 'Inline config', unknown: 'Unknown' },
            sectionLabels: {
                routing: 'Routing',
                outbounds: 'Outbounds',
                dns: 'DNS',
                balancers: 'Balancers',
                log: 'Log Settings',
                policy: 'Policy Settings',
                advanced: 'Advanced (Full JSON)',
            },
        };
    }
    return {
        title: 'Xray 设置',
        subtitle: '集中管理单个节点的路由、出站、DNS 与负载均衡器。',
        refresh: '刷新',
        selectServer: '请先选择节点',
        selectServerHint: '选择一个节点后管理它的 Xray 设置。',
        confirmServerTitle: '确认目标节点',
        confirmServerHint: '已预选节点，点击打开节点后加载 Xray 设置。',
        noServersHint: '请先添加服务器，再管理 Xray 设置。',
        goToServers: '前往服务器管理',
        serverSelectorLabel: '目标节点',
        serverPlaceholder: '选择节点',
        openSelectedServer: '打开节点',
        loadError: '读取 Xray 配置失败',
        loadingTitle: '加载 Xray 配置中...',
        unsupported: '当前节点未返回可解析的 Xray 模板配置。',
        suiActiveTitle: '当前节点运行 sing-box',
        suiActiveHint: (name: string) => `「${name}」是 s-ui 节点，路由、出站与 DNS 请在 s-ui 面板中管理；也可以在下方选择一台 3x-ui 节点。`,
        suiOnlyHint: '当前只接入了 s-ui 节点，它们的路由、出站与 DNS 在 s-ui 面板中管理。',
        sources: { xrayTemplateConfig: '面板模板', xraySetting: '面板模板', xrayConfig: '包装配置', inline: '内联配置', unknown: '未知' },
        sectionLabels: {
            routing: '路由',
            outbounds: '出站',
            dns: 'DNS',
            balancers: '负载均衡',
            log: '日志配置',
            policy: '系统策略',
            advanced: '高级 (完整 JSON)',
        },
    };
}

export default function XrayConsole() {
    const { activeServerId, servers = [] } = useServer();
    const { locale } = useI18n();
    const confirmAction = useConfirm();
    const navigate = useNavigate();
    const copy = useMemo(() => getCopy(locale), [locale]);
    const xrayServers = useMemo(() => servers.filter((server) => !isSuiServer(server)), [servers]);
    const activeSuiServer = useMemo(
        () => servers.find((server) => String(server?.id) === String(activeServerId) && isSuiServer(server)) || null,
        [activeServerId, servers]
    );
    const hasOnlySuiServers = servers.length > 0 && xrayServers.length === 0;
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
    } = usePageServerTarget({ activeServerId: activeSuiServer ? '' : activeServerId, servers: xrayServers });

    const [searchParams, setSearchParams] = useSearchParams();
    const resolveXrayTab = useCallback((value: unknown) => {
        const raw = String(value || '').trim().toLowerCase();
        return TABS.includes(raw) ? raw : 'routing';
    }, []);
    const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
    const hasUnsavedChangesRef = useRef(false);
    hasUnsavedChangesRef.current = hasUnsavedChanges;

    const confirmDiscardIfDirty = useCallback(async () => {
        if (!hasUnsavedChangesRef.current) return true;
        return confirmAction({
            title: locale === 'en-US' ? 'Discard unsaved Xray edits?' : '放弃未保存的 Xray 配置修改？',
            message: locale === 'en-US'
                ? 'You have unsaved changes in the current Xray section. Switching now will discard them.'
                : '当前 Xray 配置页签有未保存的修改，切换节点或页签将丢失这些修改。',
            confirmText: locale === 'en-US' ? 'Discard changes' : '放弃修改',
            cancelText: locale === 'en-US' ? 'Keep editing' : '继续编辑',
            tone: 'danger',
        });
    }, [confirmAction, locale]);

    const [activeTab, setActiveTabState] = useState(() => resolveXrayTab(searchParams.get('tab')));
    const setActiveTab = useCallback((nextTab: string) => {
        const normalized = resolveXrayTab(nextTab);
        if (normalized === activeTab) return;
        void (async () => {
            if (!(await confirmDiscardIfDirty())) return;
            setHasUnsavedChanges(false);
            setActiveTabState(normalized);
            setSearchParams((prev) => {
                const next = new URLSearchParams(prev);
                if (normalized === 'routing') {
                    next.delete('tab');
                } else {
                    next.set('tab', normalized);
                }
                return next;
            }, { replace: true });
        })();
    }, [activeTab, confirmDiscardIfDirty, resolveXrayTab, setSearchParams]);

    const handleSwitchPageServer = useCallback((nextServerId: string) => {
        if (String(nextServerId) === String(targetServerId)) return;
        void (async () => {
            if (!(await confirmDiscardIfDirty())) return;
            setHasUnsavedChanges(false);
            setPageTargetServerId(nextServerId);
        })();
    }, [confirmDiscardIfDirty, setPageTargetServerId, targetServerId]);
    useEffect(() => {
        const fromUrl = resolveXrayTab(searchParams.get('tab'));
        setActiveTabState((prev) => (prev === fromUrl ? prev : fromUrl));
    }, [resolveXrayTab, searchParams]);
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [snapshot, setSnapshot] = useState(null);
    const [template, setTemplate] = useState(null);
    const [source, setSource] = useState('');

    const isMountedRef = useRef(true);
    const configRequestIdRef = useRef(0);
    const saveSeqRef = useRef(0);
    const targetServerIdRef = useRef(targetServerId);
    targetServerIdRef.current = targetServerId;

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            configRequestIdRef.current += 1;
            saveSeqRef.current += 1;
        };
    }, []);

    const applyConfigPayload = useCallback((obj) => {
        setSnapshot(obj.snapshot);
        setTemplate(obj.template || null);
        setSource(String(obj.source || ''));
    }, []);

    const loadConfig = useCallback(async () => {
        if (!hasTargetServer) {
            configRequestIdRef.current += 1;
            return;
        }
        const requestId = ++configRequestIdRef.current;
        setLoading(true);
        try {
            const res = await api.get(`/xray/${targetServerId}/config`);
            if (!isMountedRef.current || requestId !== configRequestIdRef.current) return;
            const obj = res?.data?.obj;
            if (!obj || !obj.snapshot) {
                throw new Error(copy.unsupported);
            }
            applyConfigPayload(obj);
        } catch (err) {
            if (!isMountedRef.current || requestId !== configRequestIdRef.current) return;
            const message = getErrorMessage(err, copy.loadError, locale);
            toast.error(message);
            setSnapshot(null);
            setTemplate(null);
            setSource('');
        } finally {
            if (isMountedRef.current && requestId === configRequestIdRef.current) {
                setLoading(false);
            }
        }
    }, [applyConfigPayload, copy.loadError, copy.unsupported, hasTargetServer, locale, targetServerId]);

    useEffect(() => {
        saveSeqRef.current += 1;
        setSaving(false);
        if (!hasTargetServer) {
            configRequestIdRef.current += 1;
            setSnapshot(null);
            setTemplate(null);
            setSource('');
            return;
        }
        loadConfig();
    }, [hasTargetServer, loadConfig, targetServerId]);

    useEffect(() => {
        const handlePageRefresh = (event?: Event) => {
            event?.preventDefault?.();
            if (hasTargetServer) {
                loadConfig();
            }
        };
        window.addEventListener('nms:page-refresh', handlePageRefresh);
        return () => window.removeEventListener('nms:page-refresh', handlePageRefresh);
    }, [hasTargetServer, loadConfig]);

    const handleSave = useCallback(async (section, payload) => {
        if (!hasTargetServer || saving) return;
        const savingServerId = targetServerId;
        const startRequestId = configRequestIdRef.current;
        const saveSeq = ++saveSeqRef.current;
        setSaving(true);
        try {
            const res = await api.put(`/xray/${savingServerId}/${section}`, payload, {
                headers: { 'Content-Type': 'application/json' },
                transformRequest: [(data) => JSON.stringify(data)]
            });
            if (
                !isMountedRef.current
                || targetServerIdRef.current !== savingServerId
                || configRequestIdRef.current !== startRequestId
            ) {
                return;
            }
            const next = res?.data?.obj;
            if (next?.snapshot) {
                applyConfigPayload({
                    snapshot: next.snapshot,
                    template: next.template || template,
                    source: next.source || source,
                });
                if (!next?.template) {
                    // The save response is expected to echo the template; if it
                    // is missing, refetch instead of keeping a stale one that a
                    // later save would push back to the node.
                    await loadConfig();
                }
            } else {
                await loadConfig();
            }
            if (!isMountedRef.current || targetServerIdRef.current !== savingServerId) {
                return;
            }
            toast.success(locale === 'en-US' ? 'Saved' : '已保存');
        } catch (err) {
            if (!isMountedRef.current || targetServerIdRef.current !== savingServerId) {
                return;
            }
            toast.error(getErrorMessage(err) || (locale === 'en-US' ? 'Save failed' : '保存失败'));
        } finally {
            if (isMountedRef.current && saveSeqRef.current === saveSeq) {
                setSaving(false);
            }
        }
    }, [applyConfigPayload, hasTargetServer, loadConfig, locale, saving, source, targetServerId, template]);

    const serverSelectionAction = hasServers ? (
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
                            <span className="page-server-quick-meta">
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
    );
    const hasDraftServer = hasServers && Boolean(draftServerId);

    return (
        <>
            <Header title={copy.title} />
            <div className="page-content page-content--wide page-enter xray-page">
                {hasTargetServer ? (
                    <PageToolbar
                        className="card mb-6 xray-toolbar"
                        compact
                        main={(
                            <div className="xray-toolbar-meta flex flex-wrap items-center gap-2">
                                <span className="text-sm text-muted">{copy.subtitle}</span>
                                {source ? (
                                    <span className="badge badge-neutral">
                                        <HiOutlineCheck /> {copy.sources[source] || source}
                                    </span>
                                ) : null}
                                {hasUnsavedChanges ? (
                                    <span className="badge badge-warning" role="status">
                                        {locale === 'en-US' ? 'Unsaved changes' : '有未保存修改'}
                                    </span>
                                ) : null}
                            </div>
                        )}
                        actions={(
                            <>
                                {isUsingPageServer && hasServers ? (
                                    <PageServerSelector
                                        servers={serverList}
                                        value={targetServerId}
                                        onChange={handleSwitchPageServer}
                                        label={copy.serverSelectorLabel}
                                        placeholder={copy.serverPlaceholder}
                                    />
                                ) : null}
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={loadConfig}
                                    disabled={loading}
                                >
                                    <HiOutlineArrowPath className={loading ? 'spinning' : ''} />
                                    {copy.refresh}
                                </button>
                            </>
                        )}
                    />
                ) : null}

                {!hasTargetServer ? (
                    <EmptyState
                        icon={activeSuiServer || hasOnlySuiServers ? <HiOutlineExclamationTriangle /> : <HiOutlineCommandLine />}
                        title={activeSuiServer
                            ? copy.suiActiveTitle
                            : (hasDraftServer ? copy.confirmServerTitle : copy.selectServer)}
                        subtitle={activeSuiServer
                            ? copy.suiActiveHint(activeSuiServer.name || activeSuiServer.url || '')
                            : hasOnlySuiServers
                                ? copy.suiOnlyHint
                                : (hasServers ? (hasDraftServer ? copy.confirmServerHint : copy.selectServerHint) : copy.noServersHint)}
                        surface
                        action={hasOnlySuiServers ? undefined : serverSelectionAction}
                    />
                ) : (
                    <div className="card xray-workbench">
                        <div
                            className="tabs xray-tabs"
                            role="tablist"
                            aria-label={copy.title}
                            onKeyDown={(e) => handleRovingTabKeyDown(e, ROVING_TABS, activeTab, setActiveTab)}
                        >
                            {TABS.map((tab) => {
                                const isActive = activeTab === tab;
                                return (
                                    <button
                                        key={tab}
                                        id={`xray-tab-${tab}`}
                                        type="button"
                                        className={`tab ${isActive ? 'active' : ''}`}
                                        role="tab"
                                        aria-selected={isActive}
                                        tabIndex={isActive ? 0 : -1}
                                        onClick={() => setActiveTab(tab)}
                                    >
                                        {copy.sectionLabels[tab]}
                                    </button>
                                );
                            })}
                        </div>

                        {loading && !snapshot ? (
                            <EmptyState
                                title={copy.loadingTitle}
                                size="compact"
                                icon={<span className="spinner spinner-20" aria-hidden="true" />}
                            />
                        ) : !snapshot ? (
                            <EmptyState
                                icon={<HiOutlineExclamationTriangle />}
                                size="compact"
                                title={copy.loadError}
                                subtitle={locale === 'en-US'
                                    ? 'Unable to connect to the target node. Check node connectivity and try again.'
                                    : '暂时无法读取该节点的 Xray 配置，请确认节点在线后重试。'}
                                action={(
                                    <button type="button" className="btn btn-secondary btn-sm" onClick={loadConfig}>
                                        <HiOutlineArrowPath /> {copy.refresh}
                                    </button>
                                )}
                            />
                        ) : null}

                        {snapshot ? (
                            <div
                                className="xray-tab-panel"
                                role="tabpanel"
                                aria-labelledby={`xray-tab-${activeTab}`}
                            >
                                {activeTab === 'routing' && (
                                    <RoutingRulesEditor
                                        locale={locale}
                                        value={snapshot.routing}
                                        onSave={(payload) => handleSave('routing', payload)}
                                        onDirtyChange={setHasUnsavedChanges}
                                        saving={saving}
                                    />
                                )}
                                {activeTab === 'outbounds' && (
                                    <OutboundsEditor
                                        locale={locale}
                                        value={snapshot.outbounds}
                                        onSave={(payload) => handleSave('outbounds', payload)}
                                        onDirtyChange={setHasUnsavedChanges}
                                        saving={saving}
                                    />
                                )}
                                {activeTab === 'dns' && (
                                    <DnsEditor
                                        locale={locale}
                                        value={snapshot.dns}
                                        onSave={(payload) => handleSave('dns', payload)}
                                        onDirtyChange={setHasUnsavedChanges}
                                        saving={saving}
                                    />
                                )}
                                {activeTab === 'balancers' && (
                                    <BalancersEditor
                                        locale={locale}
                                        value={snapshot.balancers}
                                        onSave={(payload) => handleSave('balancers', payload)}
                                        onDirtyChange={setHasUnsavedChanges}
                                        saving={saving}
                                    />
                                )}
                                {activeTab === 'log' && (
                                    <LogEditor
                                        locale={locale}
                                        value={template?.log}
                                        onSave={(payload) => handleSave('log', payload)}
                                        onDirtyChange={setHasUnsavedChanges}
                                        saving={saving}
                                    />
                                )}
                                {activeTab === 'policy' && (
                                    <PolicyEditor
                                        locale={locale}
                                        value={template?.policy}
                                        onSave={(payload) => handleSave('policy', payload)}
                                        onDirtyChange={setHasUnsavedChanges}
                                        saving={saving}
                                    />
                                )}
                                {activeTab === 'advanced' && (
                                    <AdvancedEditor
                                        locale={locale}
                                        value={template}
                                        onSave={(payload) => handleSave('template', payload)}
                                        onDirtyChange={setHasUnsavedChanges}
                                        saving={saving}
                                    />
                                )}
                            </div>
                        ) : null}
                    </div>
                )}
            </div>
        </>
    );
}
