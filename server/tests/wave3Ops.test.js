import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import systemSettingsStore from '../store/systemSettingsStore.js';
import certificateStore from '../store/certificateStore.js';
import {
    signS3Request,
    uploadBackupOffsite,
    testOffsiteBackupConnection,
} from '../lib/offsiteBackupService.js';
import {
    buildDingtalkSignedUrl,
    sendWebhookAlert,
} from '../lib/alertWebhookService.js';
import notificationService, {
    isWithinQuietHours,
    SEVERITY,
} from '../lib/notifications.js';
import {
    buildExternalAccountBindingJws,
    buildPkcs10CsrDer,
    generateSelfSignedCert,
    signAliyunDnsQuery,
    buildTencentTc3Headers,
} from '../services/acmeService.js';
import { createApp } from '../index.js';

const PUBLIC_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

test('Wave 3: AWS SigV4 signing + S3 upload/list/prune + SSRF rejection', async () => {
    const fixedDate = new Date('2026-05-01T12:00:00Z');
    const signed = signS3Request({
        method: 'PUT',
        url: 'https://r2.example-s3.org/my-bucket/nms-backups/nms_backup_20260501_120000.nmsbak',
        region: 'auto',
        accessKeyId: 'AKIAEXAMPLE123',
        secretAccessKey: 'SECRETEXAMPLE456',
        payload: Buffer.from('encrypted-archive-bytes'),
        date: fixedDate,
    });
    assert.ok(signed.headers.Authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123/20260501/auto/s3/aws4_request'));
    assert.equal(signed.headers['x-amz-date'], '20260501T120000Z');
    assert.equal(signed.signature.length, 64);

    // Mock S3 upload + prune flow
    const requests = [];
    const fetchImpl = async (url, init) => {
        requests.push({ url, method: init.method, headers: init.headers, body: init.body });
        if (init.method === 'PUT') {
            return { ok: true, status: 200, text: async () => '' };
        }
        if (init.method === 'GET') {
            return {
                ok: true,
                status: 200,
                text: async () => `<?xml version="1.0" encoding="UTF-8"?>
                    <ListBucketResult>
                        <Contents><Key>nms-backups/nms_backup_20260501_120000.nmsbak</Key><LastModified>2026-05-01T12:00:00.000Z</LastModified></Contents>
                        <Contents><Key>nms-backups/nms_backup_20260430_120000.nmsbak</Key><LastModified>2026-04-30T12:00:00.000Z</LastModified></Contents>
                        <Contents><Key>nms-backups/nms_backup_20260429_120000.nmsbak</Key><LastModified>2026-04-29T12:00:00.000Z</LastModified></Contents>
                    </ListBucketResult>`,
            };
        }
        if (init.method === 'DELETE') {
            return { ok: true, status: 204, text: async () => '' };
        }
        return { ok: false, status: 405, text: async () => 'Method Not Allowed' };
    };

    const s3Cfg = {
        offsiteEnabled: true,
        offsiteProvider: 's3',
        offsiteRetentionCount: 2,
        s3Endpoint: 'https://r2.example-s3.org',
        s3Region: 'auto',
        s3Bucket: 'my-bucket',
        s3Prefix: 'nms-backups/',
        s3AccessKeyId: 'AKIAEXAMPLE123',
        s3SecretAccessKey: 'SECRETEXAMPLE456',
        s3ForcePathStyle: true,
    };

    const uploadRes = await uploadBackupOffsite(
        { filename: 'nms_backup_20260501_120000.nmsbak', buffer: Buffer.from([0xde, 0xad, 0xbe, 0xef]) },
        { configOverride: s3Cfg, deps: { fetchImpl, lookup: PUBLIC_LOOKUP, now: fixedDate } }
    );
    assert.equal(uploadRes.uploaded, true);
    assert.equal(uploadRes.provider, 's3');
    assert.deepEqual(uploadRes.pruned, ['nms-backups/nms_backup_20260429_120000.nmsbak']);
    assert.ok(Buffer.isBuffer(requests[0].body), 'S3 PUT must transmit raw Buffer bytes');

    const testConn = await testOffsiteBackupConnection(s3Cfg, { fetchImpl, lookup: PUBLIC_LOOKUP, now: fixedDate });
    assert.equal(testConn.ok, true);

    // SSRF guard must block private/loopback S3 endpoints
    await assert.rejects(
        () => testOffsiteBackupConnection({ ...s3Cfg, s3Endpoint: 'http://127.0.0.1:9000' }),
        /private|localhost|internal/i
    );
});

test('Wave 3: WebDAV upload, PROPFIND listing, retention pruning & connection test', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, method: init.method, auth: init.headers.Authorization });
        if (init.method === 'MKCOL') return { ok: false, status: 405, text: async () => '' };
        if (init.method === 'PUT') return { ok: true, status: 201, text: async () => '' };
        if (init.method === 'PROPFIND') {
            return {
                ok: true,
                status: 207,
                text: async () => `<d:multistatus xmlns:d="DAV:">
                    <d:response><d:href>/dav/nms-backups/nms_backup_20260503_030000.nmsbak</d:href></d:response>
                    <d:response><d:href>/dav/nms-backups/nms_backup_20260502_030000.nmsbak</d:href></d:response>
                    <d:response><d:href>/dav/nms-backups/nms_backup_20260501_030000.nmsbak</d:href></d:response>
                </d:multistatus>`,
            };
        }
        if (init.method === 'DELETE') return { ok: true, status: 204, text: async () => '' };
        return { ok: false, status: 500, text: async () => 'err' };
    };

    const davCfg = {
        offsiteEnabled: true,
        offsiteProvider: 'webdav',
        offsiteRetentionCount: 2,
        webdavUrl: 'https://dav.example-cloud.org/dav',
        webdavUsername: 'alice',
        webdavPassword: 'secret-dav-password',
        webdavPrefix: 'nms-backups/',
    };

    const res = await uploadBackupOffsite(
        { filename: 'nms_backup_20260503_030000.nmsbak', buffer: Buffer.from('binary-backup') },
        { configOverride: davCfg, deps: { fetchImpl, lookup: PUBLIC_LOOKUP } }
    );
    assert.equal(res.uploaded, true);
    assert.equal(res.provider, 'webdav');
    assert.deepEqual(res.pruned, ['nms_backup_20260501_030000.nmsbak']);
    assert.ok(calls.some((c) => c.method === 'PUT' && c.auth.startsWith('Basic ')));
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('nms_backup_20260501_030000.nmsbak')));
});

test('Wave 3: Slack & DingTalk HMAC webhook payloads + exponential backoff retry', async () => {
    // 1. DingTalk HMAC signing
    const ts = 1714560000000;
    const signedUrl = buildDingtalkSignedUrl('https://oapi.dingtalk.com/robot/send?access_token=abc', 'SECtest123', ts);
    const parsed = new URL(signedUrl);
    assert.equal(parsed.searchParams.get('timestamp'), String(ts));
    const expectedSign = crypto.createHmac('sha256', 'SECtest123').update(`${ts}\nSECtest123`, 'utf8').digest('base64');
    assert.equal(parsed.searchParams.get('sign'), expectedSign);

    // 2. Slack payload + retry after transient 503
    let attempts = 0;
    let capturedBody = null;
    const result = await sendWebhookAlert(
        { channel: 'slack', url: 'https://hooks.slack.com/services/T00/B00/XXX' },
        { title: 'Node Offline', message: 'Tokyo-1 unreachable', level: 'error', event: 'server_health_unreachable' },
        {
            lookup: PUBLIC_LOOKUP,
            maxRetries: 2,
            retryBaseDelayMs: 5,
            fetchImpl: async (_url, init) => {
                attempts += 1;
                capturedBody = JSON.parse(String(init.body || '{}'));
                if (attempts === 1) {
                    return { ok: false, status: 503, statusText: 'Service Unavailable', type: 'basic' };
                }
                return { ok: true, status: 200, statusText: 'OK', type: 'basic' };
            },
        }
    );
    assert.equal(result.success, true);
    assert.equal(attempts, 2);
    assert.ok(capturedBody.text.includes('*Node Offline*'));
    assert.ok(Array.isArray(capturedBody.blocks));

    // 3. 400 client error must NOT retry
    let badReqAttempts = 0;
    await assert.rejects(
        () => sendWebhookAlert(
            { channel: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=abc', secret: 'SECtest123' },
            { title: 'Test', message: 'Hello' },
            {
                lookup: PUBLIC_LOOKUP,
                maxRetries: 2,
                retryBaseDelayMs: 5,
                fetchImpl: async () => {
                    badReqAttempts += 1;
                    return { ok: false, status: 400, statusText: 'Bad Request', type: 'basic' };
                },
            }
        ),
        /HTTP 400/
    );
    assert.equal(badReqAttempts, 1);
});

test('Wave 3: Quiet Hours, multi-destination severity routing & SMTP email alerts', async () => {
    // Quiet hours helper (overnight wrap 23:00 -> 07:00 UTC)
    const cfg = {
        quietHoursEnabled: true,
        quietHoursStart: '23:00',
        quietHoursEnd: '07:00',
        quietHoursTimezone: 'UTC',
    };
    assert.equal(isWithinQuietHours(cfg, new Date('2026-05-01T23:30:00Z')), true);
    assert.equal(isWithinQuietHours(cfg, new Date('2026-05-02T06:59:00Z')), true);
    assert.equal(isWithinQuietHours(cfg, new Date('2026-05-02T12:00:00Z')), false);

    // Multi-destination + SMTP dispatch
    const sentWebhooks = [];
    const sentEmails = [];
    systemSettingsStore.update({
        alerts: {
            emailEnabled: true,
            emailRecipients: ['ops@example.com'],
            quietHoursEnabled: true,
            quietHoursStart: '23:00',
            quietHoursEnd: '07:00',
            quietHoursTimezone: 'UTC',
            destinations: [
                {
                    id: 'dest-crit',
                    name: 'OnCall Slack',
                    enabled: true,
                    channel: 'slack',
                    url: 'https://hooks.slack.com/services/A/B/C',
                    minSeverity: 'critical',
                    events: { nodeOffline: true, trafficAlert: false, certExpiring: true },
                },
                {
                    id: 'dest-warn',
                    name: 'Ops DingTalk',
                    enabled: true,
                    channel: 'dingtalk',
                    url: 'https://oapi.dingtalk.com/robot/send?access_token=xyz',
                    secret: 'SECdest123',
                    minSeverity: 'warning',
                    events: { nodeOffline: true, trafficAlert: true, certExpiring: true },
                },
            ],
        },
    });

    notificationService.clearDedupCache();
    notificationService.setDispatchHooksForTest({
        now: () => new Date('2026-05-01T14:00:00Z'), // Outside quiet hours
        getEmailStatus: () => ({ configured: true }),
        sendWebhookAlert: async (dest, payload) => {
            sentWebhooks.push({ id: dest.id, channel: dest.channel, title: payload.title });
            return { success: true };
        },
        sendOperationalNoticeEmail: async (to, payload) => {
            sentEmails.push({ to, subject: payload.subject });
        },
    });

    try {
        notificationService.notify({
            type: 'server_health_degraded',
            severity: SEVERITY.WARNING,
            title: 'Latency spike',
            body: 'Node Tokyo-1 latency > 400ms',
            dedupKey: `wave3-test-warn-${Date.now()}`,
        });
        await new Promise((r) => setTimeout(r, 25));
        // Only dest-warn (warning) should receive warning, NOT dest-crit (critical)
        assert.deepEqual(sentWebhooks.map((w) => w.id), ['dest-warn']);
        assert.equal(sentEmails.length, 1);
        assert.equal(sentEmails[0].to, 'ops@example.com');

        // Inside quiet hours: nothing external dispatched
        notificationService.setDispatchHooksForTest({
            now: () => new Date('2026-05-01T23:45:00Z'),
            getEmailStatus: () => ({ configured: true }),
            sendWebhookAlert: async (dest) => {
                sentWebhooks.push({ id: dest.id, channel: dest.channel, title: 'should-not-fire' });
                return { success: true };
            },
            sendOperationalNoticeEmail: async (to) => {
                sentEmails.push({ to, subject: 'should-not-fire' });
            },
        });
        notificationService.notify({
            type: 'server_health_unreachable',
            severity: SEVERITY.CRITICAL,
            title: 'Quiet hour event',
            body: 'Should be muted externally',
            dedupKey: `wave3-test-quiet-${Date.now()}`,
        });
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(sentWebhooks.length, 1);
        assert.equal(sentEmails.length, 1);
    } finally {
        notificationService.setDispatchHooksForTest({});
        systemSettingsStore.update({
            alerts: {
                emailEnabled: false,
                emailRecipients: [],
                quietHoursEnabled: false,
                destinations: [],
            },
        });
    }
});

test('Wave 3: Prometheus /metrics is disabled by default and enforces Bearer token when enabled', async () => {
    const app = createApp({ serveClientBuild: false });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        // Default disabled -> 404
        systemSettingsStore.update({ metrics: { enabled: false, clearBearerToken: true, allowLoopbackWithoutToken: false } });
        const disabledRes = await fetch(`${baseUrl}/metrics`);
        assert.equal(disabledRes.status, 404);

        // Enabled with Bearer token, loopback bypass OFF -> 401 without token, 401 wrong token, 200 right token
        systemSettingsStore.update({
            metrics: {
                enabled: true,
                bearerToken: 'prom-secret-token-xyz',
                allowLoopbackWithoutToken: false,
            },
        });
        const unauthRes = await fetch(`${baseUrl}/metrics`);
        assert.equal(unauthRes.status, 401);
        assert.ok(unauthRes.headers.get('www-authenticate')?.includes('Bearer'));

        const wrongRes = await fetch(`${baseUrl}/metrics`, {
            headers: { Authorization: 'Bearer wrong-token' },
        });
        assert.equal(wrongRes.status, 401);

        const okRes = await fetch(`${baseUrl}/metrics`, {
            headers: { Authorization: 'Bearer prom-secret-token-xyz' },
        });
        assert.equal(okRes.status, 200);
        const body = await okRes.text();
        assert.ok(body.includes('nms_up 1'));
        assert.ok(body.includes('nms_nodes_total '));
        assert.ok(body.includes('nms_users_total '));
        assert.ok(body.includes('nms_failover_circuit_breaker_open '));
        assert.ok(body.includes('nms_tasks_total{status="pending"}'));

        // Loopback without token when explicitly enabled
        systemSettingsStore.update({
            metrics: {
                enabled: true,
                allowLoopbackWithoutToken: true,
            },
        });
        const loopbackRes = await fetch(`${baseUrl}/metrics`);
        assert.equal(loopbackRes.status, 200);
    } finally {
        systemSettingsStore.update({ metrics: { enabled: false, clearBearerToken: true, allowLoopbackWithoutToken: false } });
        await new Promise((resolve) => server.close(resolve));
    }
});

test('Wave 3: ZeroSSL EAB JWS, ECDSA P-256 CSR/Cert, Aliyun & Tencent DNS-01 signing + unified credential rotation', async () => {
    // 1. ZeroSSL EAB JWS (RFC 8555 §7.3.4)
    const fakeJwk = { crv: 'P-256', kty: 'EC', x: 'abc', y: 'def' };
    const hmacKeyB64Url = Buffer.from('super-secret-eab-hmac-key-bytes').toString('base64url');
    const eab = buildExternalAccountBindingJws(
        fakeJwk,
        'https://acme.zerossl.com/v2/DV90/newAccount',
        'eab-kid-001',
        hmacKeyB64Url
    );
    const decodedHeader = JSON.parse(Buffer.from(eab.protected, 'base64url').toString('utf8'));
    const decodedPayload = JSON.parse(Buffer.from(eab.payload, 'base64url').toString('utf8'));
    assert.equal(decodedHeader.alg, 'HS256');
    assert.equal(decodedHeader.kid, 'eab-kid-001');
    assert.deepEqual(decodedPayload, fakeJwk);
    const expectedSig = crypto
        .createHmac('sha256', Buffer.from(hmacKeyB64Url, 'base64url'))
        .update(`${eab.protected}.${eab.payload}`, 'ascii')
        .digest('base64url');
    assert.equal(eab.signature, expectedSig);

    // 2. ECDSA P-256 self-signed cert & PKCS#10 CSR
    const ecCert = generateSelfSignedCert('ec.example.org', 30, { keyType: 'ecdsa-p256', sans: ['www.ec.example.org'] });
    const x509 = new crypto.X509Certificate(ecCert.cert);
    assert.equal(x509.publicKey.asymmetricKeyType, 'ec');
    assert.equal(x509.verify(x509.publicKey), true);
    const csrDer = buildPkcs10CsrDer(
        ['ec.example.org'],
        ecCert.key,
        x509.publicKey.export({ type: 'spki', format: 'der' }),
        'ecdsa-p256'
    );
    assert.ok(Buffer.isBuffer(csrDer) && csrDer.length > 100);

    // 3. Aliyun DNS-01 HMAC-SHA1 query signing
    const aliSign = signAliyunDnsQuery({
        Action: 'AddDomainRecord',
        DomainName: 'example.org',
        RR: '_acme-challenge',
        Type: 'TXT',
        Value: 'challenge-digest',
        Timestamp: '2026-05-01T00:00:00Z',
        SignatureNonce: 'nonce-123',
        AccessKeyId: 'LTAI5tTest',
        Format: 'JSON',
        Version: '2015-01-09',
        SignatureMethod: 'HMAC-SHA1',
        SignatureVersion: '1.0',
    }, 'AliSecretKey');
    assert.ok(aliSign.signature.length > 10);
    assert.ok(aliSign.queryString.includes('Signature='));

    // 4. Tencent Cloud DNSPod TC3-HMAC-SHA256 signing
    const tc3 = buildTencentTc3Headers({
        secretId: 'AKIDTest123',
        secretKey: 'TencentSecretKey',
        action: 'CreateRecord',
        payload: JSON.stringify({ Domain: 'example.org', SubDomain: '_acme-challenge', RecordType: 'TXT', Value: 'val' }),
        timestampSeconds: 1714521600,
    });
    assert.ok(tc3.authorization.startsWith('TC3-HMAC-SHA256 Credential=AKIDTest123/2024-05-01/dnspod/tc3_request'));
    assert.equal(tc3.headers['X-TC-Action'], 'CreateRecord');

    // 5. Unified encryption at rest & credential rotation across ALL Wave 3 secrets!
    systemSettingsStore.update({
        backup: {
            s3AccessKeyId: 'S3_KEY_ROTATE_TEST',
            s3SecretAccessKey: 'S3_SECRET_ROTATE_TEST',
            webdavPassword: 'DAV_PASS_ROTATE_TEST',
        },
        alerts: {
            destinations: [{
                id: 'rot-dest',
                name: 'Rotate Test',
                enabled: true,
                channel: 'dingtalk',
                url: 'https://oapi.dingtalk.com/robot/send?access_token=rot',
                secret: 'DEST_SECRET_ROTATE_TEST',
                barkKey: 'DEST_BARK_ROTATE_TEST',
                minSeverity: 'warning',
            }],
        },
        metrics: {
            enabled: false,
            bearerToken: 'METRICS_TOKEN_ROTATE_TEST',
        },
    });
    const certRecord = certificateStore.create({
        domain: 'zerossl-rotate.example.org',
        provider: 'zerossl',
        keyType: 'ecdsa-p256',
        eabKid: 'kid-rot',
        eabHmacKey: 'EAB_HMAC_ROTATE_TEST',
        challengeType: 'dns-aliyun',
        dnsAccessKeyId: 'ALI_KEY_ROTATE_TEST',
        dnsAccessKeySecret: 'ALI_SECRET_ROTATE_TEST',
    });

    try {
        // Verify secrets are NOT stored as plaintext in exported snapshots
        const rawSettingsJson = JSON.stringify(systemSettingsStore.exportState());
        assert.ok(!rawSettingsJson.includes('S3_KEY_ROTATE_TEST'));
        assert.ok(!rawSettingsJson.includes('S3_SECRET_ROTATE_TEST'));
        assert.ok(!rawSettingsJson.includes('DAV_PASS_ROTATE_TEST'));
        assert.ok(!rawSettingsJson.includes('DEST_SECRET_ROTATE_TEST'));
        assert.ok(!rawSettingsJson.includes('METRICS_TOKEN_ROTATE_TEST'));

        const rawCertsJson = JSON.stringify(certificateStore.exportState());
        assert.ok(!rawCertsJson.includes('EAB_HMAC_ROTATE_TEST'));
        assert.ok(!rawCertsJson.includes('ALI_KEY_ROTATE_TEST'));
        assert.ok(!rawCertsJson.includes('ALI_SECRET_ROTATE_TEST'));

        // Rotate both stores & verify values decrypt identically afterwards
        const sysRot = systemSettingsStore.rotateCredentials({ dryRun: false });
        assert.equal(sysRot.failedFields, 0);
        assert.ok(sysRot.rotatedFields >= 6);

        const certRot = certificateStore.rotateCredentials({ dryRun: false });
        assert.equal(certRot.failedFields, 0);
        assert.ok(certRot.rotatedFields >= 3);

        assert.equal(systemSettingsStore.getBackup().s3AccessKeyId, 'S3_KEY_ROTATE_TEST');
        assert.equal(systemSettingsStore.getBackup().s3SecretAccessKey, 'S3_SECRET_ROTATE_TEST');
        assert.equal(systemSettingsStore.getBackup().webdavPassword, 'DAV_PASS_ROTATE_TEST');
        assert.equal(systemSettingsStore.getMetrics().bearerToken, 'METRICS_TOKEN_ROTATE_TEST');
        assert.equal(systemSettingsStore.getAlerts().destinations[0].secret, 'DEST_SECRET_ROTATE_TEST');

        const reloadedCert = certificateStore.getById(certRecord.id);
        assert.equal(reloadedCert.eabHmacKey, 'EAB_HMAC_ROTATE_TEST');
        assert.equal(reloadedCert.dnsAccessKeyId, 'ALI_KEY_ROTATE_TEST');
        assert.equal(reloadedCert.dnsAccessKeySecret, 'ALI_SECRET_ROTATE_TEST');
    } finally {
        certificateStore.delete(certRecord.id);
        systemSettingsStore.update({
            backup: { clearS3AccessKeyId: true, clearS3SecretAccessKey: true, clearWebdavPassword: true },
            alerts: { destinations: [] },
            metrics: { enabled: false, clearBearerToken: true },
        });
    }
});
