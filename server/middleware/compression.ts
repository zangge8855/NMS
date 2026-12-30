import type { Request, Response, NextFunction } from 'express';
import zlib from 'zlib';

export interface CompressionOptions {
    thresholdBytes?: number;
}

const DEFAULT_THRESHOLD_BYTES = 1024;
const COMPRESSIBLE_CONTENT_TYPE = /^(?:text\/|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml|manifest\+json|x-yaml)|image\/svg\+xml)/i;

function pickEncoding(acceptEncodingHeader: string): 'br' | 'gzip' | null {
    const header = String(acceptEncodingHeader || '').toLowerCase();
    if (!header) return null;

    // Respect explicit q=0 opt-outs while preferring brotli when supported.
    const brMatch = /(?:^|,)\s*br(?:\s*;\s*q=([0-9.]+))?/.exec(header);
    if (brMatch && (brMatch[1] === undefined || Number(brMatch[1]) > 0)) {
        return 'br';
    }
    const gzipMatch = /(?:^|,)\s*gzip(?:\s*;\s*q=([0-9.]+))?/.exec(header);
    if (gzipMatch && (gzipMatch[1] === undefined || Number(gzipMatch[1]) > 0)) {
        return 'gzip';
    }
    return null;
}

function appendVaryAcceptEncoding(res: Response): void {
    const existing = String(res.getHeader('Vary') || '').trim();
    if (!existing) {
        res.setHeader('Vary', 'Accept-Encoding');
        return;
    }
    const tokens = existing.split(',').map((item) => item.trim().toLowerCase());
    if (!tokens.includes('accept-encoding') && !tokens.includes('*')) {
        res.setHeader('Vary', `${existing}, Accept-Encoding`);
    }
}

function isCompressibleType(contentType: unknown): boolean {
    const raw = String(contentType || '').split(';')[0].trim().toLowerCase();
    if (!raw || raw === 'text/event-stream') return false;
    return COMPRESSIBLE_CONTENT_TYPE.test(raw);
}

/**
 * Lightweight zero-dependency HTTP compression middleware using Node's built-in
 * zlib (Brotli preferred, gzip fallback) for compressible static assets and API JSON.
 */
export function createCompressionMiddleware(options: CompressionOptions = {}) {
    const threshold = Math.max(256, Number(options.thresholdBytes ?? DEFAULT_THRESHOLD_BYTES));

    return (req: Request, res: Response, next: NextFunction): void => {
        if (req.method === 'HEAD' || req.headers.range || req.headers['x-no-compression']) {
            return next();
        }

        const encoding = pickEncoding(String(req.headers['accept-encoding'] || ''));
        if (!encoding) {
            return next();
        }

        const origWrite = res.write.bind(res);
        const origEnd = res.end.bind(res);
        const origOn = res.on.bind(res);

        let compressor: zlib.BrotliCompress | zlib.Gzip | null = null;
        let decided = false;
        let ended = false;
        let compressorPaused = false;
        let compressorBackpressured = false;
        const pendingChunks: Array<{ chunk: Buffer; encoding?: BufferEncoding }> = [];
        let pendingBytes = 0;

        const shouldCompress = (finalBytes: number): boolean => {
            if (res.headersSent) return false;
            if (res.statusCode === 204 || res.statusCode === 304) return false;
            if (res.getHeader('Content-Encoding')) return false;
            const cacheControl = String(res.getHeader('Cache-Control') || '');
            if (/\bno-transform\b/i.test(cacheControl)) return false;
            if (!isCompressibleType(res.getHeader('Content-Type'))) return false;

            const declaredLength = Number(res.getHeader('Content-Length'));
            if (Number.isFinite(declaredLength) && declaredLength > 0) {
                return declaredLength >= threshold;
            }
            return finalBytes >= threshold;
        };

        const isDisqualifiedNow = (): boolean => {
            if (res.headersSent) return true;
            if (res.statusCode === 204 || res.statusCode === 304) return true;
            if (res.getHeader('Content-Encoding')) return true;
            const cacheControl = String(res.getHeader('Cache-Control') || '');
            if (/\bno-transform\b/i.test(cacheControl)) return true;
            const contentType = res.getHeader('Content-Type');
            if (contentType && !isCompressibleType(contentType)) return true;
            return false;
        };

        const flushRaw = (finalChunk?: Buffer, cb?: () => void) => {
            decided = true;
            for (const entry of pendingChunks) {
                origWrite(entry.chunk);
            }
            pendingChunks.length = 0;
            if (finalChunk && finalChunk.length > 0) {
                if (typeof cb === 'function') origEnd(finalChunk, cb);
                else origEnd(finalChunk);
            } else if (typeof cb === 'function') {
                origEnd(cb);
            } else {
                origEnd();
            }
        };

        const startCompressor = (): boolean => {
            decided = true;
            appendVaryAcceptEncoding(res);
            res.setHeader('Content-Encoding', encoding);
            res.removeHeader('Content-Length');

            // Weak-tag conversion for strong ETags when content-encoding mutates representation
            const etag = String(res.getHeader('ETag') || '');
            if (etag && !etag.startsWith('W/')) {
                res.setHeader('ETag', `W/${etag}`);
            }

            compressor = encoding === 'br'
                ? zlib.createBrotliCompress({
                    params: {
                        [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
                    },
                })
                : zlib.createGzip({ level: 6 });

            compressor.on('data', (compressedChunk: Buffer) => {
                if (!origWrite(compressedChunk)) {
                    compressorPaused = true;
                    compressor?.pause();
                }
            });
            origOn('drain', () => {
                if (compressorPaused) {
                    compressorPaused = false;
                    compressor?.resume();
                }
            });
            compressor.on('drain', () => {
                if (compressorBackpressured) {
                    compressorBackpressured = false;
                    if (!compressorPaused) {
                        res.emit('drain');
                    }
                }
            });
            origOn('close', () => {
                if (compressor && !ended) {
                    ended = true;
                    compressor.destroy();
                }
            });
            compressor.on('end', () => {
                if (!ended) {
                    ended = true;
                    origEnd();
                }
            });
            compressor.on('error', () => {
                if (!ended) {
                    ended = true;
                    origEnd();
                }
            });

            let ok = true;
            for (const entry of pendingChunks) {
                if (!compressor.write(entry.chunk)) {
                    ok = false;
                }
            }
            pendingChunks.length = 0;
            if (!ok) {
                compressorBackpressured = true;
            }
            return ok;
        };

        const toBuffer = (chunk: any, enc?: BufferEncoding): Buffer | null => {
            if (chunk === undefined || chunk === null) return null;
            if (Buffer.isBuffer(chunk)) return chunk;
            if (chunk instanceof Uint8Array) return Buffer.from(chunk);
            return Buffer.from(String(chunk), enc || 'utf8');
        };

        res.write = ((chunk: any, encOrCb?: any, cb?: any): boolean => {
            const encodingArg = typeof encOrCb === 'string' ? (encOrCb as BufferEncoding) : undefined;
            const callback = typeof encOrCb === 'function' ? encOrCb : cb;
            const buf = toBuffer(chunk, encodingArg);

            if (decided) {
                if (compressor) {
                    if (!buf || buf.length === 0) {
                        if (typeof callback === 'function') callback();
                        return !compressorBackpressured;
                    }
                    const ok = typeof callback === 'function'
                        ? compressor.write(buf, callback)
                        : compressor.write(buf);
                    if (!ok) {
                        compressorBackpressured = true;
                    }
                    return ok;
                }
                return origWrite(chunk, encOrCb, cb);
            }

            if (buf && buf.length > 0) {
                pendingChunks.push({ chunk: buf, encoding: encodingArg });
                pendingBytes += buf.length;
            }

            if (isDisqualifiedNow()) {
                decided = true;
                let ok = true;
                for (const entry of pendingChunks) {
                    if (!origWrite(entry.chunk)) {
                        ok = false;
                    }
                }
                pendingChunks.length = 0;
                if (typeof callback === 'function') callback();
                return ok;
            }

            const declaredLength = Number(res.getHeader('Content-Length'));
            const knownSize = Number.isFinite(declaredLength) && declaredLength > 0 ? declaredLength : pendingBytes;
            if (knownSize >= threshold) {
                if (shouldCompress(knownSize)) {
                    const ok = startCompressor();
                    if (typeof callback === 'function') callback();
                    return ok;
                }
                decided = true;
                let ok = true;
                for (const entry of pendingChunks) {
                    if (!origWrite(entry.chunk)) {
                        ok = false;
                    }
                }
                pendingChunks.length = 0;
                if (typeof callback === 'function') callback();
                return ok;
            }

            if (typeof callback === 'function') callback();
            return true;
        }) as typeof res.write;

        res.end = ((chunk?: any, encOrCb?: any, cb?: any): Response => {
            const encodingArg = typeof encOrCb === 'string' ? (encOrCb as BufferEncoding) : undefined;
            const callback = typeof encOrCb === 'function' ? encOrCb : cb;
            const buf = typeof chunk === 'function' ? null : toBuffer(chunk, encodingArg);
            const endCb = typeof chunk === 'function' ? chunk : callback;

            if (decided) {
                if (compressor) {
                    if (buf && buf.length > 0) {
                        compressor.end(buf);
                    } else {
                        compressor.end();
                    }
                    if (typeof endCb === 'function') res.once('finish', endCb);
                    return res;
                }
                return origEnd(chunk, encOrCb, cb);
            }

            const totalBytes = pendingBytes + (buf ? buf.length : 0);
            if (shouldCompress(totalBytes)) {
                startCompressor();
                if (buf && buf.length > 0) {
                    compressor!.end(buf);
                } else {
                    compressor!.end();
                }
                if (typeof endCb === 'function') res.once('finish', endCb);
                return res;
            }

            flushRaw(buf || undefined, typeof endCb === 'function' ? endCb : undefined);
            return res;
        }) as typeof res.end;

        next();
    };
}
