import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { AuthProvider } from './contexts/AuthContext';
import { ConfirmProvider } from './contexts/ConfirmContext';
import { LanguageProvider } from './contexts/LanguageContext';
import '@fontsource-variable/schibsted-grotesk';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import './styles/layers.css';
import './index.css';
import './styles/tokens.css';
import './styles/theme.css';
import './styles/restrained-ui.css';
import './styles/overlay-restore.css';
import './styles/flagship-console.css';
import './styles/modules.css';
import './styles/subscription-center.css';
import './styles/polish.css';
import './styles/identity.css';
import './styles/panel-features.css';
import './styles/gemini-design.css';
import './styles/automation-and-rules.css';
import './styles/utilities.css';
import { buildSiteAssetPath, resolveSiteBasePath } from './utils/sitePath';
import { reloadAfterChunkError } from './utils/lazyWithRetry';
import { ensureLocaleLoaded } from './i18n/messages';

// Gracefully handle dynamic import chunk failures after new deployments
if (typeof window !== 'undefined') {
    window.addEventListener('vite:preloadError', (event) => {
        const key = 'nms_vite_preload_reload_attempt';
        const lastReload = Number(sessionStorage.getItem(key) || 0);
        if (Date.now() - lastReload > 10_000) {
            event.preventDefault();
            sessionStorage.setItem(key, String(Date.now()));
            void reloadAfterChunkError();
        }
    });

    if ('serviceWorker' in navigator && process.env.NODE_ENV === 'production') {
        window.addEventListener('load', () => {
            const scope = buildSiteAssetPath('/').replace(/\/?$/, '/');
            navigator.serviceWorker.register(buildSiteAssetPath('/sw.js'), {
                scope,
                updateViaCache: 'none',
            }).catch(() => {});
        });
    }
}

const siteBasePath = resolveSiteBasePath();

function mountApp() {
    const rootElement = document.getElementById('root');
    if (rootElement) {
        ReactDOM.createRoot(rootElement).render(
            <React.StrictMode>
                <BrowserRouter basename={siteBasePath}>
                    <LanguageProvider>
                        <AuthProvider>
                            <ConfirmProvider>
                                <App />
                            </ConfirmProvider>
                        </AuthProvider>
                    </LanguageProvider>
                </BrowserRouter>
            </React.StrictMode>
        );
    }
}

const storedLocale = typeof window !== 'undefined' ? window.localStorage.getItem('nms_locale') : null;
const initialLocale = storedLocale === 'en-US' ? 'en-US' : 'zh-CN';
void ensureLocaleLoaded(initialLocale).catch(() => {}).finally(mountApp);
