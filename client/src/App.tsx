import React, { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Routes, Route, Navigate, useParams, useLocation } from 'react-router-dom';
import { useAuth } from './contexts/AuthContext';
import { ServerProvider } from './contexts/ServerContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { NotificationProvider } from './contexts/NotificationContext';
import { Toaster } from 'react-hot-toast';
import useMediaQuery from './hooks/useMediaQuery';
import { getLocaleMessage } from './i18n/messages';
import { useI18n } from './contexts/LanguageContext';
import { clearStoredToken } from './api/client';
import { clearAppSessionState } from './utils/appBootstrap';
import { HiOutlineExclamationTriangle } from 'react-icons/hi2';
import api from './api/client';
import useWebSocket from './hooks/useWebSocket';
import { applyAppBootstrapSnapshots } from './utils/appBootstrap';
import {
    clearAppCachesAndUnregisterSw,
    isChunkLoadError,
    lazyWithRetry,
    reloadAfterChunkError,
} from './utils/lazyWithRetry';
import { buildSiteAssetPath } from './utils/sitePath';
import {
    canAccessSystemSettings,
    canAccessXraySettings,
    isAdminRole,
    isStaffRole,
} from './utils/permissions';

const Login = lazyWithRetry(() => import('./components/Login/Login'), 'Login');
const Sidebar = lazyWithRetry(() => import('./components/Layout/Sidebar'), 'Sidebar');
const MobileBottomNav = lazyWithRetry(() => import('./components/Layout/MobileBottomNav'), 'MobileBottomNav');
const SecurityBootstrapWizard = lazyWithRetry(() => import('./components/System/SecurityBootstrapWizard'), 'SecurityBootstrapWizard');
const CommandPalette = lazyWithRetry(() => import('./components/UI/CommandPalette'), 'CommandPalette');
const loadDashboardPage = () => import('./components/Dashboard/Dashboard');
const loadInboundsPage = () => import('./components/Inbounds/Inbounds');
const loadUsersHubPage = () => import('./components/Users/UsersHub');
const loadSubscriptionsPage = () => import('./components/Subscriptions/Subscriptions');
const loadDownloadsCenterPage = () => import('./components/Subscriptions/DownloadsCenter');

const Dashboard = lazyWithRetry(loadDashboardPage, 'Dashboard');
const Inbounds = lazyWithRetry(loadInboundsPage, 'Inbounds');
const UsersHub = lazyWithRetry(loadUsersHubPage, 'UsersHub');
const UserDetail = lazyWithRetry(() => import('./components/Users/UserDetail'), 'UserDetail');
const Subscriptions = lazyWithRetry(loadSubscriptionsPage, 'Subscriptions');
const DownloadsCenter = lazyWithRetry(loadDownloadsCenterPage, 'DownloadsCenter');
const AccountCenter = lazyWithRetry(() => import('./components/Account/AccountCenter'), 'AccountCenter');
const Logs = lazyWithRetry(() => import('./components/Logs/Logs'), 'Logs');
const Tools = lazyWithRetry(() => import('./components/Tools/Tools'), 'Tools');
const Servers = lazyWithRetry(() => import('./components/Servers/Servers'), 'Servers');
const ServerDetail = lazyWithRetry(() => import('./components/Servers/ServerDetail'), 'ServerDetail');
const Capabilities = lazyWithRetry(() => import('./components/Capabilities/Capabilities'), 'Capabilities');
const AuditCenter = lazyWithRetry(() => import('./components/Audit/AuditCenter'), 'AuditCenter');
const SystemSettings = lazyWithRetry(() => import('./components/System/SystemSettings'), 'SystemSettings');
const XrayConsole = lazyWithRetry(() => import('./components/Xray/XrayConsole'), 'XrayConsole');

interface ErrorBoundaryProps {
    children: ReactNode;
    fallbackTitle?: string;
    inline?: boolean;
}

interface ErrorBoundaryState {
    hasError: boolean;
    error: Error | null;
}

class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
    constructor(props: ErrorBoundaryProps) {
        super(props);
        this.state = { hasError: false, error: null };
    }

    static getDerivedStateFromError(error: Error): ErrorBoundaryState {
        return { hasError: true, error };
    }

    componentDidCatch(error: Error, info: React.ErrorInfo) {
        console.error('[ErrorBoundary]', error, info?.componentStack);
        if (isChunkLoadError(error)) {
            const reloadKey = 'nms_auto_reload_chunk_error';
            const lastAttempt = Number(sessionStorage.getItem(reloadKey) || 0);
            if (Date.now() - lastAttempt > 10_000) {
                sessionStorage.setItem(reloadKey, String(Date.now()));
                void reloadAfterChunkError();
            }
        }
    }

    handleReload = () => {
        void reloadAfterChunkError({ resetRetryGuards: true });
    };

    handleGoHome = () => {
        window.location.href = buildSiteAssetPath('/');
    };

    handleResetAndRelogin = () => {
        try {
            clearStoredToken();
            clearAppSessionState();
            sessionStorage.clear();
            void clearAppCachesAndUnregisterSw();
        } catch {}
        window.location.href = buildSiteAssetPath('/login');
    };

    handleRetry = () => {
        this.setState({ hasError: false, error: null });
    };

    render() {
        if (this.state.hasError) {
            const locale = typeof document !== 'undefined' && String(document.documentElement.lang || '').toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';
            const isEn = locale === 'en-US';
            const errorMessage = this.state.error?.message || '';
            const isChunkError = isChunkLoadError(this.state.error);
            const resolvedTitle = isChunkError
                ? (isEn ? 'New Version Available' : '发现系统新版本')
                : (this.props.fallbackTitle || getLocaleMessage(locale, 'comp.common.errorBoundaryTitle'));
            const resolvedSubtitle = isChunkError
                ? (isEn ? 'A new version has been deployed. Please refresh to load the latest application.' : '系统已部署最新版本，请刷新页面加载最新资源。')
                : getLocaleMessage(locale, 'comp.common.errorBoundarySubtitle');

            if (this.props.inline) {
                return (
                    <div className="page-error-boundary">
                        <div className="app-error-boundary-card">
                            <div className="app-error-boundary-icon">
                                <HiOutlineExclamationTriangle />
                            </div>
                            <div className="app-error-boundary-title">
                                {resolvedTitle}
                            </div>
                            <div className="app-error-boundary-subtitle">
                                {resolvedSubtitle}
                            </div>
                            {errorMessage ? (
                                <div className="app-error-boundary-detail">
                                    <code>{errorMessage}</code>
                                </div>
                            ) : null}
                            <div className="app-error-boundary-actions">
                                <button
                                    type="button"
                                    className="btn btn-primary btn-sm"
                                    onClick={this.handleReload}
                                >
                                    {getLocaleMessage(locale, 'comp.common.errorBoundaryAction')}
                                </button>
                                {!isChunkError && (
                                    <button
                                        type="button"
                                        className="btn btn-secondary btn-sm"
                                        onClick={this.handleRetry}
                                    >
                                        {isEn ? 'Try Again' : '重试'}
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={this.handleGoHome}
                                >
                                    {isEn ? 'Go to Home' : '返回首页'}
                                </button>
                            </div>
                        </div>
                    </div>
                );
            }

            return (
                <div className="app-error-boundary">
                    <div className="app-error-boundary-card">
                        <div className="app-error-boundary-icon">
                            <HiOutlineExclamationTriangle />
                        </div>
                        <div className="app-error-boundary-title">
                            {resolvedTitle}
                        </div>
                        <div className="app-error-boundary-subtitle">
                            {resolvedSubtitle}
                        </div>
                        {errorMessage ? (
                            <div className="app-error-boundary-detail">
                                <code>{errorMessage}</code>
                            </div>
                        ) : null}
                        <div className="app-error-boundary-actions">
                            <button
                                type="button"
                                className="btn btn-primary"
                                onClick={this.handleReload}
                            >
                                {getLocaleMessage(locale, 'comp.common.errorBoundaryAction')}
                            </button>
                            <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={this.handleGoHome}
                            >
                                {isEn ? 'Go to Home' : '返回首页'}
                            </button>
                            <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={this.handleResetAndRelogin}
                            >
                                {isEn ? 'Clear Cache & Re-login' : '清除缓存并重新登录'}
                            </button>
                        </div>
                    </div>
                </div>
            );
        }
        return this.props.children;
    }
}

function PageFallback() {
    return (
        <div className="app-page-fallback">
            <span className="spinner spinner-md" />
        </div>
    );
}

function LazyPage({ children }: { children: ReactNode }) {
    return (
        <ErrorBoundary inline>
            <Suspense fallback={<PageFallback />}>{children}</Suspense>
        </ErrorBoundary>
    );
}

const WS_TICKET_REFRESH_COOLDOWN_MS = 30_000;
const WS_TICKET_EXPIRY_BUFFER_MS = 30_000;
const WS_TICKET_DEFAULT_TTL_MS = 10 * 60_000;
const WS_TICKET_RETRY_BASE_MS = 5_000;
const WS_TICKET_RETRY_MAX_MS = 60_000;

function getWsUrl(ticket: string | null): string | null {
    if (!ticket) return null;
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const host = String((import.meta as any).env?.VITE_WS_HOST || '').trim() || window.location.host;
    return `${proto}://${host}/ws?ticket=${encodeURIComponent(ticket)}`;
}

function LegacyUserDetailRedirect() {
    const { userId } = useParams();
    const target = userId ? `/clients/${encodeURIComponent(userId)}` : '/clients';
    return <Navigate to={target} replace />;
}

function ProtectedLayout() {
    const { user, token } = useAuth();
    const { t } = useI18n();
    const role = user?.role || 'user';
    const isAdmin = isAdminRole(role);
    const isStaff = isStaffRole(role);
    const canOpenSystemSettings = canAccessSystemSettings(role);
    const canOpenXraySettings = canAccessXraySettings(role);
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [sidebarOpen, setSidebarOpen] = useState(false);
    const [rootWsTicket, setRootWsTicket] = useState('');
    const rootWsTicketRef = useRef('');
    rootWsTicketRef.current = rootWsTicket;
    const lastWsTicketFetchAtRef = useRef(0);
    const wsTicketExpiresAtRef = useRef(0);
    const wsTicketRetryTimerRef = useRef<number | null>(null);
    const wsTicketRetryAttemptRef = useRef(0);
    const wsTicketRequestRef = useRef<Promise<void> | null>(null);
    const mountedRef = useRef(true);
    const isMobile = useMediaQuery('(max-width: 768px)');
    const rootWsUrl = useMemo(
        () => (isStaff ? getWsUrl(rootWsTicket) : null),
        [isStaff, rootWsTicket]
    );

    useEffect(() => {
        if (!isMobile) {
            setSidebarOpen(false);
        }
    }, [isMobile]);

    useEffect(() => {
        if (sidebarOpen) {
            window.dispatchEvent(new CustomEvent('nms:close-popovers'));
        }
    }, [sidebarOpen]);

    useEffect(() => {
        const handleGlobalKeyDown = (e: KeyboardEvent) => {
            if (e.altKey && e.key.toLowerCase() === 's') {
                e.preventDefault();
                if (isMobile) {
                    setSidebarOpen((current) => !current);
                } else {
                    setSidebarCollapsed((current) => !current);
                }
            }
        };
        window.addEventListener('keydown', handleGlobalKeyDown);
        return () => window.removeEventListener('keydown', handleGlobalKeyDown);
    }, [isMobile]);

    useEffect(() => {
        if (!token) return undefined;
        let cancelled = false;
        const timer = window.setTimeout(async () => {
            try {
                const res = await api.get('/auth/bootstrap', {
                    params: { profile: 'shell' },
                });
                if (cancelled) return;
                applyAppBootstrapSnapshots(res.data?.obj || {});
            } catch (error: any) {
                console.error('Failed to load app bootstrap:', error?.response?.data || error?.message || error);
            }
        }, 0);

        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [token]);

    useEffect(() => {
        if (!token) return undefined;
        const preloadWorkspaces = () => {
            if (isStaff) {
                loadUsersHubPage().catch(() => {});
                loadInboundsPage().catch(() => {});
            } else {
                loadSubscriptionsPage().catch(() => {});
                loadDownloadsCenterPage().catch(() => {});
            }
        };
        if (typeof (window as any).requestIdleCallback === 'function') {
            const idleId = (window as any).requestIdleCallback(preloadWorkspaces, { timeout: 2500 });
            return () => (window as any).cancelIdleCallback?.(idleId);
        }
        const timer = window.setTimeout(preloadWorkspaces, 1200);
        return () => window.clearTimeout(timer);
    }, [isStaff, token]);

    const clearWsTicketRetryTimer = useCallback(() => {
        if (wsTicketRetryTimerRef.current !== null) {
            window.clearTimeout(wsTicketRetryTimerRef.current);
            wsTicketRetryTimerRef.current = null;
        }
    }, []);

    const isRootWsTicketStale = useCallback(() => {
        if (!rootWsTicketRef.current || !wsTicketExpiresAtRef.current) return true;
        return Date.now() >= wsTicketExpiresAtRef.current - WS_TICKET_EXPIRY_BUFFER_MS;
    }, []);

    const fetchRootWsTicket = useCallback(async ({
        force = false,
        invalidateExisting = false,
    }: {
        force?: boolean;
        invalidateExisting?: boolean;
    } = {}) => {
        if (!isStaff || !token) {
            clearWsTicketRetryTimer();
            wsTicketRetryAttemptRef.current = 0;
            wsTicketExpiresAtRef.current = 0;
            lastWsTicketFetchAtRef.current = 0;
            rootWsTicketRef.current = '';
            setRootWsTicket('');
            return;
        }

        if (invalidateExisting || isRootWsTicketStale()) {
            wsTicketExpiresAtRef.current = 0;
            rootWsTicketRef.current = '';
            setRootWsTicket('');
        }

        if (wsTicketRequestRef.current) {
            return wsTicketRequestRef.current;
        }

        const now = Date.now();
        const elapsed = now - lastWsTicketFetchAtRef.current;
        if (!force && elapsed < WS_TICKET_REFRESH_COOLDOWN_MS) {
            if (!rootWsTicketRef.current && wsTicketRetryTimerRef.current === null && mountedRef.current) {
                const waitMs = Math.max(500, WS_TICKET_REFRESH_COOLDOWN_MS - elapsed);
                wsTicketRetryTimerRef.current = window.setTimeout(() => {
                    wsTicketRetryTimerRef.current = null;
                    if (mountedRef.current) {
                        void fetchRootWsTicket({ force: true });
                    }
                }, waitMs);
            }
            return;
        }

        clearWsTicketRetryTimer();
        lastWsTicketFetchAtRef.current = now;

        const request = (async () => {
            try {
                const res = await api.post('/ws/ticket');
                if (!mountedRef.current) return;
                const nextTicket = String(res.data?.obj?.ticket || '').trim();
                const expiresAtRaw = res.data?.obj?.expiresAt;
                const expiresInSeconds = Number(res.data?.obj?.expiresInSeconds || 0);
                const parsedExpiresAt = expiresAtRaw ? Date.parse(String(expiresAtRaw)) : NaN;
                const expiresAtMs = Number.isFinite(parsedExpiresAt)
                    ? parsedExpiresAt
                    : Date.now() + (expiresInSeconds > 0 ? expiresInSeconds * 1000 : WS_TICKET_DEFAULT_TTL_MS);

                if (!nextTicket) {
                    throw new Error('Empty websocket ticket');
                }

                wsTicketExpiresAtRef.current = expiresAtMs;
                rootWsTicketRef.current = nextTicket;
                setRootWsTicket(nextTicket);
            } catch (error: any) {
                console.error('Failed to fetch root websocket ticket:', error?.response?.data || error?.message || error);
                if (!mountedRef.current) return;
                wsTicketExpiresAtRef.current = 0;
                rootWsTicketRef.current = '';
                setRootWsTicket('');

                const status = Number(error?.response?.status || 0);
                if (status === 401 || status === 403) {
                    return;
                }

                wsTicketRetryAttemptRef.current += 1;
                const backoffDelay = Math.min(
                    WS_TICKET_RETRY_BASE_MS * (2 ** Math.min(wsTicketRetryAttemptRef.current - 1, 4)),
                    WS_TICKET_RETRY_MAX_MS
                );
                clearWsTicketRetryTimer();
                wsTicketRetryTimerRef.current = window.setTimeout(() => {
                    wsTicketRetryTimerRef.current = null;
                    if (mountedRef.current) {
                        void fetchRootWsTicket({ force: true });
                    }
                }, backoffDelay);
            } finally {
                if (wsTicketRequestRef.current === request) {
                    wsTicketRequestRef.current = null;
                }
            }
        })();

        wsTicketRequestRef.current = request;
        return request;
    }, [clearWsTicketRetryTimer, isRootWsTicketStale, isStaff, token]);

    const handleRootWsOpen = useCallback(() => {
        wsTicketRetryAttemptRef.current = 0;
    }, []);

    const handleRootWsClose = useCallback((details: { didOpen: boolean }) => {
        if (!isStaff || !token) return;
        // WS tickets are single-use (their jti is consumed on handshake), so every
        // close must invalidate the consumed ticket and fetch a fresh one instead
        // of reconnecting with the already-used URL.
        const wasHealthyOpen = details.didOpen;
        if (wasHealthyOpen) {
            wsTicketRetryAttemptRef.current = 0;
        }
        const elapsed = Date.now() - lastWsTicketFetchAtRef.current;
        if (wasHealthyOpen && elapsed >= 2_000) {
            void fetchRootWsTicket({
                force: true,
                invalidateExisting: true,
            });
            return;
        }
        // Invalidate immediately and schedule a short backoff fetch
        wsTicketExpiresAtRef.current = 0;
        rootWsTicketRef.current = '';
        setRootWsTicket('');
        wsTicketRetryAttemptRef.current += 1;
        const backoffDelay = Math.min(
            WS_TICKET_RETRY_BASE_MS * (2 ** Math.min(wsTicketRetryAttemptRef.current - 1, 4)),
            WS_TICKET_RETRY_MAX_MS
        );
        clearWsTicketRetryTimer();
        wsTicketRetryTimerRef.current = window.setTimeout(() => {
            wsTicketRetryTimerRef.current = null;
            if (mountedRef.current) {
                void fetchRootWsTicket({ force: true, invalidateExisting: true });
            }
        }, backoffDelay);
    }, [clearWsTicketRetryTimer, fetchRootWsTicket, isStaff, token]);

    const shouldReconnectRootWs = useCallback(() => {
        // Never reconnect with the previous single-use ticket URL; handleRootWsClose
        // mints a fresh ticket which changes rootWsUrl and opens a clean socket.
        return false;
    }, []);

    const { status: rootWsStatus, lastMessage: rootWsLastMessage } = useWebSocket(rootWsUrl, {
        onOpen: handleRootWsOpen,
        onClose: handleRootWsClose,
        shouldReconnect: shouldReconnectRootWs,
    });

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            clearWsTicketRetryTimer();
        };
    }, [clearWsTicketRetryTimer]);

    useEffect(() => {
        if (!isStaff || !token) {
            clearWsTicketRetryTimer();
            wsTicketRetryAttemptRef.current = 0;
            wsTicketExpiresAtRef.current = 0;
            lastWsTicketFetchAtRef.current = 0;
            rootWsTicketRef.current = '';
            setRootWsTicket('');
            return undefined;
        }
        void fetchRootWsTicket({ force: true });
        return undefined;
    }, [clearWsTicketRetryTimer, fetchRootWsTicket, isStaff, token]);

    const effectiveCollapsed = isMobile ? false : sidebarCollapsed;
    const handleCloseSidebar = useCallback(() => setSidebarOpen(false), []);
    const handleToggleSidebar = useCallback(() => {
        if (isMobile) {
            setSidebarOpen((current) => !current);
            return;
        }
        setSidebarCollapsed((current) => !current);
    }, [isMobile]);

    return (
        <ServerProvider enabled={isStaff}>
        <NotificationProvider enabled={isStaff} wsLastMessage={isStaff ? rootWsLastMessage : null}>
            <div className="app-layout">
                <a href="#main-content" className="skip-link">
                    {t('shell.skipToContent')}
                </a>
                <div
                    className={`sidebar-backdrop ${sidebarOpen ? 'show' : ''}`}
                    onClick={handleCloseSidebar}
                    aria-hidden="true"
                />
                <Suspense fallback={null}>
                    <Sidebar
                        collapsed={effectiveCollapsed}
                        open={sidebarOpen}
                        isMobile={isMobile}
                        onClose={handleCloseSidebar}
                        onToggle={handleToggleSidebar}
                    />
                </Suspense>
                <main id="main-content" tabIndex={-1} className={`main-content ${effectiveCollapsed ? 'collapsed' : ''}`}>
                    <div className="main-scroll-region">
                        <Routes>
                            <Route path="/" element={isStaff ? <LazyPage><Dashboard wsStatus={rootWsStatus} wsLastMessage={rootWsLastMessage} /></LazyPage> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/inbounds" element={isStaff ? <LazyPage><Inbounds /></LazyPage> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/clients" element={isStaff ? <LazyPage><UsersHub /></LazyPage> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/clients/:userId" element={isStaff ? <LazyPage><UserDetail /></LazyPage> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/users" element={isStaff ? <Navigate to="/clients" replace /> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/users/:userId" element={isStaff ? <LegacyUserDetailRedirect /> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/subscriptions" element={<LazyPage><Subscriptions /></LazyPage>} />
                            <Route path="/downloads" element={isStaff ? <Navigate to="/subscriptions" replace /> : <LazyPage><DownloadsCenter /></LazyPage>} />
                            <Route path="/account" element={<LazyPage><AccountCenter /></LazyPage>} />
                            <Route path="/logs" element={isStaff ? <LazyPage><Logs /></LazyPage> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/server" element={canOpenSystemSettings ? <Navigate to="/settings?tab=console" replace /> : <Navigate to={isStaff ? '/' : '/subscriptions'} replace />} />
                            <Route path="/tools" element={isStaff ? <LazyPage><Tools /></LazyPage> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/capabilities" element={isStaff ? <LazyPage><Capabilities /></LazyPage> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/xray" element={canOpenXraySettings ? <LazyPage><XrayConsole /></LazyPage> : <Navigate to={isStaff ? '/' : '/subscriptions'} replace />} />
                            <Route path="/tasks" element={isStaff ? <Navigate to="/audit" replace /> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/audit" element={isStaff ? <LazyPage><AuditCenter /></LazyPage> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/servers" element={isStaff ? <LazyPage><Servers /></LazyPage> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/servers/:serverId" element={isStaff ? <LazyPage><ServerDetail /></LazyPage> : <Navigate to="/subscriptions" replace />} />
                            <Route path="/accounts" element={isStaff ? <Navigate to="/clients" replace /> : <Navigate to="/account" replace />} />
                            <Route path="/settings" element={canOpenSystemSettings ? <LazyPage><SystemSettings /></LazyPage> : <Navigate to={isStaff ? '/' : '/subscriptions'} replace />} />
                            <Route path="*" element={<Navigate to={isStaff ? '/' : '/subscriptions'} replace />} />
                        </Routes>
                    </div>
                    {isMobile ? (
                        <Suspense fallback={null}>
                            <MobileBottomNav onOpenMenu={() => setSidebarOpen(true)} />
                        </Suspense>
                    ) : null}
                </main>
                {isAdmin ? (
                    <Suspense fallback={null}>
                        <SecurityBootstrapWizard />
                    </Suspense>
                ) : null}
                <Suspense fallback={null}>
                    <CommandPalette />
                </Suspense>
            </div>
        </NotificationProvider>
        </ServerProvider>
    );
}

export default function App() {
    const { isAuthenticated, loading } = useAuth();
    const isMobile = useMediaQuery('(max-width: 768px)');
    const location = useLocation();
    const redirectTarget = `${location.pathname || ''}${location.search || ''}${location.hash || ''}`;
    const loginRedirectUrl = redirectTarget && redirectTarget !== '/' && !redirectTarget.startsWith('/login')
        ? `/login?redirect=${encodeURIComponent(redirectTarget)}`
        : '/login';

    if (loading) {
        return (
            <div className="flex items-center justify-center h-screen" style={{ background: 'var(--bg-primary)' }}>
                <span className="spinner" style={{ width: '32px', height: '32px' }} />
            </div>
        );
    }

    return (
        <ErrorBoundary>
        <ThemeProvider>
            <Toaster
                position={isMobile ? 'bottom-center' : 'bottom-right'}
                containerStyle={isMobile ? {
                    bottom: 'calc(var(--mobile-bottom-nav-height, 78px) + env(safe-area-inset-bottom, 0px) + 14px)',
                    left: '12px',
                    right: '12px',
                } : {
                    bottom: '20px',
                    right: '20px',
                }}
                toastOptions={{
                    style: {
                        background: 'var(--bg-secondary)',
                        color: 'var(--text-primary)',
                        border: '1px solid var(--border-color)',
                        borderRadius: 'var(--radius-md)',
                        fontSize: '13px',
                    },
                    success: {
                        iconTheme: { primary: 'var(--accent-success)', secondary: 'var(--bg-secondary)' },
                    },
                    error: {
                        iconTheme: { primary: 'var(--accent-danger)', secondary: 'var(--bg-secondary)' },
                    },
                }}
            />
            <Routes>
                <Route
                    path="/login"
                    element={isAuthenticated ? <Navigate to="/" replace /> : <LazyPage><Login /></LazyPage>}
                />
                <Route path="/*" element={isAuthenticated ? <ProtectedLayout /> : <Navigate to={loginRedirectUrl} replace />} />
            </Routes>
        </ThemeProvider>
        </ErrorBoundary>
    );
}
