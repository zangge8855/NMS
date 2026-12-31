import React, { createContext, useContext, useMemo, useState, useCallback, useEffect, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { DEFAULT_LOCALE, VALID_LOCALES, ensureLocaleLoaded, getLocaleMessage, getLocaleMessageObject, isLocaleLoaded } from '../i18n/messages';
import { getNavItemForPath } from '../components/Layout/navConfig';

export interface LanguageContextType {
    locale: string;
    setLocale: (nextLocale: string) => void;
    toggleLocale: () => void;
    t: (path: string, params?: Record<string, any>) => string;
    tm: (path: string) => Record<string, any>;
}

const LanguageContext = createContext<LanguageContextType | null>(null);
const STORAGE_KEY = 'nms_locale';

const ROUTE_TITLE_FALLBACKS: Record<string, string> = {
    '/logs': 'pages.logs.title',
    '/capabilities': 'pages.capabilities.title',
};

function getStoredLocale(): string {
    if (typeof window === 'undefined') return DEFAULT_LOCALE;
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored && VALID_LOCALES.includes(stored) ? stored : DEFAULT_LOCALE;
}

export function LanguageProvider({ children }: { children: ReactNode }) {
    const [locale, setLocaleState] = useState<string>(getStoredLocale);
    const [dictionaryVersion, setDictionaryVersion] = useState(0);
    const location = useLocation();

    useEffect(() => {
        if (isLocaleLoaded(locale)) return undefined;
        let cancelled = false;
        void ensureLocaleLoaded(locale)
            .then(() => {
                if (!cancelled) {
                    setDictionaryVersion((v) => v + 1);
                }
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [locale]);

    const setLocale = useCallback((nextLocale: string) => {
        const normalized = VALID_LOCALES.includes(nextLocale) ? nextLocale : DEFAULT_LOCALE;
        if (typeof window !== 'undefined') {
            window.localStorage.setItem(STORAGE_KEY, normalized);
        }
        if (isLocaleLoaded(normalized)) {
            setLocaleState(normalized);
            return;
        }
        void ensureLocaleLoaded(normalized)
            .catch(() => {})
            .finally(() => {
                setLocaleState(normalized);
                setDictionaryVersion((v) => v + 1);
            });
    }, []);

    const toggleLocale = useCallback(() => {
        setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN');
    }, [locale, setLocale]);

    useEffect(() => {
        if (typeof document === 'undefined') return;
        document.documentElement.lang = locale;
    }, [locale]);

    useEffect(() => {
        if (typeof document === 'undefined') return;
        // Login manages its own mode-aware title (Sign In / Register / Verify / Reset / 2FA).
        if (location.pathname === '/login') return;
        const item = getNavItemForPath(location.pathname);
        const fallbackTitlePath = ROUTE_TITLE_FALLBACKS[location.pathname];
        const pageTitle = item
            ? (typeof item.label === 'object' ? (item.label as Record<string, string>)[locale] : item.label)
            : (fallbackTitlePath ? getLocaleMessage(locale, fallbackTitlePath) : '');
        const subtitle = String(getLocaleMessage(locale, 'shell.brandSubtitle') || '').trim();
        if (pageTitle) {
            document.title = `${pageTitle} · NMS`;
        } else {
            document.title = subtitle ? `NMS · ${subtitle}` : 'NMS';
        }
    }, [locale, location.pathname, dictionaryVersion]);

    const value: LanguageContextType = useMemo(() => {
        // Tie consumer updates to lazy dictionary hydration via dictionaryVersion.
        const versionTag = dictionaryVersion;
        return {
            locale,
            setLocale,
            toggleLocale,
            t: (path: string, params: Record<string, any> = {}) => (versionTag >= 0 ? getLocaleMessage(locale, path, params) : ''),
            tm: (path: string) => (versionTag >= 0 ? getLocaleMessageObject(locale, path) : {}),
        };
    }, [locale, setLocale, toggleLocale, dictionaryVersion]);

    return (
        <LanguageContext.Provider value={value}>
            {children}
        </LanguageContext.Provider>
    );
}

export function useOptionalI18n(): LanguageContextType | null {
    return useContext(LanguageContext);
}

export function useI18n(): LanguageContextType {
    const context = useContext(LanguageContext);
    if (!context) {
        return {
            locale: DEFAULT_LOCALE,
            setLocale: () => {},
            toggleLocale: () => {},
            t: (path: string, params: Record<string, any> = {}) => getLocaleMessage(DEFAULT_LOCALE, path, params),
            tm: (path: string) => getLocaleMessageObject(DEFAULT_LOCALE, path),
        };
    }
    return context;
}
