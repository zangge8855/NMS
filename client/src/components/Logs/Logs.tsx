import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useServer } from '../../contexts/ServerContext';
import { useI18n } from '../../contexts/LanguageContext';
import api from '../../api/client';
import Header from '../Layout/Header';
import {
    HiOutlineArrowDownTray,
    HiOutlineArrowPath,
    HiOutlineDocumentText,
    HiOutlineFunnel,
    HiOutlinePauseCircle,
    HiOutlinePlayCircle,
    HiOutlineSignal,
    HiOutlineServerStack,
    HiOutlineTrash,
    HiOutlineExclamationTriangle,
    HiOutlineArrowsPointingOut,
    HiOutlineArrowsPointingIn,
} from 'react-icons/hi2';
import toast from 'react-hot-toast';
import EmptyState from '../UI/EmptyState';
import PageToolbar from '../UI/PageToolbar';
import SectionHeader from '../UI/SectionHeader';
import CopyFeedbackButton from '../UI/CopyFeedbackButton';
import VirtualList from '../UI/VirtualList';
import { readSessionSnapshot, writeSessionSnapshot } from '../../utils/sessionSnapshot';
import { getErrorMessage } from '../../utils/format';

const LOGS_SNAPSHOT_TTL_MS = 2 * 60_000;

function buildLogsSnapshotKey({ activeServerId, source }: { activeServerId?: string | number | null; source?: string }) {
    return `logs_viewer_v1:${String(activeServerId || '').trim() || 'none'}:${String(source || 'panel').trim() || 'panel'}`;
}

function readLogsSnapshot(snapshotKey: string) {
    const snapshot = readSessionSnapshot<any>(snapshotKey, {
        maxAgeMs: LOGS_SNAPSHOT_TTL_MS,
        fallback: null,
    });
    if (!snapshot || typeof snapshot !== 'object') return null;

    return {
        logs: Array.isArray(snapshot?.logs) ? snapshot.logs : [],
        fetchSummary: snapshot?.fetchSummary || null,
    };
}

// sing-box (s-ui) prints bare upper-case levels: "2026-03-10 07:04:45 WARN [tag] ..."
const BARE_LEVEL_PATTERN = /(?:^|\s)(FATAL|PANIC|ERROR|WARN|WARNING|INFO|DEBUG|TRACE)(?=\s|:|$)/;

function detectLogLevel(line: string) {
    const lower = line.toLowerCase();
    if (lower.includes('[error]') || lower.includes('error:') || lower.includes('level=error')) return 'error';
    if (lower.includes('[warning]') || lower.includes('[warn]') || lower.includes('warn:') || lower.includes('level=warning')) return 'warning';
    if (lower.includes('[info]') || lower.includes('level=info')) return 'info';
    if (lower.includes('[debug]') || lower.includes('level=debug')) return 'debug';
    const bare = BARE_LEVEL_PATTERN.exec(line)?.[1];
    if (bare === 'FATAL' || bare === 'PANIC' || bare === 'ERROR') return 'error';
    if (bare === 'WARN' || bare === 'WARNING') return 'warning';
    if (bare === 'INFO') return 'info';
    if (bare === 'DEBUG' || bare === 'TRACE') return 'debug';
    return 'none';
}

function levelColor(line: string) {
    const level = detectLogLevel(line);
    if (level === 'error') return 'var(--accent-danger)';
    if (level === 'warning') return 'var(--accent-warning)';
    if (level === 'info') return 'var(--text-secondary)';
    if (level === 'debug') return 'var(--text-muted)';
    return 'var(--text-secondary)';
}

function lineMatchesLevel(line: string, level?: string) {
    if (!level) return true;
    return detectLogLevel(line) === level;
}

function escapeRegExp(value: string) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function renderHighlightedLine(line: string, keyword?: string) {
    const text = String(line || '');
    const query = String(keyword || '').trim();
    if (!query) return text;
    const matcher = new RegExp(`(${escapeRegExp(query)})`, 'ig');
    const parts = text.split(matcher);
    return parts.map((part, index) => (
        part.toLowerCase() === query.toLowerCase()
            ? <mark key={`${part}-${index}`} className="log-mark">{part}</mark>
            : <React.Fragment key={`${part}-${index}`}>{part}</React.Fragment>
    ));
}

interface LogLineProps {
    line: string;
    showServer?: boolean;
    serverName?: string;
    highlight?: string;
    index: number;
}

function LogLine({ line, showServer, serverName, highlight, index }: LogLineProps) {
    const color = levelColor(line);
    const level = detectLogLevel(line);
    return (
        <div
            className={`log-line log-line-dynamic ${showServer && serverName ? 'has-server' : 'no-server'}`}
            style={{ '--log-line-color': color } as React.CSSProperties}
            data-level={level}
        >
            <span className="log-line-index">{String(index + 1).padStart(3, '0')}</span>
            {showServer && serverName && (
                <span className="badge badge-neutral badge-tiny">
                    {serverName}
                </span>
            )}
            <span className="log-line-content">{renderHighlightedLine(line, highlight)}</span>
        </div>
    );
}

function extractLogTimestamp(line: string) {
    const text = String(line || '');
    const isoMatch = text.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/);
    if (isoMatch) {
        const ts = new Date(isoMatch[0]).getTime();
        if (Number.isFinite(ts)) return ts;
    }

    const localMatch = text.match(/\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}:\d{2}/);
    if (localMatch) {
        const normalized = localMatch[0].replace(/\//g, '-');
        const ts = new Date(normalized).getTime();
        if (Number.isFinite(ts)) return ts;
    }

    return null;
}

export interface LogEntry {
    line: string;
    serverName?: string;
    sortTs?: number | null;
    seq?: number;
}

export interface LogsProps {
    embedded?: boolean;
    sourceMode?: 'auto' | 'panel' | 'system' | 'xray' | string;
    displayLabel?: string;
}

export default function Logs({ embedded = false, sourceMode = 'auto', displayLabel = '' }: LogsProps) {
    const { activeServerId, activeServer, servers } = useServer();
    const { t, locale } = useI18n();
    const isGlobal = activeServerId === 'global';
    const lockedSourceMode = ['auto', 'panel', 'system', 'xray'].includes(sourceMode) ? sourceMode : 'auto';
    const logLevels = useMemo(() => ([
        { value: '', label: t('pages.logs.levelAll') },
        { value: 'debug', label: t('pages.logs.levelDebug') },
        { value: 'info', label: t('pages.logs.levelInfo') },
        { value: 'warning', label: t('pages.logs.levelWarning') },
        { value: 'error', label: t('pages.logs.levelError') },
        { value: 'none', label: t('pages.logs.levelNone') },
    ]), [t]);
    const isSuiNode = !isGlobal && String((activeServer as any)?.panelType || '').trim().toLowerCase() === 'sui';
    const logSources = useMemo(() => ([
        { value: 'panel', label: t('pages.logs.sourcePanel') },
        { value: 'xray', label: isSuiNode ? (locale === 'en-US' ? 'sing-box Logs' : 'sing-box 日志') : t('pages.logs.sourceXray') },
        { value: 'system', label: t('pages.logs.sourceSystem') },
    ]), [isSuiNode, locale, t]);
    const initialResolvedSource = lockedSourceMode === 'auto' ? 'panel' : lockedSourceMode;
    const initialSnapshotKey = buildLogsSnapshotKey({
        activeServerId,
        source: initialResolvedSource,
    });
    const logsBootstrapRef = useRef(readLogsSnapshot(initialSnapshotKey));
    const hydratedSnapshotKeyRef = useRef('');
    const logRequestIdRef = useRef(0);
    const [scopeSnapshotState, setScopeSnapshotState] = useState(() => ({
        key: initialSnapshotKey,
        hasSnapshot: logsBootstrapRef.current != null,
    }));

    // State
    const [logs, setLogs] = useState<LogEntry[]>(() => logsBootstrapRef.current?.logs || []);
    const [loading, setLoading] = useState(() => logsBootstrapRef.current == null);
    const [refreshing, setRefreshing] = useState(false);
    const [keywords, setKeywords] = useState('');
    const [levelFilter, setLevelFilter] = useState('');
    const [selectedSource, setSelectedSource] = useState('panel');
    const [count, setCount] = useState(100);
    const [fetchSummary, setFetchSummary] = useState<any>(() => logsBootstrapRef.current?.fetchSummary || null);
    const [autoScrollEnabled, setAutoScrollEnabled] = useState(true);
    const [liveTailEnabled, setLiveTailEnabled] = useState(false);
    const [wrapLines, setWrapLines] = useState(true);
    const [immersiveMode, setImmersiveMode] = useState(false);

    // Global mode: server selection
    const [selectedServerIds, setSelectedServerIds] = useState<any[]>(() => (
        activeServerId === 'global' ? servers.map((server) => server.id) : []
    ));
    const hasInitializedGlobalSelectionRef = useRef(activeServerId === 'global' && servers.length > 0);

    // Only auto-select all servers the first time we enter global mode.
    // After that, an empty selection is treated as an intentional filter state.
    useEffect(() => {
        if (!isGlobal) {
            hasInitializedGlobalSelectionRef.current = false;
            return;
        }

        const availableServerIds = servers.map((server) => server.id);
        if (availableServerIds.length === 0) {
            setSelectedServerIds((prev) => (prev.length === 0 ? prev : []));
            return;
        }

        if (!hasInitializedGlobalSelectionRef.current) {
            hasInitializedGlobalSelectionRef.current = true;
            setSelectedServerIds((prev) => {
                const preserved = prev.filter((id) => availableServerIds.includes(id));
                const next = preserved.length > 0 ? preserved : availableServerIds;
                if (next.length === prev.length && next.every((id, index) => id === prev[index])) {
                    return prev;
                }
                return next;
            });
            return;
        }

        setSelectedServerIds((prev) => {
            const next = prev.filter((id) => availableServerIds.includes(id));
            if (next.length === prev.length && next.every((id, index) => id === prev[index])) {
                return prev;
            }
            return next;
        });
    }, [isGlobal, servers]);

    const logContainerRef = useRef<HTMLDivElement | null>(null);
    const resolvedSource = lockedSourceMode === 'auto'
        ? selectedSource
        : lockedSourceMode;
    const logsSnapshotKey = useMemo(() => buildLogsSnapshotKey({
        activeServerId,
        source: resolvedSource,
    }), [activeServerId, resolvedSource]);
    const activeSourceMeta = logSources.find((item) => item.value === resolvedSource) || logSources[0];
    const activeLevelMeta = logLevels.find((item) => item.value === levelFilter) || null;
    const sourceLabel = String(displayLabel || '').trim() || (
        activeSourceMeta.label || t('pages.logs.sourcePanel')
    );
    const tRef = useRef(t);
    tRef.current = t;
    const localeRef = useRef(locale);
    localeRef.current = locale;
    const sourceLabelRef = useRef(sourceLabel);
    sourceLabelRef.current = sourceLabel;
    const activeServerNameRef = useRef(activeServer?.name || '');
    activeServerNameRef.current = activeServer?.name || '';
    const serversRef = useRef(servers);
    serversRef.current = servers;
    const logsSnapshotKeyRef = useRef(logsSnapshotKey);
    logsSnapshotKeyRef.current = logsSnapshotKey;
    // Reuse the shared form surface and rounded tokens so controls stay visually consistent.
    const filterSelectClassName = 'form-select rounded-lg';
    const keywordInputClassName = 'form-input rounded-lg logs-keyword-input';
    const serverCheckboxClassName = 'checkbox-14 rounded';

    const fetchSingleLogs = useCallback(async (options: { preserveCurrent?: boolean; force?: boolean } = {}) => {
        if (!activeServerId || activeServerId === 'global') {
            logRequestIdRef.current += 1;
            return;
        }
        const requestSnapshotKey = logsSnapshotKeyRef.current;
        const preserveCurrent = options.preserveCurrent === true;
        const requestId = logRequestIdRef.current + 1;
        logRequestIdRef.current = requestId;
        if (!preserveCurrent) {
            setLoading(true);
        } else {
            setRefreshing(true);
        }
        if (!preserveCurrent) {
            setFetchSummary(null);
        }
        try {
            const res = await api.get(`/servers/${encodeURIComponent(activeServerId)}/logs`, {
                params: {
                    source: resolvedSource,
                    count,
                    ...(options.force ? { refresh: 'true' } : {}),
                },
            });
            if (requestId !== logRequestIdRef.current) return;
            hydratedSnapshotKeyRef.current = requestSnapshotKey;
            const payload = res.data?.obj || {};
            const error = payload?.error && typeof payload.error === 'object' ? payload.error : null;
            if (error) {
                if (!preserveCurrent) {
                    setLogs([]);
                }
                setFetchSummary({
                    tone: 'danger',
                    message: tRef.current('pages.logs.loadFailed', {
                        source: sourceLabelRef.current,
                        message: String(error.message || tRef.current('pages.logs.unknownError')).trim(),
                    }),
                });
                return;
            }
            const lines = Array.isArray(payload.lines) ? payload.lines : [];
            setLogs(lines.map((line: string) => ({ line, serverName: activeServerNameRef.current || '' })));
            if (payload.supported === false || payload.warning) {
                setFetchSummary({
                    tone: payload.supported === false ? 'warning' : 'info',
                    message: payload.warning || tRef.current('pages.logs.sourceUnsupported', { source: sourceLabelRef.current }),
                });
            } else {
                setFetchSummary(null);
            }
        } catch (err) {
            if (requestId !== logRequestIdRef.current) return;
            const message = getErrorMessage(err, tRef.current('pages.logs.unknownError'), localeRef.current);
            toast.error(tRef.current('pages.logs.fetchFailed', { message }));
            setFetchSummary({
                tone: 'danger',
                message: tRef.current('pages.logs.loadFailed', { source: sourceLabelRef.current, message }),
            });
            if (!preserveCurrent) {
                setLogs([]);
            }
        } finally {
            if (requestId === logRequestIdRef.current) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [activeServerId, count, resolvedSource]);

    const fetchGlobalLogs = useCallback(async (options: { preserveCurrent?: boolean; force?: boolean } = {}) => {
        const requestSnapshotKey = logsSnapshotKeyRef.current;
        const preserveCurrent = options.preserveCurrent === true;
        const requestId = logRequestIdRef.current + 1;
        logRequestIdRef.current = requestId;
        if (!isGlobal || selectedServerIds.length === 0) {
            if (!preserveCurrent) {
                setLogs([]);
            }
            setFetchSummary({
                tone: 'info',
                message: tRef.current('pages.logs.selectNodeHint'),
            });
            setLoading(false);
            setRefreshing(false);
            return;
        }
        if (!preserveCurrent) {
            setLoading(true);
            setFetchSummary(null);
        } else {
            setRefreshing(true);
        }
        try {
            const targetServers = serversRef.current.filter((s) => selectedServerIds.includes(s.id));
            const perServerCount = Math.max(1, Math.ceil(count / targetServers.length));
            const res = await api.get('/servers/logs/snapshot', {
                params: {
                    serverIds: targetServers.map((server) => server.id).join(','),
                    source: resolvedSource,
                    count: perServerCount,
                    ...(options.force ? { refresh: 'true' } : {}),
                },
            });
            if (requestId !== logRequestIdRef.current) return;
            hydratedSnapshotKeyRef.current = requestSnapshotKey;
            const items = Array.isArray(res.data?.obj?.items) ? res.data.obj.items : [];
            const allLogs: LogEntry[] = [];
            const failedServers: string[] = [];
            for (const item of items) {
                const lines = Array.isArray(item?.lines) ? item.lines : [];
                const serverName = String(item?.serverName || '').trim();
                const error = item?.error && typeof item.error === 'object' ? item.error : null;
                if (error) {
                    failedServers.push(error.message || tRef.current('comp.common.unknownError'));
                    continue;
                }
                allLogs.push(...lines.map((line: string, index: number) => ({
                    line,
                    serverName,
                    sortTs: extractLogTimestamp(line),
                    seq: index,
                })));
            }
            allLogs.sort((left, right) => {
                if (left.sortTs !== null && right.sortTs !== null && left.sortTs !== right.sortTs && left.sortTs !== undefined && right.sortTs !== undefined) {
                    return left.sortTs - right.sortTs;
                }
                return (left.seq ?? 0) - (right.seq ?? 0);
            });
            setLogs(allLogs);
            if (failedServers.length > 0) {
                setFetchSummary({
                    tone: 'warning',
                    message: tRef.current('pages.logs.partialFailed', {
                        source: sourceLabelRef.current,
                        failed: failedServers.length,
                        total: targetServers.length,
                    }),
                });
            } else {
                setFetchSummary(null);
            }
        } catch (err) {
            if (requestId !== logRequestIdRef.current) return;
            const message = getErrorMessage(err, tRef.current('pages.logs.unknownError'), localeRef.current);
            toast.error(tRef.current('pages.logs.globalFetchFailed', { message }));
            setFetchSummary({
                tone: 'danger',
                message: tRef.current('pages.logs.globalLoadFailed', {
                    source: sourceLabelRef.current,
                    message,
                }),
            });
            if (!preserveCurrent) {
                setLogs([]);
            }
        } finally {
            if (requestId === logRequestIdRef.current) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [isGlobal, selectedServerIds, count, resolvedSource]);

    const fetchLogs = isGlobal ? fetchGlobalLogs : fetchSingleLogs;
    const logRequestPending = loading || refreshing;

    useEffect(() => {
        hydratedSnapshotKeyRef.current = '';
        const snapshot = readLogsSnapshot(logsSnapshotKey);
        const nextHasSnapshot = snapshot != null;
        logsBootstrapRef.current = snapshot;
        setLogs(snapshot?.logs || []);
        setFetchSummary(snapshot?.fetchSummary || null);
        setLoading(snapshot == null);
        setScopeSnapshotState((prev) => (
            prev.key === logsSnapshotKey && prev.hasSnapshot === nextHasSnapshot
                ? prev
                : { key: logsSnapshotKey, hasSnapshot: nextHasSnapshot }
        ));
    }, [logsSnapshotKey]);

    useEffect(() => {
        if (!activeServerId || scopeSnapshotState.key !== logsSnapshotKey) return;
        fetchLogs({ preserveCurrent: scopeSnapshotState.hasSnapshot });
    }, [activeServerId, fetchLogs, logsSnapshotKey, scopeSnapshotState]);

    useEffect(() => {
        if (!activeServerId || hydratedSnapshotKeyRef.current !== logsSnapshotKey) return;
        writeSessionSnapshot(logsSnapshotKey, {
            logs,
            fetchSummary,
        });
    }, [activeServerId, fetchSummary, logs, logsSnapshotKey]);

    useEffect(() => {
        if (autoScrollEnabled && logContainerRef.current) {
            logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
        }
    }, [autoScrollEnabled, logs]);

    useEffect(() => {
        const handlePageRefresh = (event: Event) => {
            event.preventDefault();
            fetchLogs({ preserveCurrent: true, force: true });
        };
        window.addEventListener('nms:page-refresh', handlePageRefresh);
        return () => window.removeEventListener('nms:page-refresh', handlePageRefresh);
    }, [fetchLogs]);

    useEffect(() => {
        if (!liveTailEnabled || !activeServerId) return undefined;
        const timer = window.setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            void fetchLogs({ preserveCurrent: true, force: true });
        }, 5000);
        return () => window.clearInterval(timer);
    }, [activeServerId, fetchLogs, liveTailEnabled]);

    useEffect(() => {
        if (!immersiveMode) return undefined;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setImmersiveMode(false);
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [immersiveMode]);

    const filteredLogs = useMemo(() => {
        let result = logs;
        if (keywords.trim()) {
            const kw = keywords.toLowerCase();
            result = result.filter((entry) => entry.line.toLowerCase().includes(kw));
        }
        if (levelFilter) {
            result = result.filter((entry) => lineMatchesLevel(entry.line, levelFilter));
        }
        return result;
    }, [keywords, levelFilter, logs]);

    const copiedLogText = useMemo(() => {
        return filteredLogs.map((entry) => (
            isGlobal ? `[${entry.serverName}] ${entry.line}` : entry.line
        )).join('\n');
    }, [filteredLogs, isGlobal]);

    const logLevelSummary = useMemo(() => {
        const counts: Record<string, number> = {
            error: 0,
            warning: 0,
            info: 0,
            debug: 0,
            none: 0,
        };

        filteredLogs.forEach((entry) => {
            const level = detectLogLevel(entry.line);
            counts[level] = (counts[level] || 0) + 1;
        });

        return [
            { value: 'error', label: t('pages.logs.levelError'), count: counts.error },
            { value: 'warning', label: t('pages.logs.levelWarning'), count: counts.warning },
            { value: 'info', label: t('pages.logs.levelInfo'), count: counts.info },
            { value: 'debug', label: t('pages.logs.levelDebug'), count: counts.debug },
            { value: 'none', label: t('pages.logs.levelNone'), count: counts.none },
        ].filter((item) => item.count > 0);
    }, [filteredLogs, t]);

    const shouldVirtualizeLogs = filteredLogs.length > 180 && !wrapLines;

    const clearViewer = () => {
        setLogs([]);
        setFetchSummary({
            tone: 'info',
            message: t('pages.logs.viewerCleared'),
        });
    };

    const exportLogsFile = () => {
        if (!copiedLogText.trim()) {
            toast.error(locale === 'en-US' ? 'No log lines to export' : '当前没有可导出的日志内容');
            return;
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const targetSlug = isGlobal ? 'cluster' : String(activeServer?.name || activeServerId || 'node').replace(/[^a-zA-Z0-9_-]+/g, '_');
        const filename = `nms-${targetSlug}-${resolvedSource}-${stamp}.log`;
        const blob = new Blob([`${copiedLogText}\n`], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast.success(locale === 'en-US' ? `Exported ${filename}` : `已导出 ${filename}`);
    };

    const toggleServer = (serverId: any) => {
        setSelectedServerIds((prev) =>
            prev.includes(serverId)
                ? prev.filter((id) => id !== serverId)
                : [...prev, serverId]
        );
    };

    const selectAllServers = () => setSelectedServerIds(servers.map((s) => s.id));
    const selectNoneServers = () => setSelectedServerIds([]);

    return (
        <>
            {!embedded && (
                <Header
                    title={isGlobal ? `${t('pages.logs.clusterPrefix')}${sourceLabel}`.trim() : sourceLabel}
                    icon={<HiOutlineDocumentText />}
                />
            )}
            <div className={`${embedded ? '' : 'page-content page-content--wide page-enter '}logs-page${immersiveMode ? ' logs-page-immersive' : ''}`.trim()}>
                {/* Toolbar */}
                <PageToolbar
                    className="card mb-4 logs-toolbar"
                    main={(
                        <>
                            <HiOutlineFunnel className="text-muted" />
                            <select name="logsLevelFilter"
                                className={`${filterSelectClassName} w-120`}
                                aria-label={locale === 'en-US' ? 'Log level' : '日志级别'}
                                value={levelFilter}
                                onChange={(e) => setLevelFilter(e.target.value)}
                            >
                                {logLevels.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
                            </select>

                            <select name="logsCount"
                                className={`${filterSelectClassName} w-120`}
                                aria-label={locale === 'en-US' ? 'Line count' : '显示行数'}
                                value={count}
                                onChange={(e) => setCount(Number(e.target.value))}
                            >
                                <option value={50}>{t('pages.logs.lineOption', { count: 50 })}</option>
                                <option value={100}>{t('pages.logs.lineOption', { count: 100 })}</option>
                                <option value={200}>{t('pages.logs.lineOption', { count: 200 })}</option>
                                <option value={500}>{t('pages.logs.lineOption', { count: 500 })}</option>
                            </select>

                            {lockedSourceMode === 'auto' && (
                                <select name="logsSelectedSource"
                                    className={`${filterSelectClassName} w-140`}
                                    aria-label={locale === 'en-US' ? 'Log source' : '日志来源'}
                                    value={selectedSource}
                                    onChange={(e) => setSelectedSource(e.target.value)}
                                >
                                    {logSources.map((item) => (
                                        <option key={item.value} value={item.value}>{item.label}</option>
                                    ))}
                                </select>
                            )}

                            <input name="logsLogsKeywordPlaceholder"
                                className={keywordInputClassName}
                                aria-label={t('pages.logs.keywordPlaceholder')}
                                placeholder={t('pages.logs.keywordPlaceholder')}
                                value={keywords}
                                onChange={(e) => setKeywords(e.target.value)}
                            />
                        </>
                    )}
                    actions={(
                        <>
                            <div className="logs-toolbar-toggle-group" role="group" aria-label={locale === 'en-US' ? 'Viewer controls' : '查看控制'}>
                                <button
                                    type="button"
                                    className={`btn btn-sm ${liveTailEnabled ? 'btn-primary' : 'btn-secondary'}`}
                                    aria-pressed={liveTailEnabled}
                                    onClick={() => setLiveTailEnabled((value) => !value)}
                                    title={locale === 'en-US'
                                        ? (liveTailEnabled ? 'Stop 5s auto-refresh live tail' : 'Start 5s auto-refresh live tail')
                                        : (liveTailEnabled ? '停止每 5 秒实时追踪' : '开启每 5 秒实时追踪')}
                                >
                                    <HiOutlineSignal />
                                    {locale === 'en-US' ? (liveTailEnabled ? 'Live (5s)' : 'Live Tail') : (liveTailEnabled ? '实时追踪中' : '实时追踪')}
                                </button>
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    aria-pressed={!autoScrollEnabled}
                                    onClick={() => setAutoScrollEnabled((value) => !value)}
                                    title={autoScrollEnabled ? t('pages.logs.pauseScrollTitle') : t('pages.logs.resumeScrollTitle')}
                                >
                                    {autoScrollEnabled ? <HiOutlinePauseCircle /> : <HiOutlinePlayCircle />}
                                    {autoScrollEnabled ? t('pages.logs.pauseScroll') : t('pages.logs.resumeScroll')}
                                </button>
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    aria-pressed={wrapLines}
                                    onClick={() => setWrapLines((value) => !value)}
                                    title={wrapLines ? t('pages.logs.wrapDisableTitle') : t('pages.logs.wrapEnableTitle')}
                                >
                                    {wrapLines ? t('pages.logs.wrapEnabled') : t('pages.logs.wrapDisabled')}
                                </button>
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    aria-pressed={immersiveMode}
                                    onClick={() => setImmersiveMode((value) => !value)}
                                    title={immersiveMode ? t('pages.logs.immersiveExitTitle') : t('pages.logs.immersiveEnterTitle')}
                                >
                                    {immersiveMode ? <HiOutlineArrowsPointingIn /> : <HiOutlineArrowsPointingOut />}
                                    {immersiveMode ? t('pages.logs.immersiveExit') : t('pages.logs.immersiveEnter')}
                                </button>
                            </div>
                            <div className="logs-toolbar-primary-group">
                                <button type="button" className="btn btn-secondary btn-sm" onClick={clearViewer} title={t('pages.logs.clearViewTitle')}>
                                    <HiOutlineTrash /> {t('pages.logs.clearView')}
                                </button>
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={exportLogsFile}
                                    disabled={filteredLogs.length === 0}
                                    title={locale === 'en-US' ? 'Download filtered logs as .log' : '导出当前筛选日志为 .log 文件'}
                                >
                                    <HiOutlineArrowDownTray /> {locale === 'en-US' ? 'Export .log' : '导出 .log'}
                                </button>
                                <CopyFeedbackButton
                                    className="btn btn-secondary btn-sm"
                                    text={copiedLogText}
                                    successText={t('pages.logs.copySuccess')}
                                    errorText={t('pages.logs.copyError')}
                                    title={t('pages.logs.copyTitle')}
                                >
                                    {t('pages.logs.copy')}
                                </CopyFeedbackButton>
                                <button type="button" className="btn btn-primary btn-sm" onClick={() => fetchLogs({ force: true })} disabled={logRequestPending}>
                                    <HiOutlineArrowPath className={logRequestPending ? 'spinning' : ''} />
                                    {logRequestPending ? t('pages.logs.loading') : t('pages.logs.refresh')}
                                </button>
                            </div>
                        </>
                    )}
                />

                {/* Global Mode: Server Selector */}
                {isGlobal && (
                    <div className="card mb-4 logs-server-card">
                        <SectionHeader
                            className="card-header card-header-flat-tight section-header section-header--compact"
                            title={(
                                <div className="flex items-center gap-8">
                                    <HiOutlineServerStack className="text-muted" />
                                    <span className="card-title text-sm">{t('pages.logs.serverSelection')}</span>
                                </div>
                            )}
                            meta={(
                                <span className="text-sm text-muted">
                                    {t('pages.logs.selectedServers', { selected: selectedServerIds.length, total: servers.length })}
                                </span>
                            )}
                            actions={(
                                <>
                                    <button type="button" className="btn btn-ghost btn-sm" onClick={selectAllServers}>{t('pages.logs.selectAll')}</button>
                                    <button type="button" className="btn btn-ghost btn-sm" onClick={selectNoneServers}>{t('pages.logs.clearSelection')}</button>
                                </>
                            )}
                        />
                        <div className="log-server-chips">
                            {servers.map((server) => (
                                <label
                                    key={server.id}
                                    className={`flex items-center gap-4 server-chip ${selectedServerIds.includes(server.id) ? 'active' : ''}`}
                                >
                                    <input name="logsField"
                                        type="checkbox"
                                        checked={selectedServerIds.includes(server.id)}
                                        onChange={() => toggleServer(server.id)}
                                        className={serverCheckboxClassName}
                                    />
                                    <span className="text-sm">{server.name}</span>
                                </label>
                            ))}
                        </div>
                    </div>
                )}

                {fetchSummary?.message && (
                    <div
                        className="card mb-4 logs-summary-card"
                        data-tone={fetchSummary.tone || 'warning'}
                    >
                        <SectionHeader
                            className="card-header card-header-flat-tight section-header section-header--compact"
                            title={(
                                <div className="flex items-center gap-8">
                                    <HiOutlineExclamationTriangle className="logs-summary-icon" />
                                    <span className="text-sm">{fetchSummary.message}</span>
                                </div>
                            )}
                        />
                    </div>
                )}

                {/* Log Viewer */}
                <div className="card flex-1 logs-viewer-card">
                    <SectionHeader
                        compact divider
                        title={(
                            <div className="flex items-center gap-8 flex-wrap">
                                <HiOutlineDocumentText className="text-muted" />
                                <span className="card-title">{sourceLabel}</span>
                                {sourceLabel !== activeSourceMeta.label ? <span className="badge badge-neutral">{activeSourceMeta.label}</span> : null}
                                {levelFilter && activeLevelMeta && <span className="badge badge-info">{t('pages.logs.levelBadge', { level: activeLevelMeta.label })}</span>}
                            </div>
                        )}
                        meta={(
                            <div className="logs-viewer-meta">
                                <span className="text-sm text-muted">{t('pages.logs.lineCount', { count: filteredLogs.length })}</span>
                                <span className={`logs-scroll-chip ${autoScrollEnabled ? 'is-live' : 'is-paused'}`}>
                                    {autoScrollEnabled ? t('pages.logs.autoScroll') : t('pages.logs.paused')}
                                </span>
                            </div>
                        )}
                    />
                    {logLevelSummary.length > 0 ? (
                        <div className="logs-level-summary" role="toolbar" aria-label={locale === 'en-US' ? 'Log level quick filters' : '日志级别快捷筛选'}>
                            {logLevelSummary.map((item) => (
                                <button
                                    key={item.value}
                                    type="button"
                                    className={`logs-level-chip logs-level-chip--${item.value}${levelFilter === item.value ? ' is-active' : ''}`}
                                    aria-pressed={levelFilter === item.value}
                                    onClick={() => setLevelFilter((current) => (current === item.value ? '' : item.value))}
                                >
                                    <span className="logs-level-chip-label">{item.label}</span>
                                    <span className="logs-level-chip-count">{item.count}</span>
                                </button>
                            ))}
                        </div>
                    ) : null}
                    <div
                        ref={shouldVirtualizeLogs ? undefined : logContainerRef}
                        className={`log-container log-pane ${wrapLines ? 'is-wrapped' : 'is-nowrap'}`}
                        role="log"
                        aria-live="off"
                        tabIndex={0}
                        aria-label={sourceLabel}
                    >
                        {loading && filteredLogs.length === 0 ? (
                            <EmptyState
                                title={t('pages.logs.loadingLogs')}
                                size="compact"
                                icon={<span className="spinner spinner-20" aria-hidden="true" />}
                            />
                        ) : filteredLogs.length === 0 ? (
                            <EmptyState
                                title={t('pages.logs.empty')}
                                subtitle={t('pages.logs.emptySubtitle')}
                                size="compact"
                                icon={<HiOutlineDocumentText />}
                                action={(
                                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => fetchLogs({ preserveCurrent: false })} disabled={logRequestPending}>
                                        <HiOutlineArrowPath /> {t('pages.logs.refresh')}
                                    </button>
                                )}
                            />
                        ) : shouldVirtualizeLogs ? (
                            <VirtualList
                                ref={logContainerRef}
                                className="logs-virtual-list"
                                innerClassName="logs-virtual-list-inner"
                                items={filteredLogs}
                                itemSize={wrapLines ? 56 : 38}
                                overscan={10}
                                ariaLabel={locale === 'en-US' ? 'Virtualized log list' : '虚拟日志列表'}
                                renderItem={(entry, index) => (
                                    <LogLine
                                        line={entry.line}
                                        showServer={isGlobal}
                                        serverName={entry.serverName}
                                        highlight={keywords}
                                        index={index}
                                    />
                                )}
                                getKey={(entry, index) => `${entry.serverName || 'single'}-${index}-${entry.line}`}
                            />
                        ) : (
                            filteredLogs.map((entry, index) => (
                                <LogLine
                                    key={index}
                                    line={entry.line}
                                    showServer={isGlobal}
                                    serverName={entry.serverName}
                                    highlight={keywords}
                                    index={index}
                                />
                            ))
                        )}
                    </div>
                </div>
            </div>
        </>
    );
}
