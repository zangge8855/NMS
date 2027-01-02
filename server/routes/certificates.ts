import crypto from 'crypto';
import { Router, type Request, type Response } from 'express';
import certificateStore, { resolveCertificateStatus } from '../store/certificateStore.js';
import {
    issueOrRenewCertificate,
    dispatchCertificateToServers,
    normalizeSanList,
} from '../services/acmeService.js';
import { authMiddleware, operatorOrAbove, auditorOrAbove } from '../middleware/auth.js';
import { ROLES } from '../store/userStore.js';
import { stripIpv6Brackets } from '../lib/ipGeoResolver.js';
import { assertSafeExternalUrlSyntax } from '../lib/ssrfProtection.js';

const router = Router();

router.use(authMiddleware);

function sanitizeCert(cert: any, includeSecrets = false) {
    if (!cert) return null;
    const sanitized = {
        ...cert,
        status: resolveCertificateStatus(cert),
    };
    delete sanitized.cfApiTokenEnc;
    delete sanitized.privateKeyEnc;
    delete sanitized.eabHmacKeyEnc;
    delete sanitized.dnsAccessKeyIdEnc;
    delete sanitized.dnsAccessKeySecretEnc;
    if (!includeSecrets) {
        if (sanitized.cfApiToken) sanitized.cfApiToken = '********';
        if (sanitized.eabHmacKey) sanitized.eabHmacKey = '********';
        if (sanitized.dnsAccessKeyId) sanitized.dnsAccessKeyId = '********';
        if (sanitized.dnsAccessKeySecret) sanitized.dnsAccessKeySecret = '********';
        if (sanitized.privateKey) sanitized.hasPrivateKey = true;
        delete sanitized.privateKey;
    }
    return sanitized;
}

function parseAndValidateCustomPem(certPemRaw: unknown, keyPemRaw: unknown) {
    const certificate = String(certPemRaw || '').trim();
    const privateKey = String(keyPemRaw || '').trim();
    if (!certificate || !privateKey) {
        throw new Error('Both certificate PEM and privateKey PEM are required for custom upload');
    }
    let x509: crypto.X509Certificate;
    try {
        x509 = new crypto.X509Certificate(certificate);
    } catch (err: any) {
        throw new Error(`Invalid X.509 certificate PEM: ${err?.message || 'parse failed'}`);
    }
    let keyObj: crypto.KeyObject;
    try {
        keyObj = crypto.createPrivateKey(privateKey);
    } catch (err: any) {
        throw new Error(`Invalid private key PEM: ${err?.message || 'parse failed'}`);
    }
    try {
        const derivedPub = crypto.createPublicKey(keyObj).export({ type: 'spki', format: 'der' });
        const certPub = x509.publicKey.export({ type: 'spki', format: 'der' });
        if (!Buffer.from(derivedPub).equals(Buffer.from(certPub))) {
            throw new Error('Private key does not match the uploaded certificate public key');
        }
    } catch (err: any) {
        throw new Error(err?.message || 'Private key does not match certificate');
    }
    const issuedAt = new Date(x509.validFrom).toISOString();
    const expiresAt = new Date(x509.validTo).toISOString();
    const parsedSans: string[] = [];
    if (x509.subjectAltName) {
        for (const token of x509.subjectAltName.split(',')) {
            const match = token.trim().match(/^(?:DNS|IP Address):(.+)$/i);
            if (match && match[1]) parsedSans.push(match[1].trim().toLowerCase());
        }
    }
    const status = Date.parse(expiresAt) <= Date.now()
        ? 'expired'
        : (Date.parse(expiresAt) - Date.now() <= 14 * 86400_000 ? 'expiring_soon' : 'valid');
    return { certificate, privateKey, issuedAt, expiresAt, parsedSans, status };
}

/**
 * GET /api/certificates — List all certificates
 */
router.get('/', auditorOrAbove, (_req: Request, res: Response) => {
    const list = certificateStore.getAll().map((c) => sanitizeCert(c, false));
    return res.json({ success: true, obj: list });
});

/**
 * GET /api/certificates/:id — Get certificate details
 */
router.get('/:id', auditorOrAbove, (req: Request, res: Response) => {
    const cert = certificateStore.getById(req.params.id);
    if (!cert) {
        return res.status(404).json({ success: false, msg: 'Certificate not found' });
    }
    const userRole = (req as any).user?.role;
    const canAccessSecrets = userRole === ROLES.admin || userRole === ROLES.operator;
    const includeSecrets = req.query.includeSecrets === 'true' && canAccessSecrets;
    return res.json({ success: true, obj: sanitizeCert(cert, includeSecrets) });
});

/**
 * POST /api/certificates — Add a new certificate profile
 */
router.post('/', operatorOrAbove, async (req: Request, res: Response) => {
    const {
        domain,
        sans,
        provider,
        acmeDirectoryUrl,
        keyType,
        eabKid,
        eabHmacKey,
        challengeType,
        cfApiToken,
        dnsAccessKeyId,
        dnsAccessKeySecret,
        email,
        autoRenew,
        assignedServerIds,
        certificate: uploadedCertPem,
        privateKey: uploadedKeyPem,
    } = req.body || {};
    const normalizedDomain = stripIpv6Brackets(String(domain || '').trim());
    if (!normalizedDomain) {
        return res.status(400).json({ success: false, msg: 'Domain is required' });
    }

    const providerKey = String(provider || 'letsencrypt').trim().toLowerCase();
    let customPemMeta: ReturnType<typeof parseAndValidateCustomPem> | null = null;
    if (providerKey === 'custom' && (uploadedCertPem || uploadedKeyPem)) {
        try {
            customPemMeta = parseAndValidateCustomPem(uploadedCertPem, uploadedKeyPem);
        } catch (pemErr: any) {
            return res.status(400).json({ success: false, msg: pemErr?.message || 'Invalid PEM certificate or key' });
        }
    }

    const mergedSansInput = customPemMeta && customPemMeta.parsedSans.length > 0
        ? Array.from(new Set([...(Array.isArray(sans) ? sans : []), ...customPemMeta.parsedSans]))
        : sans;
    const normalizedSans = normalizeSanList(normalizedDomain, mergedSansInput).filter((item) => item !== normalizedDomain.toLowerCase());
    const cleanDirectoryUrl = String(acmeDirectoryUrl || '').trim();
    if (cleanDirectoryUrl) {
        try {
            assertSafeExternalUrlSyntax(cleanDirectoryUrl, 'ACME directory URL');
        } catch (err: any) {
            return res.status(400).json({ success: false, msg: err?.message || 'Invalid ACME directory URL' });
        }
    }

    try {
        const record = certificateStore.create({
            domain: normalizedDomain,
            sans: normalizedSans,
            provider,
            acmeDirectoryUrl: cleanDirectoryUrl,
            keyType: keyType === 'ecdsa-p256' ? 'ecdsa-p256' : 'rsa2048',
            eabKid,
            eabHmacKey,
            challengeType: customPemMeta ? 'manual' : challengeType,
            cfApiToken,
            dnsAccessKeyId,
            dnsAccessKeySecret,
            email,
            autoRenew: customPemMeta ? false : autoRenew,
            assignedServerIds,
            ...(customPemMeta ? {
                certificate: customPemMeta.certificate,
                privateKey: customPemMeta.privateKey,
                issuedAt: customPemMeta.issuedAt,
                expiresAt: customPemMeta.expiresAt,
                status: customPemMeta.status as any,
            } : {}),
        });

        // Optionally issue immediately (skip when custom PEM was uploaded directly)
        if (!customPemMeta && req.body?.issueImmediately !== false) {
            try {
                const issued = await issueOrRenewCertificate(record.id);
                return res.json({ success: true, obj: sanitizeCert(issued, false) });
            } catch (issueErr: any) {
                const failedRecord = certificateStore.getById(record.id) || record;
                return res.json({
                    success: true,
                    obj: sanitizeCert(failedRecord, false),
                    warning: `Created but issuance had warning: ${issueErr.message}`,
                });
            }
        }

        return res.json({ success: true, obj: sanitizeCert(record, false) });
    } catch (err: any) {
        return res.status(500).json({ success: false, msg: err.message || 'Failed to create certificate' });
    }
});

/**
 * PUT /api/certificates/:id — Update certificate profile
 */
router.put('/:id', operatorOrAbove, (req: Request, res: Response) => {
    const existing = certificateStore.getById(req.params.id);
    if (!existing) {
        return res.status(404).json({ success: false, msg: 'Certificate not found' });
    }

    const body = req.body || {};
    const updates: Record<string, any> = {};
    if (body.domain !== undefined) {
        const nextDomain = stripIpv6Brackets(String(body.domain || '').trim());
        if (!nextDomain) {
            return res.status(400).json({ success: false, msg: 'Domain cannot be empty' });
        }
        updates.domain = nextDomain;
    }
    if (body.sans !== undefined) {
        const targetDomain = updates.domain || existing.domain;
        updates.sans = normalizeSanList(targetDomain, body.sans).filter((item) => item !== targetDomain.toLowerCase());
    }
    if (body.provider !== undefined) updates.provider = String(body.provider || '').trim() || 'letsencrypt';
    if (body.acmeDirectoryUrl !== undefined) {
        const cleanDirectoryUrl = String(body.acmeDirectoryUrl || '').trim();
        if (cleanDirectoryUrl) {
            try {
                assertSafeExternalUrlSyntax(cleanDirectoryUrl, 'ACME directory URL');
            } catch (err: any) {
                return res.status(400).json({ success: false, msg: err?.message || 'Invalid ACME directory URL' });
            }
        }
        updates.acmeDirectoryUrl = cleanDirectoryUrl;
    }
    if (body.challengeType !== undefined) updates.challengeType = String(body.challengeType || '').trim() || 'dns-cloudflare';
    if (body.keyType !== undefined) updates.keyType = body.keyType === 'ecdsa-p256' ? 'ecdsa-p256' : 'rsa2048';
    if (body.eabKid !== undefined) updates.eabKid = String(body.eabKid || '').trim();
    if (body.email !== undefined) updates.email = String(body.email || '').trim();
    if (body.autoRenew !== undefined) updates.autoRenew = Boolean(body.autoRenew);
    if (body.assignedServerIds !== undefined) {
        updates.assignedServerIds = Array.isArray(body.assignedServerIds)
            ? body.assignedServerIds.map((id: any) => String(id || '').trim()).filter(Boolean)
            : [];
    }
    if (body.cfApiToken !== undefined && body.cfApiToken !== '********') {
        updates.cfApiToken = String(body.cfApiToken || '').trim();
    }
    if (body.eabHmacKey !== undefined && body.eabHmacKey !== '********') {
        updates.eabHmacKey = String(body.eabHmacKey || '').trim();
    }
    if (body.dnsAccessKeyId !== undefined && body.dnsAccessKeyId !== '********') {
        updates.dnsAccessKeyId = String(body.dnsAccessKeyId || '').trim();
    }
    if (body.dnsAccessKeySecret !== undefined && body.dnsAccessKeySecret !== '********') {
        updates.dnsAccessKeySecret = String(body.dnsAccessKeySecret || '').trim();
    }
    if (body.certificate !== undefined || body.privateKey !== undefined) {
        const certCandidate = body.certificate !== undefined ? body.certificate : existing.certificate;
        const keyCandidate = body.privateKey !== undefined && body.privateKey !== '********'
            ? body.privateKey
            : existing.privateKey;
        try {
            const parsed = parseAndValidateCustomPem(certCandidate, keyCandidate);
            updates.certificate = parsed.certificate;
            updates.privateKey = parsed.privateKey;
            updates.issuedAt = parsed.issuedAt;
            updates.expiresAt = parsed.expiresAt;
            updates.status = parsed.status;
            updates.lastError = null;
        } catch (pemErr: any) {
            return res.status(400).json({ success: false, msg: pemErr?.message || 'Invalid PEM certificate or key' });
        }
    }

    const updated = certificateStore.update(req.params.id, updates);
    if (!updated) {
        return res.status(404).json({ success: false, msg: 'Certificate not found' });
    }
    return res.json({ success: true, obj: sanitizeCert(updated, false) });
});

/**
 * DELETE /api/certificates/:id — Delete certificate
 */
router.delete('/:id', operatorOrAbove, (req: Request, res: Response) => {
    const deleted = certificateStore.delete(req.params.id);
    if (!deleted) {
        return res.status(404).json({ success: false, msg: 'Certificate not found' });
    }
    return res.json({ success: true, msg: 'Certificate deleted' });
});

/**
 * POST /api/certificates/:id/renew — Renew certificate
 */
router.post('/:id/renew', operatorOrAbove, async (req: Request, res: Response) => {
    const existing = certificateStore.getById(req.params.id);
    if (!existing) {
        return res.status(404).json({ success: false, msg: 'Certificate not found' });
    }
    const providerKey = String(existing.provider || '').trim().toLowerCase();
    const challengeType = String(existing.challengeType || '').trim().toLowerCase();
    const hasCustomDirectory = Boolean(String(existing.acmeDirectoryUrl || '').trim());
    if ((providerKey === 'custom' && (!hasCustomDirectory || challengeType === 'manual'))
        || (challengeType === 'manual' && providerKey !== 'selfsigned')) {
        return res.status(400).json({
            success: false,
            msg: 'Custom or manual certificates cannot be automatically renewed',
        });
    }
    try {
        const renewed = await issueOrRenewCertificate(req.params.id);
        return res.json({ success: true, obj: sanitizeCert(renewed, false) });
    } catch (err: any) {
        const message = err?.message || 'Failed to renew certificate';
        const status = Number(err?.statusCode) === 400
            ? 400
            : (/not found/i.test(message) ? 404 : (/required|unsupported/i.test(message) ? 400 : 500));
        return res.status(status).json({ success: false, msg: message });
    }
});

/**
 * POST /api/certificates/:id/dispatch — Dispatch certificate to server nodes
 */
router.post('/:id/dispatch', operatorOrAbove, async (req: Request, res: Response) => {
    try {
        const serverIds = Array.isArray(req.body?.serverIds) ? req.body.serverIds : undefined;
        const inboundIds = Array.isArray(req.body?.inboundIds) ? req.body.inboundIds : undefined;
        const applyAllTlsInbounds = req.body?.applyAllTlsInbounds === true;
        const result = await dispatchCertificateToServers(req.params.id, serverIds, {
            inboundIds,
            applyAllTlsInbounds,
        });
        return res.json({ success: true, obj: result });
    } catch (err: any) {
        const message = err?.message || 'Failed to dispatch certificate';
        const status = /not found|does not have valid certificate|match/i.test(message) ? 400 : 500;
        return res.status(status).json({ success: false, msg: message });
    }
});

export default router;
