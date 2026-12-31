import type { Request, Response, NextFunction } from 'express';

const ROBOTS_HEADER_VALUE = 'noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate, noai, noimageai';

const BLOCKED_BOT_PATTERNS: Array<[string, RegExp]> = [
    ['googlebot', /\b(?:googlebot|google-extended|googleother|adsbot-google|apis-google)\b/i],
    ['bingbot', /\b(?:bingbot|bingpreview|adidxbot|msnbot)\b/i],
    ['duckduckbot', /\bduckduckbot\b/i],
    ['yahooslurp', /\b(?:slurp|yahoo! slurp)\b/i],
    ['baiduspider', /\bbaiduspider\b/i],
    ['yandexbot', /\byandex(?:bot|images|mobilebot)\b/i],
    ['bytespider', /\bbytespider\b/i],
    ['applebot', /\b(?:applebot|applebot-extended)\b/i],
    ['amazonbot', /\bamazonbot\b/i],
    ['semrushbot', /\bsemrushbot\b/i],
    ['ahrefsbot', /\bahrefsbot\b/i],
    ['mj12bot', /\bmj12bot\b/i],
    ['dotbot', /\bdotbot\b/i],
    ['petalbot', /\bpetalbot\b/i],
    ['sogou', /\bsogou(?: web spider| inst spider| spider)?\b/i],
    ['ccbot', /\bccbot\b/i],
    ['gptbot', /\b(?:gptbot|chatgpt-user|oai-searchbot)\b/i],
    ['claudebot', /\b(?:claudebot|claude-web|anthropic-ai)\b/i],
    ['perplexitybot', /\b(?:perplexitybot|perplexity-user)\b/i],
    ['cohere-ai', /\bcohere-ai\b/i],
    ['meta', /\b(?:meta-externalagent|meta-externalfetcher|facebookexternalhit|facebot)\b/i],
];

export function getRobotsHeaderValue(): string {
    return ROBOTS_HEADER_VALUE;
}

export function getBlockedBotId(userAgent: unknown = ''): string {
    const text = String(userAgent || '').trim();
    if (!text) return '';
    const match = BLOCKED_BOT_PATTERNS.find(([, pattern]) => pattern.test(text));
    return match ? match[0] : '';
}

export function buildRobotsTxt(): string {
    return [
        'User-agent: *',
        'Disallow: /',
        '',
        '# AI crawlers are not permitted',
        'User-agent: GPTBot',
        'Disallow: /',
        'User-agent: ChatGPT-User',
        'Disallow: /',
        'User-agent: OAI-SearchBot',
        'Disallow: /',
        'User-agent: ClaudeBot',
        'Disallow: /',
        'User-agent: Claude-Web',
        'Disallow: /',
        'User-agent: PerplexityBot',
        'Disallow: /',
        'User-agent: Perplexity-User',
        'Disallow: /',
        'User-agent: Cohere-AI',
        'Disallow: /',
        '',
        'Crawl-delay: 10',
        '',
    ].join('\n');
}

const STATIC_MINIMAL_CSP = "default-src 'none'; frame-ancestors 'none'";

export interface SearchBotProtectionOptions {
    forbiddenBody?: string;
    robotsBody?: string;
    isPublicCamouflageRequest?: (req: Request) => boolean;
}

export function createSearchBotProtectionMiddleware(options: SearchBotProtectionOptions = {}) {
    const forbiddenBody = String(options.forbiddenBody || 'Forbidden').trim() || 'Forbidden';
    const robotsBody = options.robotsBody || buildRobotsTxt();
    const isPublicCamouflageRequest = typeof options.isPublicCamouflageRequest === 'function'
        ? options.isPublicCamouflageRequest
        : null;

    return (req: Request, res: Response, next: NextFunction): void | Response => {
        const method = String(req.method || 'GET').toUpperCase();
        const isCamouflageSurface = isPublicCamouflageRequest ? isPublicCamouflageRequest(req) === true : false;

        if (!isCamouflageSurface) {
            res.setHeader('X-Robots-Tag', ROBOTS_HEADER_VALUE);
        }

        if (req.path === '/robots.txt' && ['GET', 'HEAD'].includes(method)) {
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.setHeader('Content-Security-Policy', STATIC_MINIMAL_CSP);
            if (isCamouflageSurface) {
                return res.type('text/plain').send('User-agent: *\nAllow: /\n');
            }
            return res.type('text/plain').send(robotsBody);
        }

        if (isCamouflageSurface) {
            return next();
        }

        const blockedBotId = getBlockedBotId(req.headers?.['user-agent']);
        if (!blockedBotId) {
            return next();
        }

        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.setHeader('Content-Security-Policy', STATIC_MINIMAL_CSP);
        res.setHeader('Vary', 'User-Agent');
        return res.status(403).type('text/plain').send(forbiddenBody);
    };
}

export default createSearchBotProtectionMiddleware;
