import { Router } from 'express';
import multer from 'multer';
import { authMiddleware, adminOnly, operatorOrAbove, auditorOrAbove } from '../middleware/auth.js';
import serverStore from '../store/serverStore.js';
import userStore from '../store/userStore.js';
import systemSettingsStore from '../store/systemSettingsStore.js';
import certificateStore from '../store/certificateStore.js';
import subscriptionTokenStore from '../store/subscriptionTokenStore.js';
import inviteCodeStore from '../store/inviteCodeStore.js';
import { invalidatePublicSubCache } from './subscriptions.js';
import { appendSecurityAudit } from '../lib/securityAudit.js';
import config from '../config.js';
import { toHttpError } from '../lib/httpError.js';
import { formatHostHeaderWithPort } from '../lib/ipGeoResolver.js';
import { normalizeClientBasePath } from '../lib/clientBuild.js';
import { resolveRequestLocale, pickRequestText } from '../lib/requestLocale.js';
import batchRiskTokenStore, {
    assessBatchRisk,
    buildBatchRiskOperationKey,
} from '../lib/batchRiskControl.js';
import {
    getSnapshotStatus,
    listSnapshotPrivacyRedactionStoreKeys,
    listSnapshotsMeta,
    shouldApplySnapshotPrivacyRedaction,
} from '../db/snapshots.js';
import { getStoreModes, getSupportedModes } from '../db/runtimeModes.js';
import { saveRuntimeModesToDb } from '../db/modeState.js';
import { isDbEnabled, isDbReady } from '../db/client.js';
import {
    backfillStoresToDatabase,
    hydrateStoresFromDatabase,
    listStoreKeys,
} from '../store/storeRegistry.js';
import taskQueue, { TASK_STATUS } from '../lib/taskQueue.js';
import notificationService from '../lib/notifications.js';
import { getEmailStatus, verifySmtpConnection } from '../lib/mailer.js';
import alertEngine from '../lib/alertEngine.js';
import { sendWebhookAlert } from '../lib/alertWebhookService.js';
import { getServerPanelSnapshots, invalidateServerPanelSnapshotCache } from '../lib/serverPanelSnapshotService.js';
import serverHealthMonitor from '../lib/serverHealthMonitor.js';
import telegramAlertService from '../lib/telegramAlertService.js';
import backupScheduler from '../lib/backupScheduler.js';
import {
    getOffsiteBackupStatus,
    testOffsiteBackupConnection,
    uploadBackupOffsite,
} from '../lib/offsiteBackupService.js';
import { sendOperationalNoticeEmail } from '../lib/mailer.js';
import {
    createBackupArchive,
    deleteLocalBackupArchive,
    getBackupStatus,
    inspectBackupArchive,
    readLocalBackupArchive,
    restoreBackupArchive,
    restoreLocalBackupArchive,
    saveBackupArchiveLocally,
} from '../lib/systemBackup.js';
import { normalizeBoolean } from '../lib/normalize.js';
import {
    buildRegisteredUserNoticePreview,
    normalizeNoticeScope,
    resolveRegisteredUserNoticeRecipients,
    sendRegisteredUserNoticeCampaign,
} from '../services/registeredUserNoticeService.js';
import { createAndSendInviteRegistrationEmail } from '../services/inviteRegistrationService.js';
import {
    applySecurityBootstrap,
    getSecurityBootstrapStatus,
} from '../lib/securityBootstrap.js';
import { canTrustForwardedHeaders } from '../lib/requestIp.js';
import lifecycleStateStore from '../store/lifecycleStateStore.js';
import userLifecycleService from '../lib/userLifecycleService.js';
import inboundPortProbeService from '../lib/inboundPortProbeService.js';

const router = Router();
const backupUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 },
});

function handleBackupUpload(req: any, res: any, next: any) {
    backupUpload.single('file')(req, res, (err: any) => {
        if (!err) {
            return next();
        }
        if (err?.name === 'MulterError' || err instanceof multer.MulterError) {
            const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
            const msg = err.code === 'LIMIT_FILE_SIZE'
                ? '备份文件过大（最大支持 100MB）'
                : (err.message || '上传备份文件失败');
            return res.status(status).json({
                success: false,
                msg,
            });
        }
        return res.status(400).json({
            success: false,
            msg: err?.message || '上传备份文件无效',
        });
    });
}

function normalizeMode(value, allowed: any[] = [], fallback = '') {
    const text = String(value || '').trim().toLowerCase();
    if (allowed.includes(text)) return text;
    return fallback;
}

function normalizeStoreKeys(input) {
    if (typeof input === 'string') {
        return Array.from(new Set(
            input
                .split(',')
                .map((item) => item.trim())
                .filter(Boolean)
        ));
    }
    if (!Array.isArray(input)) return [];
    return Array.from(new Set(input.map((item) => String(item || '').trim()).filter(Boolean)));
}

function pickFirstHeaderValue(value: unknown): string {
    const first = Array.isArray(value) ? value[0] : value;
    return String(first || '').split(',')[0].trim();
}

function buildSiteEntryUrl(req) {
    const trustedForwarded = canTrustForwardedHeaders(req);
    const forwardedProto = trustedForwarded
        ? pickFirstHeaderValue(req.headers['x-forwarded-proto']).toLowerCase()
        : '';
    const rawProtocol = forwardedProto || String(req.protocol || 'http').trim().toLowerCase() || 'http';
    const protocol = rawProtocol === 'https' ? 'https' : 'http';
    const forwardedHost = trustedForwarded ? pickFirstHeaderValue(req.headers['x-forwarded-host']) : '';
    const forwardedPort = trustedForwarded ? pickFirstHeaderValue(req.headers['x-forwarded-port']) : '';
    const rawHost = forwardedHost || String((typeof req.get === 'function' ? req.get('host') : '') || req.headers?.host || '').trim();
    const host = formatHostHeaderWithPort(rawHost, forwardedHost ? forwardedPort : '');
    if (!host) return '';

    const siteAccessPath = normalizeClientBasePath(systemSettingsStore.getSite().accessPath, '/');
    const pathname = siteAccessPath === '/' ? '/' : `${siteAccessPath}/`;

    try {
        return new URL(pathname, `${protocol}://${host}`).toString();
    } catch {
        return '';
    }
}

router.use(authMiddleware);

router.get('/settings', adminOnly, (req, res) => {
    return res.json({
        success: true,
        obj: systemSettingsStore.getAll(),
    });
});

router.get('/security/bootstrap-status', adminOnly, (req, res) => {
    try {
        return res.json({
            success: true,
            obj: getSecurityBootstrapStatus(req.user),
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || '无法获取安全启动状态',
        });
    }
});

router.post('/security/bootstrap', adminOnly, (req, res) => {
    try {
        const result = applySecurityBootstrap(req.body || {}, req.user);
        appendSecurityAudit('security_bootstrap_completed', req, {
            envFile: result.envFile,
            serverCount: result.stats?.serverCount || 0,
            telegramRotated: result.credentialRotation?.telegramRotated === true,
            rotatedFields: result.credentialRotation?.serverRotation?.rotatedFields || 0,
        }, {
            outcome: 'success',
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, '安全启动向导已完成', 'Security setup wizard completed'),
            obj: result,
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || '安全启动向导执行失败',
        });
    }
});

router.get('/invite-codes', adminOnly, (req, res) => {
    return res.json({
        success: true,
        obj: inviteCodeStore.list(),
    });
});

router.post('/invite-codes', adminOnly, (req, res) => {
    try {
        const created = inviteCodeStore.create({
            createdBy: req.user?.username || req.user?.role || 'admin',
            count: req.body?.count,
            usageLimit: req.body?.usageLimit,
            subscriptionDays: req.body?.subscriptionDays,
            groupId: req.body?.groupId,
            trafficLimitBytes: req.body?.trafficLimitBytes,
            limitIp: req.body?.limitIp,
            expiresAt: req.body?.expiresAt,
        });
        appendSecurityAudit('invite_code_created', req, {
            inviteId: created.invite?.id || '',
            preview: created.invite?.preview || '',
            count: created.count || 1,
            usageLimit: created.usageLimit || 1,
            subscriptionDays: created.subscriptionDays || 0,
            groupId: created.groupId || '',
            trafficLimitBytes: created.trafficLimitBytes ?? null,
            limitIp: created.limitIp ?? null,
            expiresAt: created.expiresAt || null,
        });
        const createdCount = Number(created.count || created.codes?.length || 1);
        return res.json({
            success: true,
            msg: createdCount > 1 ? `已生成 ${createdCount} 个邀请码` : '邀请码已创建',
            obj: created,
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || '创建邀请码失败',
        });
    }
});

router.post('/invite-codes/send', adminOnly, async (req, res) => {
    if (!getEmailStatus().configured) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, 'SMTP 未配置，无法发送邀请码邮件', 'SMTP is not configured; the invite code email cannot be sent'),
        });
    }

    try {
        const result = await createAndSendInviteRegistrationEmail({
            email: req.body?.email,
            usageLimit: 1,
            subscriptionDays: req.body?.subscriptionDays,
            groupId: req.body?.groupId,
            trafficLimitBytes: req.body?.trafficLimitBytes,
            limitIp: req.body?.limitIp,
            expiresAt: req.body?.expiresAt,
            locale: resolveRequestLocale(req),
            actor: req.user?.username || req.user?.role || 'admin',
            registrationUrl: buildSiteEntryUrl(req),
        });

        appendSecurityAudit('invite_code_email_sent', req, {
            inviteId: result.invite?.id || '',
            preview: result.invite?.preview || '',
            email: result.recipientEmail,
            targetEmail: result.recipientEmail,
            usageLimit: Number(result.usageLimit || 1),
            subscriptionDays: Number(result.subscriptionDays || 0),
        }, { outcome: 'success' });

        return res.json({
            success: true,
            msg: pickRequestText(req, `邀请码已发送至 ${result.recipientEmail}`, `Invite code sent to ${result.recipientEmail}`),
            obj: {
                recipientEmail: result.recipientEmail,
                registrationUrl: result.registrationUrl,
                usageLimit: result.usageLimit,
                subscriptionDays: result.subscriptionDays,
                invite: result.invite,
            },
        });
    } catch (error) {
        const httpError = toHttpError(error, 400, '发送邀请码失败');
        appendSecurityAudit('invite_code_email_sent', req, {
            email: String(req.body?.email || '').trim().toLowerCase(),
            inviteId: httpError.details?.inviteId || '',
            preview: httpError.details?.preview || '',
            error: httpError.message || '发送邀请码失败',
        }, { outcome: 'failed' });

        return res.status(httpError.status || 400).json({
            success: false,
            msg: httpError.message || '发送邀请码失败',
        });
    }
});

router.delete('/invite-codes/:id', adminOnly, (req, res) => {
    try {
        const revoked = inviteCodeStore.revoke(req.params.id, {
            revokedBy: req.user?.username || req.user?.role || 'admin',
        });
        appendSecurityAudit('invite_code_revoked', req, {
            inviteId: revoked.id,
            preview: revoked.preview,
        }, { outcome: 'success' });
        return res.json({
            success: true,
            msg: pickRequestText(req, '邀请码已撤销', 'Invite code revoked'),
            obj: revoked,
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || '撤销邀请码失败',
        });
    }
});

router.get('/email/status', adminOnly, (req, res) => {
    return res.json({
        success: true,
        obj: getEmailStatus(),
    });
});

router.post('/email/test', adminOnly, async (req, res) => {
    try {
        const result = await verifySmtpConnection();
        appendSecurityAudit('smtp_connection_verified', req, {
            host: getEmailStatus().host,
            service: getEmailStatus().service,
            success: true,
        });
        return res.json({
            success: true,
            msg: result.message || 'SMTP 连接验证成功',
            obj: getEmailStatus(),
        });
    } catch (error) {
        appendSecurityAudit('smtp_connection_verified', req, {
            host: getEmailStatus().host,
            service: getEmailStatus().service,
            success: false,
            error: error.message || 'SMTP 连接验证失败',
            code: error.code || '',
            responseCode: Number.isFinite(Number(error.responseCode)) ? Number(error.responseCode) : null,
            command: error.command || '',
        });
        return res.status(400).json({
            success: false,
            msg: error.message || 'SMTP 连接验证失败',
            obj: {
                ...getEmailStatus(),
                lastVerification: getEmailStatus().lastVerification,
            },
        });
    }
});

router.post('/email/notice-users/preview', adminOnly, (req, res) => {
    const subject = String(req.body?.subject || '').trim();
    const message = String(req.body?.message || '').trim();
    const actionUrl = String(req.body?.actionUrl || '').trim();
    const actionLabel = String(req.body?.actionLabel || '').trim() || '查看详情';
    const scope = normalizeNoticeScope(req.body?.scope);
    const includeDisabled = normalizeBoolean(req.body?.includeDisabled, true);

    return res.json({
        success: true,
        obj: buildRegisteredUserNoticePreview({
            subject,
            message,
            actionUrl,
            actionLabel,
            scope,
            includeDisabled,
        }),
    });
});

router.post('/email/notice-users', adminOnly, async (req, res) => {
    const subject = String(req.body?.subject || '').trim();
    const message = String(req.body?.message || '').trim();
    const actionUrl = String(req.body?.actionUrl || '').trim();
    const actionLabel = String(req.body?.actionLabel || '').trim() || '查看详情';
    const scope = normalizeNoticeScope(req.body?.scope);
    const includeDisabled = normalizeBoolean(req.body?.includeDisabled, true);

    if (!subject) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '通知主题不能为空', 'Notification subject is required'),
        });
    }
    if (!message) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '通知内容不能为空', 'Notification content is required'),
        });
    }
    if (!getEmailStatus().configured) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, 'SMTP 未配置，无法发送变更通知', 'SMTP is not configured; the change notice cannot be sent'),
        });
    }

    const actor = req.user?.username || req.user?.userId || 'admin';
    const preview = resolveRegisteredUserNoticeRecipients(userStore.getAll(), { scope, includeDisabled });
    if (preview.recipients.length === 0) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '没有可发送的已注册用户邮箱', 'No registered user email addresses to send to'),
            obj: {
                recipientCount: 0,
                skippedCount: preview.skipped.length,
            },
        });
    }

    const { taskId, signal } = taskQueue.create({
        type: 'registered_user_notice',
        actor,
        meta: {
            subject,
            scope,
            includeDisabled,
            recipientCount: preview.recipients.length,
            skippedCount: preview.skipped.length,
        },
    });
    taskQueue.start(taskId);

    void (async () => {
        try {
            const result = await sendRegisteredUserNoticeCampaign(
                {
                    subject,
                    message,
                    actionUrl,
                    actionLabel,
                    scope,
                    includeDisabled,
                },
                {
                    signal,
                    onProgress: ({ step, total, label }) => {
                        taskQueue.updateProgress(taskId, { step, total, label });
                    },
                }
            );

            taskQueue.complete(taskId, result);
            notificationService.notify({
                type: 'registered_user_notice',
                severity: result.failed > 0 ? 'warning' : 'info',
                title: result.failed > 0 ? '变更通知部分发送失败' : '变更通知已发送',
                body: `成功 ${result.success}，失败 ${result.failed}，跳过 ${result.skipped}。`,
                meta: {
                    taskId,
                    subject,
                    ...result,
                },
            });
            appendSecurityAudit('registered_user_notice', { user: { username: actor } }, {
                subject,
                scope,
                includeDisabled,
                recipientCount: result.total,
                success: result.success,
                failed: result.failed,
                skipped: result.skipped,
            }, {
                outcome: result.failed > 0 ? 'failed' : 'success',
            });
        } catch (error) {
            if (signal?.aborted || taskQueue.isCancelled(taskId)) {
                notificationService.notify({
                    type: 'registered_user_notice',
                    severity: 'warning',
                    title: '变更通知任务已取消',
                    body: `任务 ${taskId.slice(0, 8)} 已取消。`,
                    meta: { taskId, subject },
                });
                appendSecurityAudit('registered_user_notice', { user: { username: actor } }, {
                    subject,
                    scope,
                    includeDisabled,
                    cancelled: true,
                }, {
                    outcome: 'failed',
                });
                return;
            }

            taskQueue.fail(taskId, error);
            notificationService.notify({
                type: 'registered_user_notice',
                severity: 'critical',
                title: '变更通知发送失败',
                body: error.message || '发送注册用户通知时发生错误',
                meta: { taskId, subject },
            });
            appendSecurityAudit('registered_user_notice', { user: { username: actor } }, {
                subject,
                scope,
                includeDisabled,
                error: error.message || '发送失败',
            }, {
                outcome: 'failed',
            });
        }
    })();

    return res.json({
        success: true,
        msg: pickRequestText(req, `通知发送任务已创建，目标 ${preview.recipients.length} 位用户`, `Notification task created for ${preview.recipients.length} user(s)`),
        obj: {
            taskId,
            recipientCount: preview.recipients.length,
            skippedCount: preview.skipped.length,
            scope,
            includeDisabled,
        },
    });
});

router.get('/backup/status', adminOnly, (req, res) => {
    return res.json({
        success: true,
        obj: {
            ...getBackupStatus(),
            scheduler: backupScheduler.getStatus(),
            offsite: getOffsiteBackupStatus(),
        },
    });
});

router.post('/backup/offsite/test', adminOnly, async (req, res) => {
    try {
        const result = await testOffsiteBackupConnection(
            req.body && Object.keys(req.body).length > 0 ? req.body : undefined
        );
        appendSecurityAudit('system_backup_offsite_tested', req, {
            provider: result.provider,
            target: result.target,
        }, { outcome: 'success' });
        return res.json({
            success: true,
            msg: pickRequestText(req, '异地备份连接测试成功', 'Offsite backup connection succeeded'),
            obj: result,
        });
    } catch (error: any) {
        appendSecurityAudit('system_backup_offsite_tested', req, {
            error: error?.message || 'offsite-test-failed',
        }, { outcome: 'failed' });
        return res.status(400).json({
            success: false,
            msg: error?.message || pickRequestText(req, '异地备份连接测试失败', 'Offsite backup connection failed'),
        });
    }
});

router.post('/backup/offsite/upload', adminOnly, async (req, res) => {
    try {
        const keys = normalizeStoreKeys(req.body?.keys);
        const archive = createBackupArchive({ keys });
        const result = await uploadBackupOffsite(
            { filename: archive.filename, buffer: archive.buffer },
            { configOverride: req.body?.config && typeof req.body.config === 'object' ? req.body.config : undefined }
        );
        if (!result.uploaded) {
            return res.status(400).json({
                success: false,
                msg: result.error || pickRequestText(req, '异地备份未开启或上传失败', 'Offsite backup is disabled or failed'),
                obj: result,
            });
        }
        appendSecurityAudit('system_backup_uploaded_offsite', req, {
            filename: archive.filename,
            provider: result.provider,
            remoteKey: result.remoteKey,
            prunedCount: result.pruned?.length || 0,
        }, { outcome: 'success' });
        return res.json({
            success: true,
            msg: pickRequestText(req, '加密备份已上传至异地存储', 'Encrypted backup uploaded to offsite storage'),
            obj: {
                ...result,
                status: getOffsiteBackupStatus(),
            },
        });
    } catch (error: any) {
        return res.status(500).json({
            success: false,
            msg: error?.message || pickRequestText(req, '上传异地备份失败', 'Offsite backup upload failed'),
        });
    }
});

router.post('/backup/run-scheduled', adminOnly, async (req, res) => {
    try {
        const result = await backupScheduler.runNow({ reason: 'manual_trigger' });
        appendSecurityAudit('system_backup_scheduled_triggered', req, {
            filename: result.filename,
            bytes: result.bytes,
            prunedCount: result.pruned.length,
            offsiteStatus: result.offsiteStatus,
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, '本地定时备份与保留清理已完成', 'Scheduled local backup and retention pruning completed'),
            obj: {
                ...result,
                scheduler: backupScheduler.getStatus(),
            },
        });
    } catch (error: any) {
        return res.status(500).json({
            success: false,
            msg: error?.message || pickRequestText(req, '执行定时备份失败', 'Failed to run scheduled backup'),
        });
    }
});

router.get('/backup/export', adminOnly, (req, res) => {
    try {
        const keys = normalizeStoreKeys(req.query?.keys);
        const { filename, buffer, meta } = createBackupArchive({ keys });
        appendSecurityAudit('system_backup_exported', req, {
            filename,
            bytes: meta.bytes,
            storeCount: meta.storeKeys.length,
            encrypted: true,
        });
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.send(buffer);
    } catch (error: any) {
        return res.status(500).json({
            success: false,
            msg: error?.message || '导出系统备份失败',
        });
    }
});

router.post('/backup/local', adminOnly, (req, res) => {
    try {
        const keys = normalizeStoreKeys(req.body?.keys);
        const output = saveBackupArchiveLocally({ keys });
        appendSecurityAudit('system_backup_saved_local', req, {
            filename: output.filename,
            bytes: output.meta.bytes,
            storeCount: output.meta.storeKeys.length,
            encrypted: true,
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, '加密备份已保存到服务器本机', 'Encrypted backup saved on this server'),
            obj: {
                ...output.meta,
                filePath: output.meta.filePath,
            },
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || '保存本机备份失败',
        });
    }
});

router.post('/backup/telegram', adminOnly, async (req, res) => {
    try {
        const keys = normalizeStoreKeys(req.body?.keys);
        const output = await telegramAlertService.sendBackupArchive(
            req.user?.username || req.user?.role || 'admin',
            {
                reason: 'manual',
                keys,
            }
        );
        appendSecurityAudit('system_backup_sent_telegram', req, {
            filename: output.archive?.filename || output.filename || '',
            bytes: output.archive?.bytes || output.bytes || 0,
            storeCount: output.archive?.storeKeys?.length || output.storeKeys?.length || 0,
            chatIdPreview: telegramAlertService.getStatus().chatIdPreview,
        }, {
            outcome: 'success',
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, '加密备份已发送到 Telegram', 'Encrypted backup sent to Telegram'),
            obj: output,
        });
    } catch (error) {
        appendSecurityAudit('system_backup_sent_telegram', req, {
            chatIdPreview: telegramAlertService.getStatus().chatIdPreview,
            error: error.message || 'telegram-backup-failed',
        }, {
            outcome: 'failed',
        });
        return res.status(400).json({
            success: false,
            msg: error.message || '发送 Telegram 备份失败',
            obj: telegramAlertService.getStatus(),
        });
    }
});

router.get('/backup/local/:filename/download', adminOnly, (req, res) => {
    try {
        const output = readLocalBackupArchive(req.params.filename);
        appendSecurityAudit('system_backup_downloaded_local', req, {
            filename: output.filename,
        });
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${output.filename}"`);
        return res.send(output.buffer);
    } catch (error) {
        return res.status(404).json({
            success: false,
            msg: error.message || '本机备份不存在',
        });
    }
});

router.post('/backup/local/:filename/restore', adminOnly, async (req, res) => {
    let keys = [];
    try {
        const rawKeys = req.body?.keys;
        if (typeof rawKeys === 'string' && rawKeys.trim().startsWith('[')) {
            keys = normalizeStoreKeys(JSON.parse(rawKeys));
        } else {
            keys = normalizeStoreKeys(rawKeys);
        }
    } catch {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '恢复范围参数无效', 'Invalid restore scope'),
        });
    }

    const allowLegacyUnencrypted = normalizeBoolean(
        req.body?.allowLegacyUnencrypted ?? req.query?.allowLegacyUnencrypted,
        false
    );

    try {
        const output = await restoreLocalBackupArchive(req.params.filename, { keys, allowLegacyUnencrypted });
        invalidatePublicSubCache();
        invalidateServerPanelSnapshotCache();
        telegramAlertService.reloadSettings({ deferMissedRun: true });
        if (userLifecycleService.running) {
            userLifecycleService.restart();
        }
        if (inboundPortProbeService.running) {
            inboundPortProbeService.restart();
        }
        appendSecurityAudit('system_backup_restored_local', req, {
            filename: String(req.params.filename || '').trim(),
            sourceCreatedAt: output.meta?.sourceCreatedAt || '',
            storeCount: output.meta?.storeKeys?.length || 0,
            restored: output.result?.restored || 0,
            failed: output.result?.failed || 0,
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, '本机加密备份已恢复', 'Local encrypted backup restored'),
            obj: output,
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || '恢复本机备份失败',
        });
    }
});

router.delete('/backup/local/:filename', adminOnly, (req, res) => {
    try {
        const output = deleteLocalBackupArchive(req.params.filename);
        appendSecurityAudit('system_backup_deleted_local', req, {
            filename: output.filename,
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, '本机备份已删除', 'Local backup deleted'),
            obj: output,
        });
    } catch (error) {
        return res.status(404).json({
            success: false,
            msg: error.message || '删除本机备份失败',
        });
    }
});

router.post('/backup/inspect', adminOnly, handleBackupUpload, (req, res) => {
    if (!req.file?.buffer) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '请上传备份文件', 'Please upload a backup file'),
        });
    }

    const allowLegacyUnencrypted = normalizeBoolean(
        req.body?.allowLegacyUnencrypted ?? req.query?.allowLegacyUnencrypted,
        false
    );

    try {
        const inspection = inspectBackupArchive(req.file.buffer, { allowLegacyUnencrypted });
        return res.json({
            success: true,
            obj: {
                ...inspection,
                filename: String(req.file.originalname || '').trim(),
            },
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || '备份文件校验失败',
        });
    }
});

router.post('/backup/restore', adminOnly, handleBackupUpload, async (req, res) => {
    if (!req.file?.buffer) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '请上传备份文件', 'Please upload a backup file'),
        });
    }

    let keys = [];
    try {
        const rawKeys = req.body?.keys;
        if (typeof rawKeys === 'string' && rawKeys.trim().startsWith('[')) {
            const parsed = JSON.parse(rawKeys);
            keys = normalizeStoreKeys(parsed);
        } else {
            keys = normalizeStoreKeys(rawKeys);
        }
    } catch {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '恢复范围参数无效', 'Invalid restore scope'),
        });
    }

    const allowLegacyUnencrypted = normalizeBoolean(
        req.body?.allowLegacyUnencrypted ?? req.query?.allowLegacyUnencrypted,
        false
    );

    try {
        const output = await restoreBackupArchive(req.file.buffer, {
            filename: req.file.originalname,
            keys,
            allowLegacyUnencrypted,
        });
        invalidatePublicSubCache();
        invalidateServerPanelSnapshotCache();
        telegramAlertService.reloadSettings({ deferMissedRun: true });
        if (userLifecycleService.running) {
            userLifecycleService.restart();
        }
        if (inboundPortProbeService.running) {
            inboundPortProbeService.restart();
        }
        appendSecurityAudit('system_backup_restored', req, {
            filename: String(req.file.originalname || '').trim(),
            sourceCreatedAt: output.meta?.sourceCreatedAt || '',
            storeCount: output.meta?.storeKeys?.length || 0,
            restored: output.result?.restored || 0,
            failed: output.result?.failed || 0,
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, '备份已恢复', 'Backup restored'),
            obj: output,
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || '恢复备份失败',
        });
    }
});

router.get('/monitor/status', adminOnly, (req, res) => {
    return res.json({
        success: true,
        obj: {
            healthMonitor: serverHealthMonitor.getStatus(),
            dbAlerts: alertEngine.getStats(),
            telegram: telegramAlertService.getStatus(),
            notifications: {
                unreadCount: notificationService.unreadCount(),
            },
        },
    });
});

router.get('/panel/snapshot', auditorOrAbove, async (req, res) => {
    try {
        const requestedServerIds = normalizeStoreKeys(req.query.serverIds);
        const includeOnlines = normalizeBoolean(req.query.includeOnlines, true);
        const force = normalizeBoolean(req.query.refresh, false);
        const knownServers = serverStore.getAll();
        const servers = requestedServerIds.length > 0
            ? knownServers.filter((server) => requestedServerIds.includes(String(server?.id || '').trim()))
            : knownServers;

        const items = await getServerPanelSnapshots({
            servers,
            includeOnlines,
            force,
        });

        return res.json({
            success: true,
            obj: {
                items,
                generatedAt: new Date().toISOString(),
            },
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            msg: error.message || '加载节点面板快照失败',
        });
    }
});

router.post('/monitor/run', adminOnly, async (req, res) => {
    try {
        const result = await serverHealthMonitor.runOnce({ force: true });
        appendSecurityAudit('server_health_monitor_run', req, {
            total: result.summary.total,
            healthy: result.summary.healthy,
            degraded: result.summary.degraded,
            unreachable: result.summary.unreachable,
            maintenance: result.summary.maintenance,
            reasonCounts: result.summary.reasonCounts || {},
        });
        return res.json({
            success: true,
            obj: result,
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            msg: error.message || '节点健康巡检失败',
        });
    }
});

router.post('/telegram/test', adminOnly, async (req, res) => {
    try {
        const sent = await telegramAlertService.sendTestMessage(req.user?.username || 'admin');
        if (!sent) {
            throw new Error('Telegram 未启用或配置不完整');
        }
        appendSecurityAudit('telegram_test_message_sent', req, {
            chatIdPreview: telegramAlertService.getStatus().chatIdPreview,
        }, {
            outcome: 'success',
        });
        return res.json({
            success: true,
            msg: pickRequestText(req, 'Telegram 测试通知已发送', 'Telegram test notification sent'),
            obj: telegramAlertService.getStatus(),
        });
    } catch (error) {
        appendSecurityAudit('telegram_test_message_sent', req, {
            chatIdPreview: telegramAlertService.getStatus().chatIdPreview,
            error: error.message || 'telegram-test-failed',
        }, {
            outcome: 'failed',
        });
        return res.status(400).json({
            success: false,
            msg: error.message || 'Telegram 测试通知发送失败',
            obj: telegramAlertService.getStatus(),
        });
    }
});

router.put('/settings', adminOnly, (req, res) => {
    try {
        const payload = req.body && typeof req.body === 'object' ? req.body : {};
        const updated = systemSettingsStore.update(payload);
        invalidatePublicSubCache();
        telegramAlertService.reloadSettings({
            deferMissedRun: true,
        });
        backupScheduler.reloadSettings();
        if (Object.prototype.hasOwnProperty.call(payload, 'automation')) {
            if (userLifecycleService.running) {
                userLifecycleService.restart();
            }
            if (inboundPortProbeService.running) {
                inboundPortProbeService.restart();
            }
        }
        appendSecurityAudit('system_settings_updated', req, {
            updatedSections: Object.keys(payload || {}),
        });
        return res.json({
            success: true,
            msg: 'System settings updated',
            obj: updated,
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || 'Invalid settings payload',
        });
    }
});

router.get('/inbounds/order', auditorOrAbove, (req, res) => {
    return res.json({
        success: true,
        obj: systemSettingsStore.getInboundOrder(),
    });
});

router.get('/servers/order', auditorOrAbove, (req, res) => {
    return res.json({
        success: true,
        obj: systemSettingsStore.getServerOrder(),
    });
});

router.put('/servers/order', operatorOrAbove, (req, res) => {
    const serverIds = Array.isArray(req.body?.serverIds) ? req.body.serverIds : null;
    if (!serverIds) {
        return res.status(400).json({
            success: false,
            msg: 'serverIds must be an array',
        });
    }

    try {
        const knownServerIds = new Set(serverStore.getAll().map((item) => String(item?.id || '').trim()).filter(Boolean));
        const filteredIds = serverIds.filter((id) => knownServerIds.has(String(id || '').trim()));
        const order = systemSettingsStore.setServerOrder(filteredIds);
        invalidatePublicSubCache();
        appendSecurityAudit('server_order_updated', req, {
            serverCount: order.length,
        });
        return res.json({
            success: true,
            msg: 'Server order updated',
            obj: {
                serverIds: order,
            },
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || 'Failed to update server order',
        });
    }
});

router.put('/inbounds/order', operatorOrAbove, (req, res) => {
    const serverId = String(req.body?.serverId || '').trim();
    const inboundIds = Array.isArray(req.body?.inboundIds) ? req.body.inboundIds : null;

    if (!serverId) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '请选择需要调整的节点', 'Select the nodes to reorder'),
        });
    }
    if (!serverStore.getById(serverId)) {
        return res.status(404).json({
            success: false,
            msg: pickRequestText(req, '节点不存在，请刷新节点列表后重试', 'Node not found. Refresh the node list and try again.'),
        });
    }
    if (!inboundIds) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '请选择需要排序的入站列表', 'Select the inbound list to reorder'),
        });
    }

    try {
        const order = systemSettingsStore.setInboundOrder(serverId, inboundIds);
        invalidatePublicSubCache();
        appendSecurityAudit('inbound_order_updated', req, {
            serverId,
            inboundCount: order.length,
        });
        return res.json({
            success: true,
            msg: 'Inbound order updated',
            obj: {
                serverId,
                inboundIds: order,
            },
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || 'Failed to update inbound order',
        });
    }
});

router.get('/inbounds/remarks', auditorOrAbove, (req, res) => {
    const serverId = String(req.query?.serverId || '').trim();
    return res.json({
        success: true,
        obj: systemSettingsStore.getInboundRemarks(serverId),
    });
});

router.put('/inbounds/remarks', operatorOrAbove, (req, res) => {
    const serverId = String(req.body?.serverId || '').trim();
    const inboundId = String(req.body?.inboundId ?? '').trim();
    const rawRemark = req.body?.remark;

    if (!serverId) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '请选择所属节点', 'Select a target node'),
        });
    }
    if (!serverStore.getById(serverId)) {
        return res.status(404).json({
            success: false,
            msg: pickRequestText(req, '节点不存在，请刷新节点列表后重试', 'Node not found. Refresh the node list and try again.'),
        });
    }
    if (!inboundId) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '请指定需要修改备注的入站', 'Specify the inbound to update'),
        });
    }
    if (rawRemark !== undefined && rawRemark !== null && typeof rawRemark !== 'string') {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '入站备注格式无效', 'Invalid inbound remark format'),
        });
    }

    try {
        const saved = systemSettingsStore.setInboundRemark(serverId, inboundId, rawRemark ?? '');
        invalidateServerPanelSnapshotCache(serverId);
        invalidatePublicSubCache();
        appendSecurityAudit('inbound_remark_updated', req, {
            serverId,
            inboundId: saved.inboundId,
            remark: saved.remark,
            cleared: !saved.hasCustomRemark,
        });
        return res.json({
            success: true,
            msg: saved.hasCustomRemark
                ? pickRequestText(req, '入站本地备注已保存', 'Inbound local remark saved')
                : pickRequestText(req, '已恢复面板默认备注', 'Restored panel default remark'),
            obj: saved,
        });
    } catch (error: any) {
        return res.status(400).json({
            success: false,
            msg: error?.message || 'Failed to update inbound remark',
        });
    }
});

router.get('/inbounds/visibility', auditorOrAbove, (req, res) => {
    const serverId = String(req.query?.serverId || '').trim();
    return res.json({
        success: true,
        obj: systemSettingsStore.getHiddenInbounds(serverId),
    });
});

router.put('/inbounds/visibility', operatorOrAbove, (req, res) => {
    const rawHidden = req.body?.hidden;
    if (typeof rawHidden !== 'boolean') {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, 'hidden 必须为布尔值', 'hidden must be a boolean'),
        });
    }

    const rawTargets = Array.isArray(req.body?.targets) ? req.body.targets : null;
    if (rawTargets) {
        if (rawTargets.length === 0) {
            return res.status(400).json({
                success: false,
                msg: pickRequestText(req, '请至少选择一个入站', 'Select at least one inbound'),
            });
        }
        const normalizedTargets: Array<{ serverId: string; inboundId: string }> = [];
        for (const item of rawTargets) {
            const serverId = String(item?.serverId || '').trim();
            const inboundId = String(item?.inboundId ?? item?.id ?? '').trim();
            if (!serverId || !inboundId) {
                return res.status(400).json({
                    success: false,
                    msg: pickRequestText(req, '目标入站参数不完整', 'Each target requires serverId and inboundId'),
                });
            }
            if (!serverStore.getById(serverId)) {
                return res.status(404).json({
                    success: false,
                    msg: pickRequestText(req, '节点不存在，请刷新节点列表后重试', 'Node not found. Refresh the node list and try again.'),
                });
            }
            normalizedTargets.push({ serverId, inboundId });
        }

        try {
            const saved = systemSettingsStore.setInboundsHidden(normalizedTargets, rawHidden);
            const affectedServerIds = Array.from(new Set(saved.updated.map((item) => item.serverId)));
            affectedServerIds.forEach((sid) => invalidateServerPanelSnapshotCache(sid));
            invalidatePublicSubCache();
            appendSecurityAudit('inbound_visibility_updated', req, {
                hidden: saved.hidden,
                targetCount: saved.updated.length,
                targets: saved.updated.map((item) => `${item.serverId}:${item.inboundId}`),
            });
            return res.json({
                success: true,
                msg: saved.hidden
                    ? pickRequestText(req, `已将 ${saved.updated.length} 个入站设为对用户隐藏`, `Hidden ${saved.updated.length} inbound(s) from users`)
                    : pickRequestText(req, `已将 ${saved.updated.length} 个入站恢复对用户显示`, `Restored ${saved.updated.length} inbound(s) to users`),
                obj: saved,
            });
        } catch (error: any) {
            return res.status(400).json({
                success: false,
                msg: error?.message || 'Failed to update inbound visibility',
            });
        }
    }

    const serverId = String(req.body?.serverId || '').trim();
    const inboundId = String(req.body?.inboundId ?? '').trim();

    if (!serverId) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '请选择所属节点', 'Select a target node'),
        });
    }
    if (!serverStore.getById(serverId)) {
        return res.status(404).json({
            success: false,
            msg: pickRequestText(req, '节点不存在，请刷新节点列表后重试', 'Node not found. Refresh the node list and try again.'),
        });
    }
    if (!inboundId) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '请指定需要设置可见性的入站', 'Specify the inbound to update'),
        });
    }

    try {
        const saved = systemSettingsStore.setInboundHidden(serverId, inboundId, rawHidden);
        invalidateServerPanelSnapshotCache(serverId);
        invalidatePublicSubCache();
        appendSecurityAudit('inbound_visibility_updated', req, {
            serverId: saved.serverId,
            inboundId: saved.inboundId,
            hidden: saved.hidden,
        });
        return res.json({
            success: true,
            msg: saved.hidden
                ? pickRequestText(req, '已对用户隐藏该入站', 'Inbound hidden from users')
                : pickRequestText(req, '已恢复对用户显示该入站', 'Inbound visible to users again'),
            obj: saved,
        });
    } catch (error: any) {
        return res.status(400).json({
            success: false,
            msg: error?.message || 'Failed to update inbound visibility',
        });
    }
});

router.get('/users/order', auditorOrAbove, (req, res) => {
    return res.json({
        success: true,
        obj: systemSettingsStore.getUserOrder(),
    });
});

router.put('/users/order', operatorOrAbove, (req, res) => {
    const userIds = Array.isArray(req.body?.userIds) ? req.body.userIds : null;

    if (!userIds) {
        return res.status(400).json({
            success: false,
            msg: 'userIds must be an array',
        });
    }

    const knownUsers = new Set(userStore.getAll().map((user) => String(user?.id || '').trim()).filter(Boolean));
    const normalizedIds: string[] = Array.from(new Set(
        userIds
            .map((item) => String(item || '').trim())
            .filter(Boolean)
    ));
    const invalidIds = normalizedIds.filter((id) => !knownUsers.has(id));

    if (invalidIds.length > 0) {
        return res.status(400).json({
            success: false,
            msg: `Unknown user ids: ${invalidIds.join(', ')}`,
        });
    }

    try {
        const order = systemSettingsStore.setUserOrder(normalizedIds);
        appendSecurityAudit('user_order_updated', req, {
            userCount: order.length,
        });
        return res.json({
            success: true,
            msg: 'User order updated',
            obj: {
                userIds: order,
            },
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            msg: error.message || 'Failed to update user order',
        });
    }
});

router.post('/batch-risk-token', operatorOrAbove, (req, res) => {
    const type = String(req.body?.type || '').trim().toLowerCase();
    const action = String(req.body?.action || '').trim().toLowerCase();
    const isRetry = normalizeBoolean(req.body?.isRetry, false);
    const targetCount = Number(req.body?.targetCount || 0);

    if (!type || !action) {
        return res.status(400).json({
            success: false,
            msg: 'type and action are required',
        });
    }

    const risk = assessBatchRisk({
        type,
        action,
        targetCount,
        isRetry,
        securitySettings: systemSettingsStore.getSecurity(),
    });

    if (!risk.requiresToken) {
        return res.json({
            success: true,
            msg: 'Risk token not required for this operation',
            obj: {
                required: false,
                risk,
                operationKey: buildBatchRiskOperationKey({ type, action, isRetry }),
                token: '',
                expiresAt: null,
                ttlSeconds: 0,
            },
        });
    }

    const operationKey = buildBatchRiskOperationKey({ type, action, isRetry });
    const issued = batchRiskTokenStore.issue({
        actor: {
            userId: req.user?.userId,
            username: req.user?.username,
            role: req.user?.role,
        },
        operationKey,
        ttlSeconds: systemSettingsStore.getSecurity().riskTokenTtlSeconds,
    });
    appendSecurityAudit('batch_risk_token_issued', req, {
        type,
        action,
        isRetry,
        targetCount: Number.isFinite(targetCount) ? Math.max(0, Math.floor(targetCount)) : 0,
        operationKey,
        riskLevel: risk.level,
        tokenTtlSeconds: issued.ttlSeconds,
    });

    return res.json({
        success: true,
        msg: 'Risk token issued',
        obj: {
            required: true,
            risk,
            operationKey,
            ...issued,
        },
    });
});

router.post('/credentials/rotate', adminOnly, (req, res) => {
    const rawDryRun = req.body?.dryRun;
    const dryRun = rawDryRun === true
        || String(rawDryRun || '').trim().toLowerCase() === 'true'
        || String(rawDryRun || '').trim() === '1';
    const serverRotation = serverStore.rotateCredentials({ dryRun });
    const systemSettingsRotation = systemSettingsStore.rotateCredentials({ dryRun });
    const certificateRotation = certificateStore.rotateCredentials({ dryRun });
    const subscriptionTokenRotation = subscriptionTokenStore.rotateCredentials({ dryRun });
    const userRotation = userStore.rotateCredentials({ dryRun });
    const output = {
        dryRun,
        totalServers: serverRotation.totalServers,
        scannedFields: (serverRotation.scannedFields || 0)
            + (systemSettingsRotation.scannedFields || 0)
            + (certificateRotation.scannedFields || 0)
            + (subscriptionTokenRotation.scannedFields || 0)
            + (userRotation.scannedFields || 0),
        rotatedFields: (serverRotation.rotatedFields || 0)
            + (systemSettingsRotation.rotatedFields || 0)
            + (certificateRotation.rotatedFields || 0)
            + (subscriptionTokenRotation.rotatedFields || 0)
            + (userRotation.rotatedFields || 0),
        migratedPlaintext: (serverRotation.migratedPlaintext || 0)
            + (systemSettingsRotation.migratedPlaintext || 0)
            + (certificateRotation.migratedPlaintext || 0)
            + (subscriptionTokenRotation.migratedPlaintext || 0)
            + (userRotation.migratedPlaintext || 0),
        failedFields: (serverRotation.failedFields || 0)
            + (systemSettingsRotation.failedFields || 0)
            + (certificateRotation.failedFields || 0)
            + (subscriptionTokenRotation.failedFields || 0)
            + (userRotation.failedFields || 0),
        stores: {
            servers: serverRotation,
            systemSettings: systemSettingsRotation,
            certificates: certificateRotation,
            subscriptionTokens: subscriptionTokenRotation,
            users: userRotation,
        },
    };
    appendSecurityAudit('credentials_rotation', req, {
        dryRun,
        ...output,
    });
    return res.json({
        success: true,
        msg: dryRun ? 'Credentials rotation dry-run completed' : 'Credentials rotated',
        obj: output,
    });
});

router.get('/db/status', adminOnly, async (req, res) => {
    const supportedModes = getSupportedModes();
    const status = getSnapshotStatus();
    let snapshots = [];

    if (isDbEnabled() && isDbReady()) {
        try {
            snapshots = await listSnapshotsMeta();
        } catch {
            snapshots = [];
        }
    }

    return res.json({
        success: true,
        obj: {
            ...status,
            supportedModes,
            currentModes: getStoreModes(),
            snapshots,
            storeKeys: listStoreKeys(),
            redactionEligibleKeys: listSnapshotPrivacyRedactionStoreKeys(),
            defaults: {
                dryRun: config.db?.backfillDryRunDefault !== false,
                redact: config.db?.backfillRedact !== false,
            },
        },
    });
});

router.post('/db/backfill', adminOnly, async (req, res) => {
    if (!isDbEnabled() || !isDbReady()) {
        return res.status(400).json({
            success: false,
            msg: 'Database is not enabled or not ready',
        });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dryRun = normalizeBoolean(body.dryRun, config.db?.backfillDryRunDefault !== false);
    const redact = normalizeBoolean(body.redact, config.db?.backfillRedact !== false);
    const keys = normalizeStoreKeys(body.keys);
    const async_ = normalizeBoolean(body.async, true); // 默认异步模式

    const actor = req.user?.username || 'admin';
    const targetKeys = keys.length > 0 ? keys : listStoreKeys();

    if (async_) {
        // 异步模式：立即返回 taskId，后台执行
        const { taskId, signal } = taskQueue.create({
            type: 'db_backfill',
            actor,
            meta: { dryRun, redact, keys: targetKeys },
        });

        // 后台异步执行
        setImmediate(async () => {
            taskQueue.start(taskId);
            try {
                // 逐 store 处理，逐步上报进度
                const { writeStoreSnapshotNow } = await import('../store/dbMirror.js');
                const { collectStoreSnapshots } = await import('../store/storeRegistry.js');
                const storeKeys = targetKeys;
                const total = storeKeys.length;
                const details = [];

                for (let i = 0; i < storeKeys.length; i++) {
                    if (signal.aborted) {
                        break;
                    }
                    const key = storeKeys[i];
                    taskQueue.updateProgress(taskId, {
                        step: i,
                        total,
                        label: `处理 ${key} (${i + 1}/${total})`,
                    });

                    try {
                        const snapshots = collectStoreSnapshots([key]);
                        const payload = snapshots[key];
                        if (!payload) {
                            details.push({ key, success: false, skipped: true, msg: 'snapshot-missing' });
                        } else if (dryRun) {
                            const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
                            details.push({ key, success: true, dryRun: true, bytes });
                        } else {
                            const effectiveRedact = shouldApplySnapshotPrivacyRedaction(key, { redact });
                            await writeStoreSnapshotNow(key, payload, { redact: effectiveRedact });
                            const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
                            details.push({ key, success: true, dryRun: false, bytes, effectiveRedact });
                        }
                    } catch (err) {
                        details.push({ key, success: false, msg: String(err?.message || err) });
                    }
                }

                const result = {
                    dryRun,
                    redact,
                    total: details.length,
                    success: details.filter(d => d.success).length,
                    failed: details.filter(d => !d.success).length,
                    details,
                    cancelled: signal.aborted,
                };
                taskQueue.complete(taskId, result);

                appendSecurityAudit('db_backfill', { user: { username: actor } }, {
                    dryRun, redact, keys: targetKeys,
                    success: result.success, failed: result.failed,
                    taskId, async: true,
                });
            } catch (err) {
                taskQueue.fail(taskId, err);
            }
        });

        return res.json({
            success: true,
            msg: pickRequestText(req, '回填任务已启动', 'Backfill task started'),
            obj: { taskId, async: true, status: TASK_STATUS.PENDING },
        });
    }

    // 同步模式（向后兼容）
    const output = await backfillStoresToDatabase({ dryRun, redact, keys });
    appendSecurityAudit('db_backfill', req, {
        dryRun, redact,
        keys: targetKeys,
        success: output.success,
        failed: output.failed,
    });
    return res.json({ success: output.failed === 0, obj: output });
});

// 获取任务状态
router.get('/tasks', auditorOrAbove, (req, res) => {
    const { status, type, limit } = req.query;
    const tasks = taskQueue.list({
        status: status ? String(status) : undefined,
        type: type ? String(type) : undefined,
        limit: Number(limit) || 50,
    });
    return res.json({ success: true, obj: { tasks } });
});

router.get('/tasks/:taskId', auditorOrAbove, (req, res) => {
    const task = taskQueue.get(req.params.taskId);
    if (!task) {
        return res.status(404).json({ success: false, msg: 'Task not found' });
    }
    return res.json({ success: true, obj: task });
});

router.delete('/tasks/:taskId', operatorOrAbove, (req, res) => {
    const task = taskQueue.get(req.params.taskId);
    if (!task) {
        return res.status(404).json({ success: false, msg: 'Task not found' });
    }
    const isAdminOnlyTask = task.type === 'db_backfill' || task.type === 'registered_user_notice';
    if (req.user?.role !== 'admin' && (isAdminOnlyTask || (task.actor && task.actor !== req.user?.username))) {
        return res.status(403).json({ success: false, msg: 'Admin privileges required to cancel this task' });
    }
    if (task.status === TASK_STATUS.RUNNING || task.status === TASK_STATUS.PENDING) {
        const cancelled = taskQueue.cancel(req.params.taskId);
        if (cancelled) {
            return res.json({ success: true, msg: 'Task cancellation requested' });
        }
        return res.status(500).json({ success: false, msg: 'Failed to cancel task' });
    }
    return res.status(400).json({ success: false, msg: `Cannot cancel task in status: ${task.status}` });
});

// 通知接口
router.get('/notifications', authMiddleware, (req, res) => {
    const locale = resolveRequestLocale(req);
    const limit = Number(req.query.limit) || 50;
    const offset = Number(req.query.offset) || 0;
    const result = notificationService.getAll({ limit, offset });
    const items = result.items.map((item) => {
        const localized = item?.meta?.localized?.[locale];
        if (!localized) return item;
        return {
            ...item,
            title: localized.title || item.title,
            body: localized.body || item.body,
        };
    });
    return res.json({
        success: true,
        obj: {
            ...result,
            items,
            unreadCount: notificationService.unreadCount(),
        },
    });
});

router.post('/notifications/read', operatorOrAbove, (req, res) => {
    const { id, all } = req.body || {};
    if (all) {
        const count = notificationService.markAllRead();
        return res.json({ success: true, msg: `${count} notifications marked as read` });
    }
    if (id) {
        const ok = notificationService.markRead(id);
        if (!ok) {
            return res.status(404).json({ success: false, msg: 'Notification not found' });
        }
        return res.json({ success: true, msg: 'Marked as read' });
    }
    return res.status(400).json({ success: false, msg: 'Provide id or all=true' });
});

/**
 * GET /api/system/alerts/status — 获取多目标告警与邮件告警投递状态
 */
router.get('/alerts/status', authMiddleware, adminOnly, (_req, res) => {
    return res.json({
        success: true,
        obj: notificationService.getAlertDeliveryStatus(),
    });
});

/**
 * POST /api/system/alerts/test — 测试多目标告警通道或 SMTP 告警邮件
 */
router.post('/alerts/test', authMiddleware, adminOnly, async (req, res) => {
    try {
        const body = req.body || {};
        if (body.mode === 'email') {
            if (!getEmailStatus().configured) {
                return res.status(400).json({
                    success: false,
                    msg: pickRequestText(req, 'SMTP 未配置，无法发送测试告警邮件', 'SMTP is not configured'),
                });
            }
            const alertsCfg = systemSettingsStore.getAlerts();
            const recipients = Array.isArray(body.recipients) && body.recipients.length > 0
                ? body.recipients.map((r: any) => String(r || '').trim()).filter(Boolean)
                : alertsCfg.emailRecipients;
            if (!recipients || recipients.length === 0) {
                return res.status(400).json({
                    success: false,
                    msg: pickRequestText(req, '请先配置告警收件人邮箱', 'Configure at least one alert email recipient first'),
                });
            }
            const locale = resolveRequestLocale(req);
            await Promise.all(recipients.map((toEmail: string) =>
                sendOperationalNoticeEmail(toEmail, {
                    subject: locale === 'en-US' ? '[NMS TEST] Alert Email Channel Verification' : '[NMS 测试] 邮件告警通道验证',
                    message: locale === 'en-US'
                        ? 'This is a test alert email from NMS confirming your SMTP alert routing works.'
                        : '这是一条来自 NMS 的邮件告警测试消息，证明 SMTP 告警通道配置正常。',
                    locale,
                })
            ));
            return res.json({
                success: true,
                msg: pickRequestText(req, `测试告警邮件已发送至 ${recipients.length} 个收件人`, `Test alert email sent to ${recipients.length} recipient(s)`),
            });
        }

        const alertsCfg = systemSettingsStore.getAlerts();
        let targetConfig = body.destination && typeof body.destination === 'object' ? { ...body.destination } : null;
        if (!targetConfig && body.destinationId) {
            targetConfig = (alertsCfg.destinations || []).find((d: any) => d.id === body.destinationId) || null;
        }
        if (!targetConfig) {
            return res.status(400).json({
                success: false,
                msg: pickRequestText(req, '请指定要测试的告警目标', 'Specify an alert destination to test'),
            });
        }
        if (targetConfig.id) {
            const storedDest = (alertsCfg.destinations || []).find((d: any) => d.id === targetConfig.id);
            if (storedDest) {
                if (targetConfig.barkKey === '********') targetConfig.barkKey = storedDest.barkKey;
                if (targetConfig.secret === '********') targetConfig.secret = storedDest.secret;
            }
        }
        const result = await sendWebhookAlert(targetConfig, {
            title: 'NMS 告警测试',
            message: '这是一条来自 NMS 多目标告警路由的测试消息。',
            level: 'info',
            event: 'test_alert',
            timestamp: new Date().toISOString(),
        });
        return res.json(result);
    } catch (err: any) {
        return res.status(400).json({
            success: false,
            msg: err?.message || pickRequestText(req, '告警测试失败', 'Alert test failed'),
        });
    }
});

/**
 * POST /api/system/notifications/test-webhook — 测试多渠道 Webhook 告警推送
 */
router.post('/notifications/test-webhook', authMiddleware, adminOnly, async (req, res) => {
    try {
        const { channel, url, barkKey, secret } = req.body || {};
        if (!channel) {
            return res.status(400).json({ success: false, msg: pickRequestText(req, '请选择推送渠道', 'Select a delivery channel') });
        }
        const storedWebhook = systemSettingsStore.getWebhook();
        const effectiveBarkKey = barkKey === '********' ? storedWebhook.barkKey : barkKey;
        const effectiveSecret = secret === '********' ? storedWebhook.secret : secret;
        const result = await sendWebhookAlert(
            { channel, url, barkKey: effectiveBarkKey, secret: effectiveSecret },
            {
                title: 'NMS 告警测试',
                message: '这是一条来自 NMS 节点管家的测试通知，证明您的 Webhook 告警通道工作正常！',
                level: 'info',
                event: 'test_alert',
                timestamp: new Date().toISOString(),
            }
        );
        return res.json(result);
    } catch (err: any) {
        return res.status(400).json({ success: false, msg: err.message || 'Webhook 测试失败' });
    }
});

router.post('/db/switch', adminOnly, async (req, res) => {
    if (!isDbEnabled() || !isDbReady()) {
        return res.status(400).json({
            success: false,
            msg: 'Database is not enabled or not ready',
        });
    }

    const current = getStoreModes();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const readMode = normalizeMode(body.readMode, ['file', 'db'], current.readMode);
    const writeMode = normalizeMode(body.writeMode, ['file', 'dual', 'db'], current.writeMode);
    const hydrateOnReadDb = normalizeBoolean(body.hydrateOnReadDb, true);

    const nextModes = await saveRuntimeModesToDb({
        readMode,
        writeMode,
    });

    let hydration = null;
    if (nextModes.readMode === 'db' && hydrateOnReadDb) {
        hydration = await hydrateStoresFromDatabase();
    }

    appendSecurityAudit('db_mode_switched', req, {
        from: current,
        to: nextModes,
        hydrateOnReadDb,
    });

    return res.json({
        success: true,
        obj: {
            previous: current,
            current: nextModes,
            hydration,
        },
    });
});

// ── Automation: Lifecycle & Failover Control ─────────────────

router.get('/automation/status', operatorOrAbove, (_req, res) => {
    return res.json({
        success: true,
        obj: {
            lifecycle: userLifecycleService.getStatus(),
            failover: inboundPortProbeService.getStatus(),
        },
    });
});

router.post('/automation/lifecycle/preview', operatorOrAbove, async (_req, res, next) => {
    try {
        const preview = await userLifecycleService.preview();
        return res.json({
            success: true,
            obj: preview,
        });
    } catch (error) {
        return next(error);
    }
});

router.post('/automation/lifecycle/run', adminOnly, async (req, res, next) => {
    try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const dryRun = body.dryRun === true;
        const replayPendingOnly = body.replayPendingOnly === true;
        const actor = (req as any).user?.username || (req as any).user?.role || 'admin';
        const result = await userLifecycleService.run({
            dryRun,
            replayPendingOnly,
            trigger: 'manual',
            actor,
        });
        return res.json({
            success: true,
            msg: dryRun
                ? pickRequestText(req, '已完成干跑预览（未修改任何节点）', 'Dry-run preview completed (no node changes applied)')
                : pickRequestText(req, '生命周期自动化执行完成', 'Lifecycle automation run completed'),
            obj: result,
        });
    } catch (error) {
        return next(error);
    }
});

router.post('/automation/pending/:actionId/dismiss', adminOnly, (req, res) => {
    const actionId = String(req.params.actionId || '').trim();
    if (!actionId) {
        return res.status(400).json({
            success: false,
            msg: pickRequestText(req, '缺少待补偿任务 ID', 'Missing pending action ID'),
        });
    }
    const removed = lifecycleStateStore.removePendingAction(actionId);
    if (!removed) {
        return res.status(404).json({
            success: false,
            msg: pickRequestText(req, '待补偿任务不存在或已处理', 'Pending action not found or already resolved'),
        });
    }
    appendSecurityAudit('lifecycle_pending_dismissed', req, { actionId });
    return res.json({
        success: true,
        msg: pickRequestText(req, '已忽略该待补偿任务', 'Pending action dismissed'),
    });
});

export default router;
