import type { Express, Request, Response, NextFunction } from 'express';
import express from 'express';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, extname, resolve } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_MISSING_CLIENT_BUILD_MESSAGE = 'Client build not found. Run `cd client && npm run build` before starting NMS in production.';
export const SITE_BASE_PATH_SCRIPT = 'window.__NMS_SITE_BASE_PATH__';
export const CLIENT_STATIC_OPTIONS = {
    index: false,
    maxAge: '1y',
    immutable: true,
    setHeaders: (res: any, filePath: string) => {
        if (typeof res?.setHeader !== 'function') return;
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (/[\\/](?:sw\.js|manifest\.json|theme-init\.js)$/.test(filePath)) {
            // These files are not content-hashed; always revalidate them.
            res.setHeader('Cache-Control', 'no-cache');
        } else if (/[\\/]assets[\\/]/.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    },
};

export function resolveClientBuildPaths(rootDir: string = resolve(__dirname, '..', '..')): { clientBuild: string; clientIndexFile: string } {
    const clientBuild = resolve(rootDir, 'client', 'dist');
    const clientIndexFile = resolve(clientBuild, 'index.html');
    return { clientBuild, clientIndexFile };
}

export function normalizeClientBasePath(value: unknown, fallback: string = '/'): string {
    const fallbackValue = String(fallback || '/').trim() || '/';
    const text = String(value || '').trim();
    if (!text) return fallbackValue;
    if (/\s|[?#]/.test(text)) return fallbackValue;

    const segments = text
        .split('/')
        .map((item) => item.trim())
        .filter(Boolean);

    if (segments.some((item) => item === '.' || item === '..')) {
        return fallbackValue;
    }

    return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

export function shouldServeClientRequest(pathname: unknown = '/', basePath: unknown = '/'): boolean {
    const normalizedPathname = String(pathname || '/').trim() || '/';
    const normalizedBasePath = normalizeClientBasePath(basePath, '/');
    if (normalizedBasePath === '/') return true;
    return normalizedPathname === normalizedBasePath || normalizedPathname.startsWith(`${normalizedBasePath}/`);
}

export function stripClientBasePath(pathname: unknown = '/', basePath: unknown = '/'): string | null {
    const normalizedPathname = String(pathname || '/').trim() || '/';
    const normalizedBasePath = normalizeClientBasePath(basePath, '/');
    if (normalizedBasePath === '/') return normalizedPathname;
    if (normalizedPathname === normalizedBasePath) return '/';
    if (!normalizedPathname.startsWith(`${normalizedBasePath}/`)) return null;
    return normalizedPathname.slice(normalizedBasePath.length) || '/';
}

export function shouldServeCamouflageRequest(req: any = {}): boolean {
    const method = String(req.method || 'GET').toUpperCase();
    const pathname = String(req.path || '/').trim() || '/';
    if (!['GET', 'HEAD'].includes(method)) return false;
    if (extname(pathname)) return false;
    return true;
}

export function rewriteClientAssetPaths(html: string, basePath: unknown = '/'): string {
    const normalizedBasePath = normalizeClientBasePath(basePath, '/');
    const assetRoot = normalizedBasePath === '/' ? '' : normalizedBasePath;
    const assetPath = `${assetRoot}/assets/`;
    const logoPath = `${assetRoot}/nms-logo.png`;
    const manifestPath = `${assetRoot}/manifest.json`;

    return html
        .replace(/((?:src|href)=["'])\/assets\//g, `$1${assetPath}`)
        .replace(/((?:src|href)=["'])\.\/assets\//g, `$1${assetPath}`)
        .replace(/((?:src|href)=["'])assets\//g, `$1${assetPath}`)
        .replace(/((?:href)=["'])\.\/nms-logo\.png/g, `$1${logoPath}`)
        .replace(/((?:href)=["'])nms-logo\.png/g, `$1${logoPath}`)
        .replace(/((?:href)=["'])(?:\.\/|\/)?manifest\.json/g, `$1${manifestPath}`)
        .replace(/((?:href)=["'])\/nms-logo\.png/g, `$1${logoPath}`)
        .replace(/((?:src)=["'])(?:\.\/|\/)?theme-init\.js/g, `$1${assetRoot}/theme-init.js`);
}

function escapeHtmlAttribute(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

// The base path travels as a meta tag (read by /theme-init.js) rather than an inline
// <script>, so the panel CSP can use script-src 'self' without 'unsafe-inline'.
// It is placed first in <head> so it precedes the theme-init script that reads it.
export function injectClientBasePath(html: string, basePath: unknown = '/'): string {
    const normalizedBasePath = normalizeClientBasePath(basePath, '/');
    const withAssetPaths = rewriteClientAssetPaths(html, normalizedBasePath);
    const snippet = `<meta name="nms-site-base-path" content="${escapeHtmlAttribute(normalizedBasePath)}" />`;
    const headOpen = /<head(\s[^>]*)?>/i.exec(withAssetPaths);
    if (!headOpen) {
        return `${snippet}${withAssetPaths}`;
    }
    const insertAt = headOpen.index + headOpen[0].length;
    return `${withAssetPaths.slice(0, insertAt)}${snippet}${withAssetPaths.slice(insertAt)}`;
}

export interface ClientStaticHandlerOptions {
    clientBuild: string;
    getSiteAccessPath?: () => string;
    getSiteConfig?: (() => any) | null;
}

export function createClientStaticHandler({
    clientBuild,
    getSiteAccessPath = () => '/',
    getSiteConfig = null,
}: ClientStaticHandlerOptions) {
    const staticHandler = express.static(clientBuild, CLIENT_STATIC_OPTIONS);

    return (req: Request, res: Response, next: NextFunction): void => {
        const siteConfig = typeof getSiteConfig === 'function'
            ? (getSiteConfig() || {})
            : { accessPath: typeof getSiteAccessPath === 'function' ? getSiteAccessPath() : getSiteAccessPath };
        const siteAccessPath = normalizeClientBasePath(siteConfig.accessPath, '/');
        const relativePath = stripClientBasePath(req.path, siteAccessPath);
        if (!relativePath || relativePath === '/' || !extname(relativePath)) {
            return next();
        }

        const originalUrl = req.url;
        const queryIndex = originalUrl.indexOf('?');
        const query = queryIndex >= 0 ? originalUrl.slice(queryIndex) : '';
        req.url = `${relativePath}${query}`;
        return staticHandler(req, res, (error) => {
            req.url = originalUrl;
            return next(error);
        });
    };
}

export interface ClientBuildFallbackHandlerOptions {
    clientIndexFile: string;
    hasClientIndex: (() => boolean) | boolean;
    missingBuildMessage?: string;
    getSiteAccessPath?: () => string;
    getSiteConfig?: (() => any) | null;
    readClientIndexFile?: (file: string) => string;
}

const defaultReadClientIndexFile = (file: string): string => fs.readFileSync(file, 'utf8');

export function createClientBuildFallbackHandler({
    clientIndexFile,
    hasClientIndex,
    missingBuildMessage = DEFAULT_MISSING_CLIENT_BUILD_MESSAGE,
    getSiteAccessPath = () => '/',
    getSiteConfig = null,
    readClientIndexFile = defaultReadClientIndexFile,
}: ClientBuildFallbackHandlerOptions) {
    const useDiskCache = readClientIndexFile === defaultReadClientIndexFile;
    let cachedMtimeMs = -1;
    let cachedSize = -1;
    let cachedRawHtml = '';
    const injectedCache = new Map<string, string>();

    const readCachedHtml = (): string => {
        if (!useDiskCache) {
            return readClientIndexFile(clientIndexFile);
        }
        const stat = fs.statSync(clientIndexFile);
        if (stat.mtimeMs !== cachedMtimeMs || stat.size !== cachedSize || !cachedRawHtml) {
            cachedRawHtml = defaultReadClientIndexFile(clientIndexFile);
            cachedMtimeMs = stat.mtimeMs;
            cachedSize = stat.size;
            injectedCache.clear();
        }
        return cachedRawHtml;
    };

    const getInjectedHtml = (siteAccessPath: string): string => {
        if (!useDiskCache) {
            return injectClientBasePath(readClientIndexFile(clientIndexFile), siteAccessPath);
        }
        const rawHtml = readCachedHtml();
        const existing = injectedCache.get(siteAccessPath);
        if (existing !== undefined) {
            return existing;
        }
        const rendered = injectClientBasePath(rawHtml, siteAccessPath);
        if (injectedCache.size > 16) {
            injectedCache.clear();
        }
        injectedCache.set(siteAccessPath, rendered);
        return rendered;
    };

    return (req: Request, res: Response, next: NextFunction): void | Response => {
        const siteConfig = typeof getSiteConfig === 'function'
            ? (getSiteConfig() || {})
            : { accessPath: typeof getSiteAccessPath === 'function' ? getSiteAccessPath() : getSiteAccessPath };
        const siteAccessPath = normalizeClientBasePath(siteConfig.accessPath, '/');
        const relativePath = stripClientBasePath(req.path, siteAccessPath);

        if (!shouldServeClientRequest(req.path, siteAccessPath)) {
            return next();
        }
        if (relativePath && relativePath !== '/' && !!extname(relativePath)) {
            return next();
        }

        const exists = typeof hasClientIndex === 'function'
            ? !!hasClientIndex()
            : !!hasClientIndex;
        if (!exists) {
            cachedMtimeMs = -1;
            cachedRawHtml = '';
            injectedCache.clear();
            return res.status(503).type('text/plain').send(missingBuildMessage);
        }
        try {
            const html = getInjectedHtml(siteAccessPath);
            if (typeof res.setHeader === 'function') {
                res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
                res.setHeader('Pragma', 'no-cache');
                res.setHeader('Expires', '0');
            }
            return res.type('html').send(html);
        } catch (error) {
            return next(error);
        }
    };
}

export interface RegisterClientBuildRoutesOptions {
    rootDir?: string;
    missingBuildMessage?: string;
    getSiteAccessPath?: () => string;
    getSiteConfig?: (() => any) | null;
}

export function registerClientBuildRoutes(app: Express, options: RegisterClientBuildRoutesOptions = {}) {
    const {
        rootDir,
        missingBuildMessage = DEFAULT_MISSING_CLIENT_BUILD_MESSAGE,
        getSiteAccessPath = () => '/',
        getSiteConfig = null,
    } = options;
    const { clientBuild, clientIndexFile } = resolveClientBuildPaths(rootDir);
    const hasClientIndex = fs.existsSync(clientIndexFile);

    if (!hasClientIndex) {
        console.warn(`[Client] Build file not found: ${clientIndexFile}`);
    }

    app.use(createClientStaticHandler({
        clientBuild,
        getSiteAccessPath,
        getSiteConfig,
    }));
    app.get('*', createClientBuildFallbackHandler({
        clientIndexFile,
        hasClientIndex: () => fs.existsSync(clientIndexFile),
        missingBuildMessage,
        getSiteAccessPath,
        getSiteConfig,
    }));

    return { clientBuild, clientIndexFile, hasClientIndex };
}
