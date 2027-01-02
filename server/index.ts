import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import { createServer, type Server as HttpServer } from 'http';
import { randomUUID } from 'crypto';
import fs from 'fs';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import config from './config.js';
import { closeWebSocketServer, initWebSocket } from './wsServer.js';
import { authMiddleware, adminOnly, auditorOrAbove } from './middleware/auth.js';
import authRoutes from './routes/auth.js';
import serverRoutes from './routes/servers.js';
import proxyRoutes from './routes/proxy.js';
import subscriptionRoutes from './routes/subscriptions.js';
import batchRoutes from './routes/batch.js';
import capabilitiesRoutes from './routes/capabilities.js';
import protocolSchemasRoutes from './routes/protocolSchemas.js';
import auditRoutes from './routes/audit.js';
import trafficRoutes from './routes/traffic.js';
import userPolicyRoutes from './routes/userPolicy.js';
import userGroupRoutes from './routes/userGroups.js';
import wsAuthRoutes from './routes/wsAuth.js';
import systemRoutes from './routes/system.js';
import usersRoutes from './routes/users.js';
import clientsRoutes from './routes/clients.js';
import certificatesRoutes from './routes/certificates.js';
import xrayConfigRoutes from './routes/xrayConfig.js';
import { bootstrapDatabase } from './db/bootstrap.js';
import { flushSnapshotQueue } from './db/snapshots.js';
import { getStoreModes } from './db/runtimeModes.js';
import { closeDb, isDbEnabled, isDbReady, dbQuery } from './db/client.js';
import { closeSqliteDb } from './db/sqliteClient.js';
import { backfillStoresToDatabase, hydrateStoresFromDatabase } from './store/storeRegistry.js';
import systemSettingsStore from './store/systemSettingsStore.js';
import subscriptionTokenStore from './store/subscriptionTokenStore.js';
import auditStore from './store/auditStore.js';
import notificationService from './lib/notifications.js';
import { closeSecurityAuditLog } from './lib/securityAudit.js';
import { pickRequestText } from './lib/requestLocale.js';
import { createResponseMessageLocalizer } from './lib/responseMessageLocalizer.js';
import { normalizeClientBasePath, registerClientBuildRoutes, shouldServeClientRequest } from './lib/clientBuild.js';
import { createCamouflageAssetMiddleware } from './lib/siteCamouflage.js';
import { createCamouflageNotFoundMiddleware } from './middleware/siteCamouflage.js';
import { createSearchBotProtectionMiddleware } from './middleware/searchBotProtection.js';
import { createCompressionMiddleware } from './middleware/compression.js';
import { createSecurityHeadersMiddleware, redactRequestUrl } from './lib/httpSecurity.js';
import serverHealthMonitor from './lib/serverHealthMonitor.js';
import { startServerPanelSnapshotWarmLoop, stopServerPanelSnapshotWarmLoop } from './lib/serverPanelSnapshotService.js';
import { startClusterStatusWarmLoop, stopClusterStatusWarmLoop } from './lib/serverStatusService.js';
import telegramAlertService from './lib/telegramAlertService.js';
import subscriptionExpiryNotifier from './lib/subscriptionExpiryNotifier.js';
import userLifecycleService from './lib/userLifecycleService.js';
import inboundPortProbeService from './lib/inboundPortProbeService.js';
import backupScheduler from './lib/backupScheduler.js';
import { uploadBackupOffsite } from './lib/offsiteBackupService.js';
import { authorizeMetricsRequest, renderPrometheusMetrics } from './lib/metricsService.js';
import { getAcmeHttpChallengeResponse, stopCertificateRenewalLoop } from './services/acmeService.js';
import { startTrafficStatsWarmLoop, stopTrafficStatsWarmLoop } from './store/trafficStatsStore.js';
import { pathToFileURL } from 'url';
import { resolve } from 'path';

function shouldServeClientBuild(): boolean {
    return process.env.SERVE_CLIENT !== 'false';
}

export function createApp(options: { serveClientBuild?: boolean } = {}): Express {
    const app = express();
    const serveClientBuild = options.serveClientBuild ?? shouldServeClientBuild();

    // Middleware
    app.set('trust proxy', config.security.trustProxy);
    app.disable('x-powered-by');
    app.use(createSecurityHeadersMiddleware({
        nodeEnv: config.nodeEnv,
        hstsEnabled: config.security.hstsEnabled,
        hstsMaxAgeSeconds: config.security.hstsMaxAgeSeconds,
    }));
    app.use(createCompressionMiddleware());
    app.use(createSearchBotProtectionMiddleware({
        isPublicCamouflageRequest: (req: Request) => {
            const pathname = String(req.path || '/');
            if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/ws' || pathname.startsWith('/ws/') || pathname.startsWith('/.well-known/') || pathname === '/metrics') {
                return false;
            }
            const siteConfig = systemSettingsStore.getSite() || {};
            if (siteConfig.camouflageEnabled !== true) return false;
            const siteAccessPath = normalizeClientBasePath(siteConfig.accessPath, '/');
            if (siteAccessPath === '/') return false;
            return !shouldServeClientRequest(pathname, siteAccessPath);
        },
    }));
    app.use(cors((req, callback) => {
        const requestOrigin = String(req.headers.origin || '').trim();
        if (!requestOrigin) {
            return callback(null, { origin: false, credentials: true });
        }
        const isProduction = process.env.NODE_ENV === 'production' || config.nodeEnv === 'production';
        if (!isProduction) {
            return callback(null, { origin: true, credentials: true });
        }
        const configuredOrigins = new Set(
            String(process.env.CORS_ALLOWED_ORIGINS || '')
                .split(',')
                .map((item) => item.trim().replace(/\/+$/, '').toLowerCase())
                .filter(Boolean)
        );
        const normalizedOrigin = requestOrigin.replace(/\/+$/, '').toLowerCase();
        if (configuredOrigins.size > 0) {
            return callback(null, {
                origin: configuredOrigins.has(normalizedOrigin),
                credentials: true,
            });
        }
        try {
            const originHost = new URL(requestOrigin).host.toLowerCase();
            const requestHost = String(req.get('host') || '').trim().toLowerCase();
            return callback(null, {
                origin: Boolean(requestHost && originHost === requestHost),
                credentials: true,
            });
        } catch {
            return callback(null, { origin: false, credentials: true });
        }
    }));
    app.use(cookieParser());
    app.use(express.json({ limit: '1mb', strict: false }));
    app.use(express.urlencoded({ extended: true, limit: '1mb' }));

    // ── Request ID ───────────────────────────────────────────
    const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    app.use((req: Request, res: Response, _next: NextFunction) => {
        const external = String(req.headers['x-request-id'] || '').trim();
        (req as any).id = (external && REQUEST_ID_PATTERN.test(external)) ? external : randomUUID();
        res.setHeader('X-Request-Id', (req as any).id);
        _next();
    });

    // ── Request Logging ──────────────────────────────────────
    app.use((req: Request, res: Response, _next: NextFunction) => {
        const start = Date.now();
        res.on('finish', () => {
            const duration = Date.now() - start;
            if (req.path === '/api/health' || req.path === '/api/auth/check') return;
            const level = res.statusCode >= 500 ? 'error' : (res.statusCode >= 400 ? 'warn' : 'log');
            const safeUrl = redactRequestUrl(req.originalUrl);
            console[level](
                `[${(req as any).id?.slice(0, 8)}] ${req.method} ${safeUrl} ${res.statusCode} ${duration}ms`,
            );
        });
        _next();
    });

    // ── Health & Readiness Checks ────────────────────────────
    app.get('/api/health', (_req: Request, res: Response) => {
        res.json({
            status: 'ok',
            uptime: Math.floor(process.uptime()),
            env: config.nodeEnv,
        });
    });

    app.get('/api/ready', async (_req: Request, res: Response) => {
        const checks: Record<string, { ok: boolean; detail?: string }> = {};
        try {
            fs.mkdirSync(config.dataDir, { recursive: true });
            fs.accessSync(config.dataDir, fs.constants.W_OK);
            checks.dataDir = { ok: true };
        } catch (err: any) {
            checks.dataDir = { ok: false, detail: err?.message || 'DATA_DIR not writable' };
        }

        if (isDbEnabled()) {
            try {
                if (!isDbReady()) {
                    checks.database = { ok: false, detail: 'PostgreSQL pool not ready' };
                } else {
                    await dbQuery('SELECT 1');
                    checks.database = { ok: true };
                }
            } catch (err: any) {
                checks.database = { ok: false, detail: err?.message || 'PostgreSQL ping failed' };
            }
        } else {
            checks.database = { ok: true, detail: 'disabled (file mode)' };
        }

        const ready = Object.values(checks).every((c) => c.ok);
        return res.status(ready ? 200 : 503).json({
            ready,
            status: ready ? 'ready' : 'not_ready',
            uptime: Math.floor(process.uptime()),
            checks,
        });
    });

    // ── Prometheus /metrics (disabled by default; static Bearer Token or loopback-only) ──
    app.get('/metrics', (req: Request, res: Response) => {
        const auth = authorizeMetricsRequest(req);
        if (!auth.allowed) {
            if (auth.status === 401) {
                res.setHeader('WWW-Authenticate', 'Bearer realm="nms-metrics"');
            }
            return res.status(auth.status).type('text/plain').send(auth.reason || 'Forbidden');
        }
        res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).send(renderPrometheusMetrics());
    });

    // ── Rate Limiting ──────────────────────────────────────────
    const apiLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: config.nodeEnv === 'development' ? 5000 : 1200,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        message: (req: Request) => ({
            success: false,
            msg: pickRequestText(req, '请求过于频繁，请稍后再试', 'Too many requests. Please try again later.'),
        }),
        skip: (req: Request) => {
            const path = String(req.path || '');
            return path.startsWith('/subscriptions/public/')
                || path.startsWith('/ws/ticket')
                || path.startsWith('/auth/check');
        },
    });
    // Translate known store/library error messages for en-US clients.
    app.use('/api', createResponseMessageLocalizer());
    app.use('/api', apiLimiter);

    // ── Public subscription rate limiter ────────────────────────
    const publicSubLimiter = rateLimit({
        windowMs: 60 * 1000,
        max: 60,
        standardHeaders: 'draft-7',
        legacyHeaders: true,
        message: { success: false, msg: 'Too many requests' },
    });
    app.use('/api/subscriptions/public', publicSubLimiter);

    // ── API Routes ─────────────────────────────────────────────
    app.use('/api/auth', authRoutes);
    app.use('/api/ws', authMiddleware, auditorOrAbove, wsAuthRoutes);

    // Management & Operations routes
    app.use('/api/capabilities', authMiddleware, auditorOrAbove, capabilitiesRoutes);
    app.use('/api/protocol-schemas', authMiddleware, auditorOrAbove, protocolSchemasRoutes);
    app.use('/api/audit', authMiddleware, auditorOrAbove, auditRoutes);
    app.use('/api/traffic', authMiddleware, auditorOrAbove, trafficRoutes);

    app.use('/api/servers', authMiddleware, auditorOrAbove, serverRoutes);
    app.use('/api/panel', authMiddleware, auditorOrAbove, proxyRoutes);
    app.use('/api/batch', authMiddleware, auditorOrAbove, batchRoutes);
    app.use('/api/jobs', authMiddleware, auditorOrAbove, batchRoutes);
    app.use('/api/user-policy', authMiddleware, auditorOrAbove, userPolicyRoutes);
    app.use('/api/user-groups', authMiddleware, auditorOrAbove, userGroupRoutes);
    app.use('/api/users', authMiddleware, auditorOrAbove, usersRoutes);
    app.use('/api/clients', authMiddleware, auditorOrAbove, clientsRoutes);
    app.use('/api/certificates', authMiddleware, auditorOrAbove, certificatesRoutes);
    app.use('/api/system', authMiddleware, auditorOrAbove, systemRoutes);
    app.use('/api/xray', authMiddleware, adminOnly, xrayConfigRoutes);

    // Subscriptions
    app.use('/api/subscriptions', subscriptionRoutes);

    // ACME HTTP-01 Challenge Endpoint (RFC 8555)
    app.get('/.well-known/acme-challenge/:token', (req: Request, res: Response) => {
        const challengeResponse = getAcmeHttpChallengeResponse(req.params.token);
        if (!challengeResponse) {
            return res.status(404).type('text/plain').send('Not Found');
        }
        return res.status(200).type('text/plain').send(challengeResponse);
    });

    app.use('/api', (_req: Request, res: Response) => {
        res.status(404).json({
            success: false,
            msg: 'API route not found',
        });
    });

    // Serve React build in production
    if (serveClientBuild) {
        registerClientBuildRoutes(app, {
            getSiteConfig: () => systemSettingsStore.getSite(),
        });
    }

    app.use(createCamouflageAssetMiddleware({
        getSiteConfig: () => systemSettingsStore.getSite(),
    }));

    app.use(createCamouflageNotFoundMiddleware({
        getSiteConfig: () => systemSettingsStore.getSite(),
    }));

    app.use((_req: Request, res: Response) => {
        res.status(404).type('text/plain').send('Not Found');
    });

    // ── Global Error Handler ───────────────────────────────────
    // eslint-disable-next-line no-unused-vars
    app.use((err: any, req: Request, res: Response, next: NextFunction) => {
        if (res.headersSent) {
            return next(err);
        }
        const errObj = err as any;
        const isPayloadTooLarge = errObj?.type === 'entity.too.large';
        const isJsonSyntaxError = err instanceof SyntaxError
            && (errObj?.type === 'entity.parse.failed' || 'body' in err || Number(errObj?.status || errObj?.statusCode) === 400);

        const rawStatus = Number(errObj?.status || errObj?.statusCode);
        let status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
            ? rawStatus
            : 500;
        if (isPayloadTooLarge) {
            status = 413;
        } else if (isJsonSyntaxError) {
            status = 400;
        }

        const isProduction = process.env.NODE_ENV === 'production' || config.nodeEnv === 'production';
        const rawMessage = typeof err?.message === 'string' ? err.message : '';
        const hasNonEmptyMessage = rawMessage.trim().length > 0;

        let message: string;
        if (isPayloadTooLarge) {
            message = pickRequestText(req, '请求体过大', 'Request payload too large');
        } else if (isJsonSyntaxError) {
            message = pickRequestText(req, '请求 JSON 格式无效', 'Invalid JSON payload');
        } else if (status >= 400 && status < 500) {
            message = hasNonEmptyMessage
                ? rawMessage
                : pickRequestText(req, '请求无效', 'Bad request');
        } else {
            const fallback500 = pickRequestText(req, '服务器内部错误', 'Internal server error');
            message = isProduction
                ? fallback500
                : (hasNonEmptyMessage ? rawMessage : fallback500);
        }

        console.error(`[Error] ${req.method} ${redactRequestUrl(req.originalUrl)} →`, err?.stack || err);
        res.status(status).json({ success: false, msg: message });
    });

    return app;
}

process.on('unhandledRejection', (reason) => {
    console.error('[Unhandled Rejection]', reason);
});
process.on('uncaughtException', (err) => {
    console.error('[Uncaught Exception]', err);
    setTimeout(() => process.exit(1), 1000);
});

let activeHttpServer: HttpServer | null = null;

function setupGracefulShutdown(httpServer: HttpServer) {
    activeHttpServer = httpServer;
    let shutdownInProgress = false;

    function shutdown(signal: string) {
        if (shutdownInProgress) return;
        shutdownInProgress = true;
        console.log(`\n  ⏳ Received ${signal}, shutting down gracefully...`);

        serverHealthMonitor.stop();
        userLifecycleService.stop();
        inboundPortProbeService.stop();
        stopClusterStatusWarmLoop();
        stopServerPanelSnapshotWarmLoop();
        stopTrafficStatsWarmLoop();
        telegramAlertService.stop();
        backupScheduler.stop();
        subscriptionExpiryNotifier.stop();
        stopCertificateRenewalLoop();

        const flushAndExit = (code: number) => {
            // Audit writes are coalesced on a timer; persist anything still pending
            // before the DB snapshot queue drains.
            Promise.resolve()
                .then(() => (notificationService as any).flush?.())
                .catch(() => {})
                .then(() => subscriptionTokenStore.flush?.())
                .catch(() => {})
                .then(() => auditStore.flush())
                .catch(() => {})
                .then(() => closeSecurityAuditLog())
                .catch(() => {})
                .then(() => flushSnapshotQueue())
                .catch(() => {})
                .then(() => closeDb())
                .catch(() => {})
                .then(() => closeSqliteDb())
                .catch(() => {})
                .finally(() => process.exit(code));
        };

        if (activeHttpServer) {
            activeHttpServer.close(() => {
                console.log('  ✅ HTTP server closed');
                flushAndExit(0);
            });
            void closeWebSocketServer().then(() => {
                activeHttpServer?.closeIdleConnections?.();
            });
            setTimeout(() => {
                console.warn('  ⚠️  Forcing shutdown after timeout');
                flushAndExit(1);
            }, 10_000).unref();
        } else {
            void closeWebSocketServer().finally(() => flushAndExit(0));
        }
    }

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

const app = createApp();
let lifecycleRecoveryHookRegistered = false;

export function createHttpServer(options: { app?: Express; enableWebSocket?: boolean } = {}) {
    const serverApp = options.app || app;
    const httpServer = createServer(serverApp);
    if (options.enableWebSocket !== false) {
        initWebSocket(httpServer);
    }
    return { app: serverApp, httpServer };
}

export async function bootstrapRuntime() {
    const dbBoot = await bootstrapDatabase();
    if ((dbBoot.enabled && dbBoot.ready) || dbBoot.sqliteReady) {
        const modes = getStoreModes();
        if (dbBoot.ready) {
            console.log(`  🗄️  Database ready (schema: ${dbBoot.schema || 'n/a'})`);
        } else if (dbBoot.sqliteReady) {
            console.log('  🗄️  SQLite snapshot storage ready');
        }
        console.log(`  🧭 Store modes: read=${modes.readMode}, write=${modes.writeMode}`);
        if (dbBoot.error) {
            console.warn(`  ⚠️  Database bootstrap warning: ${dbBoot.error}`);
        }

        if (modes.readMode === 'db' || dbBoot.sqliteReady) {
            const hydration = await hydrateStoresFromDatabase();
            console.log(`  ♻️  Store hydration from DB: ${hydration.loaded}/${hydration.total} loaded`);
        }

        if (modes.writeMode === 'dual' || modes.writeMode === 'db' || dbBoot.sqliteReady) {
            const baseline = await backfillStoresToDatabase({
                dryRun: false,
                redact: config.db?.backfillRedact !== false,
            });
            console.log(`  💾 DB baseline sync: ${baseline.success}/${baseline.total} stores synced`);
        }
    } else if (dbBoot.enabled) {
        console.warn(`  ⚠️  Database init failed: ${dbBoot.error || 'unknown error'}`);
        console.warn('  ⚠️  Falling back to file-backed stores');
    }
}

// ── Start ──────────────────────────────────────────────────
export async function startServer(options: { port?: number | string; host?: string; app?: Express; enableWebSocket?: boolean } = {}) {
    await bootstrapRuntime();
    const port = Number(options.port || config.port);
    const explicitHost = String(options.host || process.env.HOST || process.env.LISTEN_HOST || '').trim();
    let listenHost = explicitHost || String(config.host || '::').trim() || '::';
    const { app: serverApp, httpServer } = createHttpServer({
        app: options.app || app,
        enableWebSocket: options.enableWebSocket,
    });
    if (!lifecycleRecoveryHookRegistered) {
        lifecycleRecoveryHookRegistered = true;
        serverHealthMonitor.onServerRecovered(({ serverId }) => {
            void userLifecycleService.replayPendingForServer(serverId).catch((err: any) => {
                console.error('[UserLifecycleService] recovery replay failed:', err?.message || err);
            });
        });
    }
    serverHealthMonitor.start();
    startClusterStatusWarmLoop({
        intervalMs: config.performance?.clusterStatusIntervalMs,
    });
    startServerPanelSnapshotWarmLoop({
        intervalMs: config.performance?.panelSnapshotIntervalMs,
    });
    startTrafficStatsWarmLoop();
    telegramAlertService.start();
    backupScheduler.setOffsiteUploadHook((archive) => uploadBackupOffsite(archive));
    backupScheduler.start();
    subscriptionExpiryNotifier.start();
    userLifecycleService.start();
    inboundPortProbeService.start();

    const listenOnHost = (targetHost: string) => new Promise<void>((resolvePromise, rejectPromise) => {
        httpServer.once('error', rejectPromise);
        httpServer.listen(port, targetHost, () => {
            httpServer.off('error', rejectPromise);
            resolvePromise();
        });
    });

    try {
        await listenOnHost(listenHost);
    } catch (err: any) {
        if (!explicitHost && listenHost === '::' && (err?.code === 'EAFNOSUPPORT' || err?.code === 'EADDRNOTAVAIL')) {
            console.warn(`  ⚠️  IPv6 dual-stack bind (::) unavailable (${err.code}), falling back to 0.0.0.0`);
            listenHost = '0.0.0.0';
            await listenOnHost(listenHost);
        } else {
            throw err;
        }
    }

    setupGracefulShutdown(httpServer);

    const displayHost = (listenHost === '::' || listenHost === '0.0.0.0')
        ? 'localhost'
        : (listenHost.includes(':') && !listenHost.startsWith('[') ? `[${listenHost}]` : listenHost);

    console.log(`\n  🚀 Node Management System (NMS) running on http://${displayHost}:${port} (bind: ${listenHost})`);
    console.log(`  📦 Environment: ${config.nodeEnv}`);
    console.log(`  🔗 API: http://${displayHost}:${port}/api\n`);

    return { app: serverApp, httpServer };
}

const entryHref = process.argv[1]
    ? pathToFileURL(resolve(process.argv[1])).href
    : '';

if (entryHref === import.meta.url) {
    startServer().catch((error) => {
        console.error('[Startup Error]', error);
        process.exit(1);
    });
}

export default app;
