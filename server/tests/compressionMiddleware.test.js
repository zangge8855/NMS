import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import zlib from 'zlib';
import { createCompressionMiddleware } from '../middleware/compression.js';

function createTestServer() {
    const app = express();
    app.use(createCompressionMiddleware({ thresholdBytes: 512 }));
    app.get('/large-json', (_req, res) => {
        res.json({ ok: true, items: Array.from({ length: 120 }, (_, i) => ({ id: i, label: `node-item-${i}` })) });
    });
    app.get('/small-json', (_req, res) => {
        res.json({ ok: true });
    });
    app.get('/binary', (_req, res) => {
        res.type('application/octet-stream').send(Buffer.alloc(4096, 7));
    });
    return new Promise((resolve) => {
        const server = http.createServer(app);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({ server, port: addr.port });
        });
    });
}

function requestRaw(port, path, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
            }));
        });
        req.on('error', reject);
        req.end();
    });
}

test('compression middleware compresses large JSON with brotli and gzip', async () => {
    const { server, port } = await createTestServer();
    try {
        const brRes = await requestRaw(port, '/large-json', { 'Accept-Encoding': 'gzip, deflate, br' });
        assert.equal(brRes.status, 200);
        assert.equal(brRes.headers['content-encoding'], 'br');
        assert.match(String(brRes.headers['vary'] || ''), /Accept-Encoding/i);
        const brDecoded = JSON.parse(zlib.brotliDecompressSync(brRes.body).toString('utf8'));
        assert.equal(brDecoded.items.length, 120);
        assert.ok(brRes.body.length < 1200, `expected compact brotli payload, got ${brRes.body.length}`);

        const gzRes = await requestRaw(port, '/large-json', { 'Accept-Encoding': 'gzip' });
        assert.equal(gzRes.status, 200);
        assert.equal(gzRes.headers['content-encoding'], 'gzip');
        const gzDecoded = JSON.parse(zlib.gunzipSync(gzRes.body).toString('utf8'));
        assert.equal(gzDecoded.items.length, 120);
    } finally {
        server.close();
    }
});

test('compression middleware skips small payloads and non-compressible binaries', async () => {
    const { server, port } = await createTestServer();
    try {
        const smallRes = await requestRaw(port, '/small-json', { 'Accept-Encoding': 'br, gzip' });
        assert.equal(smallRes.status, 200);
        assert.equal(smallRes.headers['content-encoding'], undefined);
        assert.deepEqual(JSON.parse(smallRes.body.toString('utf8')), { ok: true });

        const binRes = await requestRaw(port, '/binary', { 'Accept-Encoding': 'br, gzip' });
        assert.equal(binRes.status, 200);
        assert.equal(binRes.headers['content-encoding'], undefined);
        assert.equal(binRes.body.length, 4096);
    } finally {
        server.close();
    }
});

test('compression middleware streams large express.static assets without backpressure deadlock', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nms-compress-static-'));
    const largeCss = Array.from({ length: 12000 }, (_, i) => `.node-rule-${i}{color:#12ab${String(i % 99).padStart(2, '0')};padding:${i % 16}px;}\n`).join('');
    fs.writeFileSync(path.join(tmpDir, 'bundle.css'), largeCss, 'utf8');

    const app = express();
    app.use(createCompressionMiddleware({ thresholdBytes: 1024 }));
    app.use('/assets', express.static(tmpDir));

    const server = await new Promise((resolve) => {
        const s = http.createServer(app);
        s.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
        const { port } = server.address();
        const brRes = await requestRaw(port, '/assets/bundle.css', { 'Accept-Encoding': 'gzip, deflate, br' });
        assert.equal(brRes.status, 200);
        assert.equal(brRes.headers['content-encoding'], 'br');
        assert.match(String(brRes.headers['vary'] || ''), /Accept-Encoding/i);
        assert.equal(zlib.brotliDecompressSync(brRes.body).toString('utf8'), largeCss);
        assert.ok(brRes.body.length < largeCss.length * 0.25, `expected strong brotli ratio, got ${brRes.body.length}/${largeCss.length}`);

        const gzRes = await requestRaw(port, '/assets/bundle.css', { 'Accept-Encoding': 'gzip' });
        assert.equal(gzRes.status, 200);
        assert.equal(gzRes.headers['content-encoding'], 'gzip');
        assert.equal(zlib.gunzipSync(gzRes.body).toString('utf8'), largeCss);
    } finally {
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('compression middleware flushes small non-compressible SSE chunks immediately without buffering', async () => {
    const app = express();
    app.use(createCompressionMiddleware({ thresholdBytes: 1024 }));
    app.get('/events', (_req, res) => {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.write('data: ping\n\n');
    });

    const server = await new Promise((resolve) => {
        const s = http.createServer(app);
        s.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
        const { port } = server.address();
        const firstChunk = await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path: '/events',
                method: 'GET',
                headers: { 'Accept-Encoding': 'br, gzip' },
            }, (res) => {
                assert.equal(res.headers['content-encoding'], undefined);
                res.once('data', (chunk) => {
                    req.destroy();
                    resolve(chunk.toString('utf8'));
                });
            });
            req.on('error', (err) => {
                if (err?.code !== 'ECONNRESET') reject(err);
            });
            req.setTimeout(1500, () => {
                req.destroy();
                reject(new Error('Timed out waiting for unbuffered SSE chunk'));
            });
            req.end();
        });
        assert.equal(firstChunk, 'data: ping\n\n');
    } finally {
        server.close();
    }
});
