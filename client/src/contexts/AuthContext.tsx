import React, { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import api, {
    AUTH_TOKEN_STORAGE_KEY,
    clearStoredToken,
    getStoredToken,
    isSessionPersistent,
    setStoredToken,
} from '../api/client';
import { DEFAULT_LOCALE, getLocaleMessage, VALID_LOCALES } from '../i18n/messages';
import { clearAppSessionState } from '../utils/appBootstrap';
import type { User } from '../types/index.ts';

function resolveUiLocale(): string {
    if (typeof document !== 'undefined') {
        const lang = String(document.documentElement.lang || '').trim();
        if (VALID_LOCALES.includes(lang)) return lang;
    }
    return DEFAULT_LOCALE;
}

export interface AuthContextType {
    isAuthenticated: boolean;
    loading: boolean;
    user: (User & Record<string, any>) | null;
    token: string | null;
    login: (
        identifier: string,
        password: string,
        options?: { rememberMe?: boolean }
    ) => Promise<{ success: boolean; msg?: string; needVerify?: boolean; email?: string; needTwoFactor?: boolean; challengeToken?: string }>;
    loginTwoFactor: (
        challengeToken: string,
        code: string,
        useBackupCode?: boolean,
        options?: { rememberMe?: boolean }
    ) => Promise<{ success: boolean; msg?: string; user?: any }>;
    logout: () => void;
    register: (username: string, email: string, password: string, inviteCode?: string) => Promise<any>;
    verifyEmail: (email: string, code: string) => Promise<any>;
    resendCode: (email: string) => Promise<any>;
    requestPasswordReset: (email: string) => Promise<any>;
    resetPassword: (email: string, code: string, newPassword: string) => Promise<any>;
    refreshAuth: () => Promise<void>;
    patchUser: (nextUser: Partial<User & Record<string, any>>) => void;
    updateToken: (nextToken: string, options?: { persistent?: boolean }) => void;
}

const AuthContext = createContext<AuthContextType | null>(null);

function decodeJwtPayload(token?: string | null): Record<string, any> | null {
    try {
        const text = String(token || '').trim();
        if (!text.includes('.')) return null;
        const payloadSeg = text.split('.')[1] || '';
        const normalized = payloadSeg.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
        const binary = atob(padded);
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
        const json = typeof TextDecoder === 'function' ? new TextDecoder().decode(bytes) : binary;
        const parsed = JSON.parse(json);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

export function AuthProvider({ children }: { children: ReactNode }) {
    const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
    const [user, setUser] = useState<(User & Record<string, any>) | null>(null);
    const [loading, setLoading] = useState<boolean>(true);
    const [token, setToken] = useState<string | null>(getStoredToken);
    const navigate = useNavigate();

    const checkAuth = useCallback(async () => {
        const storedToken = getStoredToken();
        if (!storedToken) {
            setToken(null);
            setIsAuthenticated(false);
            setUser(null);
            setLoading(false);
            return;
        }
        try {
            const res = await api.get('/auth/check');
            const refreshedToken = String(res.data?.token || '').trim();
            if (refreshedToken) {
                const persistent = isSessionPersistent() || res.data?.persistent === true;
                setStoredToken(refreshedToken, { persistent });
                setToken(refreshedToken);
            } else {
                setToken(storedToken);
            }
            setIsAuthenticated(true);
            setUser(res.data?.user || null);
        } catch (error: any) {
            const status = Number(error?.response?.status || 0);
            if (status === 401 || status === 403) {
                clearStoredToken();
                clearAppSessionState();
                setToken(null);
                setIsAuthenticated(false);
                setUser(null);
            } else {
                const decoded = decodeJwtPayload(storedToken);
                const hasExp = decoded?.exp !== undefined && decoded?.exp !== null;
                const exp = Number(decoded?.exp);
                const isNonExpiringPersistent = decoded?.persistent === true && !hasExp;
                const isValidExp = hasExp && Number.isFinite(exp) && exp * 1000 > Date.now();
                if (!decoded || (!isNonExpiringPersistent && !isValidExp)) {
                    clearStoredToken();
                    clearAppSessionState();
                    setToken(null);
                    setIsAuthenticated(false);
                    setUser(null);
                } else {
                    const validRoles = ['admin', 'operator', 'auditor', 'user'];
                    const fallbackRole = validRoles.includes(String(decoded?.role || ''))
                        ? (decoded?.role as User['role'])
                        : 'user';
                    setToken(storedToken);
                    setIsAuthenticated(true);
                    setUser((prev) => prev || {
                        id: '',
                        createdAt: Date.now(),
                        username: String(decoded?.username || ''),
                        role: fallbackRole,
                        email: '',
                        subscriptionEmail: '',
                    });
                }
            }
        }
        setLoading(false);
    }, []);

    useEffect(() => {
        checkAuth();
    }, [checkAuth]);

    // Listen for session-expired events from the API interceptor
    // and cross-tab localStorage logout / account-switch sync.
    useEffect(() => {
        const handleSessionExpired = () => {
            clearStoredToken();
            clearAppSessionState();
            setToken(null);
            setIsAuthenticated(false);
            setUser(null);
            navigate('/login', { replace: true });
        };
        const handleStorageChange = (event: StorageEvent) => {
            if (event.key !== AUTH_TOKEN_STORAGE_KEY && event.key !== null) return;
            const currentToken = getStoredToken();
            if (!currentToken) {
                clearAppSessionState();
                setToken(null);
                setIsAuthenticated(false);
                setUser(null);
                navigate('/login', { replace: true });
            } else {
                clearAppSessionState();
                setToken(currentToken);
                void checkAuth();
            }
        };
        window.addEventListener('nms:session-expired', handleSessionExpired);
        window.addEventListener('storage', handleStorageChange);
        return () => {
            window.removeEventListener('nms:session-expired', handleSessionExpired);
            window.removeEventListener('storage', handleStorageChange);
        };
    }, [navigate, checkAuth]);

    /** 登录 (username/email + password) */
    const login = async (identifier: string, password: string, options: { rememberMe?: boolean } = {}) => {
        const rememberMe = options.rememberMe !== false;
        try {
            const res = await api.post('/auth/login', {
                identifier,
                username: identifier,
                password,
                rememberMe,
            });
            if (res.data.success) {
                clearAppSessionState();
                const persistent = res.data.persistent !== undefined ? Boolean(res.data.persistent) : rememberMe;
                setStoredToken(res.data.token, { persistent });
                setToken(res.data.token);
                setIsAuthenticated(true);
                setUser(res.data.user || null);
                return { success: true };
            }
            if (res.data.needTwoFactor) {
                return {
                    success: false,
                    needTwoFactor: true,
                    challengeToken: res.data.challengeToken,
                    msg: res.data.msg,
                };
            }
            return { success: false, msg: res.data.msg };
        } catch (err: any) {
            const data = err.response?.data;
            if (data?.needVerify) {
                return { success: false, msg: data.msg, needVerify: true, email: data.email };
            }
            if (data?.needTwoFactor) {
                return {
                    success: false,
                    msg: data.msg,
                    needTwoFactor: true,
                    challengeToken: data.challengeToken,
                };
            }
            return {
                success: false,
                msg: data?.msg || getLocaleMessage(resolveUiLocale(), 'comp.common.connectFailed'),
            };
        }
    };

    /** 完成 2FA 二次验证登录 */
    const loginTwoFactor = async (
        challengeToken: string,
        code: string,
        useBackupCode: boolean = false,
        options: { rememberMe?: boolean } = {}
    ) => {
        const rememberMe = options.rememberMe !== false;
        try {
            const res = await api.post('/auth/login/2fa', {
                challengeToken,
                code,
                useBackupCode,
                rememberMe,
            });
            if (res.data.success) {
                clearAppSessionState();
                const persistent = res.data.persistent !== undefined ? Boolean(res.data.persistent) : rememberMe;
                setStoredToken(res.data.token, { persistent });
                setToken(res.data.token);
                setIsAuthenticated(true);
                setUser(res.data.user || null);
                return { success: true, user: res.data.user };
            }
            return { success: false, msg: res.data.msg || getLocaleMessage(resolveUiLocale(), 'pages.login.twoFactorFailed') };
        } catch (err: any) {
            const data = err.response?.data;
            return {
                success: false,
                msg: data?.msg || getLocaleMessage(resolveUiLocale(), 'comp.common.operationFailed'),
            };
        }
    };

    /** 注册 */
    const register = async (username: string, email: string, password: string, inviteCode: string = '') => {
        try {
            const res = await api.post('/auth/register', { username, email, password, inviteCode });
            return res.data;
        } catch (err: any) {
            return err.response?.data || {
                success: false,
                msg: getLocaleMessage(resolveUiLocale(), 'comp.common.createFailed'),
            };
        }
    };

    /** 邮箱验证 */
    const verifyEmail = async (email: string, code: string) => {
        try {
            const res = await api.post('/auth/verify-email', { email, code });
            return res.data;
        } catch (err: any) {
            return err.response?.data || { success: false, msg: getLocaleMessage(resolveUiLocale(), 'comp.common.operationFailed') };
        }
    };

    /** 重发验证码 */
    const resendCode = async (email: string) => {
        try {
            const res = await api.post('/auth/resend-code', { email });
            return res.data;
        } catch (err: any) {
            return err.response?.data || { success: false, msg: getLocaleMessage(resolveUiLocale(), 'comp.common.operationFailed') };
        }
    };

    /** 请求找回密码验证码 */
    const requestPasswordReset = async (email: string) => {
        try {
            const res = await api.post('/auth/forgot-password', { email });
            return res.data;
        } catch (err: any) {
            return err.response?.data || { success: false, msg: getLocaleMessage(resolveUiLocale(), 'comp.common.operationFailed') };
        }
    };

    /** 通过验证码重置密码 */
    const resetPassword = async (email: string, code: string, newPassword: string) => {
        try {
            const res = await api.post('/auth/reset-password', { email, code, newPassword });
            return res.data;
        } catch (err: any) {
            return err.response?.data || { success: false, msg: getLocaleMessage(resolveUiLocale(), 'comp.common.operationFailed') };
        }
    };

    const logout = () => {
        clearStoredToken();
        clearAppSessionState();
        setToken(null);
        setIsAuthenticated(false);
        setUser(null);
    };

    const patchUser = useCallback((nextUser: Partial<User & Record<string, any>>) => {
        setUser((current) => ({
            ...(current || ({} as User)),
            ...(nextUser || {}),
        }));
    }, []);

    const updateToken = useCallback((nextToken: string, options: { persistent?: boolean } = {}) => {
        const normalized = String(nextToken || '').trim();
        if (!normalized) return;
        const persistent = options.persistent !== undefined ? Boolean(options.persistent) : isSessionPersistent();
        setStoredToken(normalized, { persistent });
        setToken(normalized);
    }, []);

    return (
        <AuthContext.Provider value={{
            isAuthenticated, loading,
            login, loginTwoFactor, logout,
            register, verifyEmail, resendCode,
            requestPasswordReset, resetPassword,
            user,
            token,
            refreshAuth: checkAuth,
            patchUser,
            updateToken,
        }}>
            {children}
        </AuthContext.Provider>
    );
}

/** Like useAuth, but returns null outside an AuthProvider instead of throwing. */
export function useOptionalAuth(): AuthContextType | null {
    return useContext(AuthContext);
}

export function useAuth(): AuthContextType {
    const ctx = useContext(AuthContext);
    if (!ctx) throw new Error('useAuth must be used within AuthProvider');
    return ctx;
}
