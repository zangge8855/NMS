import type { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import {
    CAMOUFLAGE_CONTENT,
    type ArtSpec,
    type Bilingual,
    type CamouflageArticle,
    type CamouflageSiteContent,
} from './camouflageContent.js';

/**
 * Public "camouflage" website rendered for every request outside the real
 * access path. It behaves like a small, static editorial site: home page,
 * article pages, archive, about, section listings, RSS feed, sitemap, favicon
 * and a themed 404 for everything else.
 *
 * Three distinct editorial directions (built with Taste Skill + Impeccable craft):
 * - corporate: City Weekly broadsheet (Taste `field` composition)
 * - blog:      Street Photo Notes contact-sheet journal (Taste `mosaic` composition)
 * - nginx:     Weekend City Guide broadside (Taste `horizon` composition)
 */

const DEFAULT_TEMPLATE = 'corporate';
const DEFAULT_TITLE = 'City Field Notes';
const CLASS_SUFFIX = crypto.randomBytes(5).toString('hex');
const LANGUAGE_STORAGE_KEY = 'city_lang_pref';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const FORBIDDEN_TECH_TITLE_PATTERN = /(?:edge\s+precision\s+systems|edge\s+precision|precision\s+systems|\bnms\b|\bv2ray\b|\bxray\b|\btrojan\b|\bshadowsocks\b|\bvmess\b|\bvless\b|\bclash\b|\bsing-box\b|\bgost\b|\bproxy\b|\bvpn\b|\bagent\b|\btunnel\b|\bgateway\b|\bdns\b|\bnode\b|\bserver\b|\bops\b|\bsupport\b|\bnetwork\b|\bpanel\b|\bsystem\b|\badmin\b|\bconsole\b|\bdashboard\b|\bsub\b|\bsubscription\b|\bsubscribe\b|\btoken\b|\binbound\b|\btelegram\b|\b3x-ui\b|\bx-ui\b|\baudit\b|订阅|节点|面板|代理|审计|入站|后台|运维|服务器|真实入口|访问路径)/i;

export const CAMOUFLAGE_TEMPLATE_IDS = Object.freeze(['corporate', 'nginx', 'blog'] as const);
export const CAMOUFLAGE_RESPONSE_CACHE_CONTROL = 'public, max-age=86400';
const CAMOUFLAGE_PAGE_CACHE_CONTROL = 'public, max-age=600';

// ── small utilities ─────────────────────────────────────────

function cx(names: string): string {
    return names.split(/\s+/).filter(Boolean).map((name) => `${name}-${CLASS_SUFFIX}`).join(' ');
}

function scopeCss(css: string): string {
    return css.replace(/\.@([a-zA-Z][\w-]*)/g, (_match, name) => `.${name}-${CLASS_SUFFIX}`);
}

function escapeHtml(value: unknown): string {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function hashString(value: string): number {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

function createRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffleDeterministic<T>(items: readonly T[], rand: () => number): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = out[i];
        out[i] = out[j];
        out[j] = tmp;
    }
    return out;
}

interface BiOptions {
    tag?: string;
    className?: string;
}

function bi(text: Bilingual, { tag = 'span', className = '' }: BiOptions = {}): string {
    const classAttr = className ? ` class="${cx(className)}"` : '';
    return `<${tag} data-lang="zh-CN"${classAttr}>${escapeHtml(text.zh)}</${tag}>`
        + `<${tag} data-lang="en-US"${classAttr} hidden>${escapeHtml(text.en)}</${tag}>`;
}

const t = (zh: string, en: string): Bilingual => ({ zh, en });

function formatDate(date: Date): Bilingual {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();
    const day = date.getUTCDate();
    return t(`${year}年${month + 1}月${day}日`, `${MONTHS_EN[month]} ${day}, ${year}`);
}

function formatMonth(date: Date): Bilingual {
    return t(`${date.getUTCFullYear()}年${date.getUTCMonth() + 1}月`, `${MONTHS_EN[date.getUTCMonth()]} ${date.getUTCFullYear()}`);
}

function formatPostCount(count: number): Bilingual {
    return t(`共 ${count} 篇文章`, count === 1 ? '1 post' : `${count} posts`);
}

function isoDate(date: Date): string {
    return date.toISOString().slice(0, 10);
}

export function slugify(value: string): string {
    return value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/&/g, 'and')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

// ── site model ──────────────────────────────────────────────

function normalizeTemplate(value: unknown, fallback: string = DEFAULT_TEMPLATE): string {
    const candidate = String(value || '').trim().toLowerCase();
    return (CAMOUFLAGE_TEMPLATE_IDS as readonly string[]).includes(candidate) ? candidate : fallback;
}

function normalizeTitle(value: unknown, fallback: string = DEFAULT_TITLE): string {
    const collapsed = String(value || '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!collapsed) return fallback;
    if (FORBIDDEN_TECH_TITLE_PATTERN.test(collapsed)) return DEFAULT_TITLE;
    return collapsed.slice(0, 96);
}

interface DatedArticle extends CamouflageArticle {
    date: Date;
    url: string;
    image: string;
    sectionSlug: string;
}

interface SiteModel {
    templateName: string;
    title: string;
    content: CamouflageSiteContent;
    articles: DatedArticle[];
    latest: Date;
    now: Date;
    origin: string;
    contactEmail: string;
    issueNumber: number;
    firstYear: number;
    seed: number;
}

function startOfUtcWeek(date: Date): number {
    const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    const weekday = (date.getUTCDay() + 6) % 7; // Monday = 0
    return midnight - weekday * DAY_MS;
}

function buildSiteModel(siteConfig: any, options: { origin?: string; contactEmail?: string; now?: Date } = {}): SiteModel {
    const templateName = normalizeTemplate(siteConfig?.camouflageTemplate);
    const title = normalizeTitle(siteConfig?.camouflageTitle);
    const content = CAMOUFLAGE_CONTENT[templateName];
    const now = options.now instanceof Date ? options.now : new Date();
    const seed = hashString(`${templateName}:${title}`);

    // Publish on a stable weekday/hour for this site so dates only move once a week.
    const publishWeekday = 1 + (seed % 3);
    const publishHour = 7 + (seed % 4);
    let latestMs = startOfUtcWeek(now) + publishWeekday * DAY_MS + publishHour * HOUR_MS + ((seed >>> 8) % 50) * 60_000;
    if (latestMs > now.getTime()) latestMs -= 7 * DAY_MS;

    let cursor = latestMs;
    const articles = content.articles.map((article, index) => {
        cursor -= (content.cadence[index] ?? 7) * DAY_MS;
        return {
            ...article,
            date: new Date(cursor),
            url: `${content.articleBase}/${article.slug}`,
            image: `/media/${article.slug}.svg`,
            sectionSlug: slugify(article.section.en),
        };
    });
    const latest = articles[0]?.date || new Date(latestMs);
    const issueEpoch = Date.UTC(2018, 2, 5);

    return {
        templateName,
        title,
        content,
        articles,
        latest,
        now,
        origin: options.origin || '',
        contactEmail: options.contactEmail || '',
        issueNumber: Math.max(1, Math.floor((latest.getTime() - issueEpoch) / (7 * DAY_MS)) - (seed % 90)),
        firstYear: latest.getUTCFullYear() - (3 + (seed % 5)),
        seed,
    };
}

// ── artwork (layered editorial illustrations with atmospheric depth) ───────

const ART_CACHE = new Map<string, string>();

function createArtworkSvg(art: ArtSpec, seedKey: string): string {
    const cacheKey = `${seedKey}:${art.variant}:${art.palette.join(',')}`;
    const cached = ART_CACHE.get(cacheKey);
    if (cached) return cached;

    const rand = createRandom(hashString(seedKey));
    const between = (min: number, max: number) => Math.round(min + rand() * (max - min));
    const [a, b, c, d] = art.palette;
    const W = 1600;
    const H = 1000;
    const shapes: string[] = [];
    let background = `<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${d}"/><stop offset="0.52" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;

    switch (art.variant) {
        case 'dusk': {
            const sunX = between(960, 1260);
            const sunY = between(240, 340);
            // Sky glow and crisp low sun disc
            shapes.push(`<circle cx="${sunX}" cy="${sunY}" r="360" fill="${d}" opacity="0.48" filter="url(#haze)"/>`);
            shapes.push(`<circle cx="${sunX}" cy="${sunY}" r="92" fill="${d}" opacity="0.96"/>`);
            // Horizon mist band
            shapes.push(`<rect x="0" y="540" width="${W}" height="140" fill="${d}" opacity="0.22" filter="url(#soft)"/>`);
            // Four stepped ridge/roofline planes (atmospheric depth: far pale -> near sharp)
            const ridges: Array<[number, string, number, string]> = [
                [580, a, 0.72, 'url(#fine)'],
                [660, b, 0.84, ''],
                [760, c, 0.92, ''],
                [850, c, 1, ''],
            ];
            for (const [base, color, opacity, filter] of ridges) {
                const p1 = base - between(18, 72);
                const p2 = base + between(-28, 36);
                const p3 = base - between(12, 58);
                shapes.push(`<path d="M0 ${base} C ${W * 0.22} ${p1}, ${W * 0.4} ${p2}, ${W * 0.58} ${base - 14} S ${W * 0.84} ${p3}, ${W} ${base + 8} V ${H} H 0 Z" fill="${color}" opacity="${opacity}"${filter ? ` filter="${filter}"` : ''}/>`);
            }
            // Quiet reflective water band
            shapes.push(`<rect x="${sunX - 180}" y="868" width="360" height="4" rx="2" fill="${d}" opacity="0.55"/>`);
            shapes.push(`<rect x="${sunX - 110}" y="886" width="220" height="3" rx="2" fill="${d}" opacity="0.35"/>`);
            break;
        }
        case 'window': {
            background = `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c}"/><stop offset="0.65" stop-color="${b}"/><stop offset="1" stop-color="${c}"/></linearGradient>`;
            const wx = between(300, 480);
            const wy = between(96, 138);
            const ww = between(540, 620);
            const wh = between(500, 560);
            // Architectural wall shadow + recessed reveal
            shapes.push(`<rect x="${wx - 22}" y="${wy - 18}" width="${ww + 44}" height="${wh + 36}" fill="${c}" opacity="0.45"/>`);
            // Sunlit window aperture
            shapes.push(`<rect x="${wx}" y="${wy}" width="${ww}" height="${wh}" fill="${d}"/>`);
            // Subtle exterior sky-to-foliage horizon inside window
            shapes.push(`<rect x="${wx}" y="${wy + Math.round(wh * 0.62)}" width="${ww}" height="${Math.round(wh * 0.38)}" fill="${a}" opacity="0.58"/>`);
            // Crisp mullion bars + sunlit edge highlight
            shapes.push(`<rect x="${wx + Math.round(ww * 0.5) - 9}" y="${wy}" width="18" height="${wh}" fill="${c}"/>`);
            shapes.push(`<rect x="${wx + Math.round(ww * 0.5) + 9}" y="${wy}" width="3" height="${wh}" fill="${d}" opacity="0.5"/>`);
            shapes.push(`<rect x="${wx}" y="${wy + Math.round(wh * 0.44)}" width="${ww}" height="16" fill="${c}"/>`);
            // Cast diagonal daylight onto table/floor
            shapes.push(`<polygon points="${wx},${wy + wh + 26} ${wx + ww},${wy + wh + 26} ${wx + ww + 280},${H} ${wx + 180},${H}" fill="${d}" opacity="0.28"/>`);
            // Sill ledge with contact shadow
            shapes.push(`<rect x="0" y="${wy + wh + 18}" width="${W}" height="18" fill="${c}" opacity="0.82"/>`);
            shapes.push(`<rect x="0" y="${wy + wh + 14}" width="${W}" height="4" fill="${d}" opacity="0.32"/>`);
            // Ceramic vessel silhouette on sill for scale
            const vx = wx + ww + 120;
            const vy = wy + wh + 16;
            shapes.push(`<ellipse cx="${vx + 22}" cy="${vy + 6}" rx="68" ry="12" fill="#000" opacity="0.22" filter="url(#fine)"/>`);
            shapes.push(`<path d="M${vx - 44} ${vy} C ${vx - 54} ${vy - 70}, ${vx - 34} ${vy - 125}, ${vx - 20} ${vy - 150} H ${vx + 20} C ${vx + 34} ${vy - 125}, ${vx + 54} ${vy - 70}, ${vx + 44} ${vy} Z" fill="${b}"/>`);
            shapes.push(`<path d="M${vx - 32} ${vy - 18} C ${vx - 38} ${vy - 70}, ${vx - 26} ${vy - 118}, ${vx - 16} ${vy - 142}" stroke="${d}" stroke-width="5" fill="none" opacity="0.45"/>`);
            break;
        }
        case 'street': {
            background = `<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${d}"/><stop offset="0.52" stop-color="${a}"/><stop offset="1" stop-color="${c}"/></linearGradient>`;
            // Distant soft skyline
            let bx = -20;
            while (bx < W) {
                const bw = between(120, 240);
                const bt = between(220, 440);
                shapes.push(`<rect x="${bx}" y="${bt}" width="${bw}" height="${680 - bt}" fill="${b}" opacity="0.48"/>`);
                bx += bw + between(8, 28);
            }
            // Foreground crisp facades with warm lit windows
            let fx = -30;
            while (fx < W) {
                const fw = between(170, 300);
                const ft = between(160, 400);
                const fc = rand() > 0.45 ? c : b;
                shapes.push(`<rect x="${fx}" y="${ft}" width="${fw}" height="${690 - ft}" fill="${fc}" opacity="0.92"/>`);
                shapes.push(`<rect x="${fx}" y="${ft}" width="5" height="${690 - ft}" fill="${d}" opacity="0.16"/>`);
                // Crisp window grid on facade
                for (let wy = ft + 44; wy < 620; wy += 56) {
                    for (let wx = fx + 26; wx < fx + fw - 38; wx += 48) {
                        if (rand() > 0.52) {
                            shapes.push(`<rect x="${wx}" y="${wy}" width="22" height="30" fill="${d}" opacity="${(0.22 + rand() * 0.55).toFixed(2)}"/>`);
                        }
                    }
                }
                fx += fw + between(14, 42);
            }
            // Wet street plane + reflected light streaks
            shapes.push(`<rect x="0" y="688" width="${W}" height="312" fill="${c}" opacity="0.94"/>`);
            shapes.push(`<line x1="0" y1="690" x2="${W}" y2="690" stroke="${d}" stroke-width="2" opacity="0.35"/>`);
            for (let i = 0; i < 12; i += 1) {
                const rx = between(60, W - 140);
                const rw = between(30, 110);
                const ry = between(715, 930);
                shapes.push(`<rect x="${rx}" y="${ry}" width="${rw}" height="6" rx="3" fill="${d}" opacity="${(0.14 + rand() * 0.28).toFixed(2)}" filter="url(#fine)"/>`);
            }
            break;
        }
        case 'still': {
            background = `<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${d}"/><stop offset="0.64" stop-color="${a}"/><stop offset="1" stop-color="${a}"/></linearGradient>`;
            // Table plane + crisp edge
            shapes.push(`<rect x="0" y="636" width="${W}" height="${H - 636}" fill="${a}"/>`);
            shapes.push(`<rect x="0" y="634" width="${W}" height="4" fill="${c}" opacity="0.22"/>`);
            // Soft directional morning light from upper-left
            shapes.push(`<circle cx="220" cy="110" r="480" fill="#fff" opacity="0.32" filter="url(#haze)"/>`);
            const x1 = between(340, 440);
            const x2 = between(760, 880);
            const x3 = between(1120, 1230);
            // Contact & cast shadows (upper-left light -> lower-right shadow)
            shapes.push(`<ellipse cx="${x1 + 56}" cy="708" rx="185" ry="28" fill="#000" opacity="0.2" filter="url(#mid)"/>`);
            shapes.push(`<ellipse cx="${x2 + 44}" cy="706" rx="120" ry="22" fill="#000" opacity="0.18" filter="url(#mid)"/>`);
            shapes.push(`<ellipse cx="${x3 + 36}" cy="704" rx="92" ry="18" fill="#000" opacity="0.16" filter="url(#mid)"/>`);
            // Ceramic bowl
            shapes.push(`<path d="M${x1 - 155} 588 A 155 128 0 0 0 ${x1 + 155} 588 Z" fill="${c}"/>`);
            shapes.push(`<ellipse cx="${x1}" cy="588" rx="155" ry="24" fill="${d}" opacity="0.72"/>`);
            shapes.push(`<ellipse cx="${x1}" cy="590" rx="134" ry="16" fill="${b}" opacity="0.36"/>`);
            // Tall stoneware pitcher
            shapes.push(`<path d="M${x2 - 86} 700 L${x2 - 70} 446 C ${x2 - 66} 418, ${x2 - 36} 404, ${x2} 404 C ${x2 + 36} 404, ${x2 + 66} 418, ${x2 + 70} 446 L${x2 + 86} 700 Z" fill="${b}"/>`);
            shapes.push(`<path d="M${x2 - 54} 454 L${x2 - 64} 676" stroke="${d}" stroke-width="10" stroke-linecap="round" opacity="0.34"/>`);
            // Citrus fruit accent
            shapes.push(`<circle cx="${x3}" cy="628" r="76" fill="${d}"/>`);
            shapes.push(`<circle cx="${x3}" cy="628" r="76" fill="${c}" opacity="0.22"/>`);
            shapes.push(`<circle cx="${x3 - 26}" cy="602" r="20" fill="#fff" opacity="0.38" filter="url(#fine)"/>`);
            break;
        }
        case 'garden': {
            background = `<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${d}"/><stop offset="0.58" stop-color="${a}"/><stop offset="1" stop-color="${c}"/></linearGradient>`;
            shapes.push(`<circle cx="${between(640, 1080)}" cy="${between(170, 290)}" r="380" fill="${d}" opacity="0.58" filter="url(#haze)"/>`);
            // Layered botanical canopy arches (back -> front)
            for (let i = 0; i < 16; i += 1) {
                const side = i % 2 === 0 ? between(-60, 520) : between(1080, 1660);
                const cyPos = between(-40, 620);
                const rad = between(90, 220);
                shapes.push(`<circle cx="${side}" cy="${cyPos}" r="${rad}" fill="${i % 3 === 0 ? b : c}" opacity="${(0.32 + (i / 16) * 0.56).toFixed(2)}" filter="url(#fine)"/>`);
            }
            // Quiet path + stone bench silhouette
            shapes.push(`<path d="M0 780 Q ${W * 0.5} 730 ${W} 790 V ${H} H 0 Z" fill="${c}" opacity="0.88"/>`);
            shapes.push(`<path d="M${W * 0.36} ${H} Q ${W * 0.48} 820 ${W * 0.56} 758 L${W * 0.61} 758 Q ${W * 0.58} 840 ${W * 0.68} ${H} Z" fill="${d}" opacity="0.45"/>`);
            break;
        }
        case 'night':
        default: {
            background = `<radialGradient id="bg" cx="0.5" cy="0.42" r="0.78"><stop offset="0" stop-color="${c}"/><stop offset="1" stop-color="${a}"/></radialGradient>`;
            // Warm architectural gallery pools of light
            const beamXs = [between(320, 440), between(740, 860), between(1140, 1280)];
            for (const bx of beamXs) {
                shapes.push(`<polygon points="${bx - 36},0 ${bx + 36},0 ${bx + 240},760 ${bx - 240},760" fill="${b}" opacity="0.16" filter="url(#soft)"/>`);
                shapes.push(`<rect x="${bx - 88}" y="220" width="176" height="248" fill="${d}" opacity="0.14"/>`);
                shapes.push(`<rect x="${bx - 76}" y="232" width="152" height="224" fill="${b}" opacity="0.34"/>`);
                shapes.push(`<circle cx="${bx}" cy="84" r="14" fill="${d}" opacity="0.88" filter="url(#fine)"/>`);
            }
            // Timber gallery floor + soft reflections
            shapes.push(`<rect x="0" y="754" width="${W}" height="246" fill="${a}" opacity="0.92"/>`);
            shapes.push(`<line x1="0" y1="754" x2="${W}" y2="754" stroke="${d}" stroke-width="2" opacity="0.22"/>`);
            break;
        }
    }

    const svg = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice">`,
        '<defs>',
        background,
        '<filter id="fine" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="2.5"/></filter>',
        '<filter id="mid" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="10"/></filter>',
        '<filter id="soft" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="28"/></filter>',
        '<filter id="haze" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="82"/></filter>',
        `<filter id="grain"><feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed="${hashString(seedKey) % 997}" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/><feComponentTransfer><feFuncA type="table" tableValues="0 0.08"/></feComponentTransfer></filter>`,
        '<radialGradient id="vignette" cx="0.5" cy="0.5" r="0.78"><stop offset="0.6" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.24"/></radialGradient>',
        '</defs>',
        `<rect width="${W}" height="${H}" fill="url(#bg)"/>`,
        ...shapes,
        `<rect width="${W}" height="${H}" fill="url(#vignette)"/>`,
        `<rect width="${W}" height="${H}" filter="url(#grain)"/>`,
        '</svg>',
    ].join('');

    ART_CACHE.set(cacheKey, svg);
    return svg;
}

const THEME_COLORS: Record<string, { light: string; dark: string; mark: string; markInk: string }> = {
    corporate: { light: '#f6f7f5', dark: '#111316', mark: '#9b2c22', markInk: '#fbfbfa' },
    blog: { light: '#f8f9f8', dark: '#101214', mark: '#181b1f', markInk: '#f8f9f8' },
    nginx: { light: '#f5f7f6', dark: '#0e1411', mark: '#1f5c3f', markInk: '#f5f7f6' },
};

function createFaviconSvg(templateName: string, title: string): string {
    const colors = THEME_COLORS[templateName] || THEME_COLORS.corporate;
    const letter = escapeHtml((title.match(/[A-Za-z0-9一-鿿]/)?.[0] || 'C').toUpperCase());
    const font = templateName === 'corporate' ? 'Georgia, \'Times New Roman\', serif' : '-apple-system, \'Segoe UI\', Arial, sans-serif';
    const radius = templateName === 'blog' ? 32 : 14;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="${radius}" fill="${colors.mark}"/><text x="32" y="44" text-anchor="middle" font-family="${font}" font-size="36" font-weight="700" fill="${colors.markInk}">${letter}</text></svg>`;
}

// ── styles ──────────────────────────────────────────────────

const BASE_CSS = `
:root { color-scheme: light dark; --image-scrim: linear-gradient(180deg, transparent 62%, rgba(0, 0, 0, 0.08)); --radius: 4px; --max: 1160px;
  --font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
  --font-serif: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", serif;
  --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; scroll-behavior: smooth; }
body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; background: var(--bg); color: var(--ink); font: 16px/1.7 var(--font-body); -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; }
[data-lang][hidden] { display: none !important; }
a { color: inherit; text-decoration: none; transition: color 0.16s cubic-bezier(0.22, 1, 0.36, 1); }
a:hover { color: var(--accent); }
a:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 3px; }
img { display: block; max-width: 100%; height: auto; }
h1, h2, h3, h4 { margin: 0; font-family: var(--font-display); color: var(--ink); font-weight: 700; line-height: 1.22; letter-spacing: -0.015em; text-wrap: balance; }
p { margin: 0; text-wrap: pretty; }
.@skip { position: absolute; left: 16px; top: -64px; z-index: 40; padding: 10px 16px; border-radius: 6px; background: var(--ink); color: var(--bg); font: 600 14px/1 var(--font-ui); }
.@skip:focus { top: 16px; }
.@sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.@main { flex: 1; padding-bottom: 80px; }
.@wrap { width: min(100% - 40px, var(--max)); margin-inline: auto; }
.@lang { display: inline-flex; flex: none; gap: 2px; padding: 2px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); }
.@lang button { appearance: none; border: 0; background: transparent; color: var(--muted); font: 500 12.5px/1 var(--font-ui); min-height: 28px; padding: 6px 11px; border-radius: 999px; cursor: pointer; transition: background-color 0.16s ease, color 0.16s ease; }
.@lang button:hover { color: var(--ink); }
.@lang button[aria-pressed="true"] { background: var(--ink); color: var(--bg); }
.@media { position: relative; display: block; overflow: hidden; border-radius: var(--radius); background: var(--line); }
.@media img { width: 100%; aspect-ratio: 16 / 10; object-fit: cover; transition: transform 0.55s cubic-bezier(0.22, 1, 0.36, 1); }
.@media::after { content: ""; position: absolute; inset: 0; background: var(--image-scrim); pointer-events: none; }
a.@media:hover img { transform: scale(1.024); }
.@section-link { font-weight: 600; color: var(--accent); }
.@byline { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 0; font: 13.5px/1.6 var(--font-ui); color: var(--muted); }
.@byline > span + span::before { content: "·"; margin: 0 8px; opacity: 0.55; }
.@dek { color: var(--muted); }
.@section-title { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; margin: 0 0 24px; padding-bottom: 12px; border-bottom: 1px solid var(--ink); font: 650 14px/1.3 var(--font-ui); letter-spacing: 0.01em; }
.@section-title a { display: inline-flex; align-items: center; min-height: 28px; font-weight: 500; font-size: 13.5px; color: var(--muted); }
.@section-title a:hover { color: var(--accent); }
.@rows { list-style: none; margin: 0; padding: 0; }
.@rows li { display: grid; grid-template-columns: 112px 1fr auto; gap: 18px; align-items: baseline; padding: 15px 0; border-bottom: 1px solid var(--line); }
.@rows time { font: 13px/1.4 var(--font-ui); color: var(--muted); font-variant-numeric: tabular-nums; }
.@rows a { font-family: var(--font-display); font-size: 18px; font-weight: 600; }
.@rows .@tag { font: 13px/1.4 var(--font-ui); color: var(--muted); }
.@article { max-width: 760px; margin-top: 52px; }
.@article-head { margin-bottom: 32px; }
.@article-title { font-size: clamp(32px, 4.8vw, 48px); line-height: 1.14; margin-bottom: 16px; }
.@article .@dek { font-size: 19px; line-height: 1.62; margin-bottom: 18px; }
.@figure { margin: 0 0 40px; }
.@figure .@media img { aspect-ratio: 16 / 10; }
.@figure figcaption { margin-top: 10px; font: 13.5px/1.6 var(--font-ui); color: var(--muted); }
.@prose { font-family: var(--font-prose, var(--font-body)); font-size: 18px; line-height: 1.85; max-width: 66ch; }
.@prose p + p { margin-top: 1.25em; }
.@facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1px; margin: 0 0 36px; border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; background: var(--line); }
.@facts div { padding: 14px 16px; background: var(--surface); }
.@facts dt { font: 600 12px/1.35 var(--font-ui); color: var(--muted); margin-bottom: 4px; }
.@facts dd { margin: 0; font: 600 15px/1.5 var(--font-ui); }
.@tags { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 36px; padding-top: 18px; border-top: 1px solid var(--line); font: 13.5px/1.5 var(--font-ui); color: var(--muted); }
.@pager { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-top: 44px; padding-top: 24px; border-top: 1px solid var(--line); }
.@pager a { display: block; padding: 6px 0; }
.@pager small { display: block; margin-bottom: 4px; font: 13px/1.4 var(--font-ui); color: var(--muted); }
.@pager strong { font-family: var(--font-display); font-size: 17px; line-height: 1.4; }
.@pager .@next { text-align: right; }
.@related { margin-top: 72px; }
.@cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 32px; }
.@card h3 { font-size: 20px; line-height: 1.35; margin: 14px 0 8px; }
.@card .@dek { font-size: 15px; line-height: 1.62; margin-bottom: 10px; }
.@page-head { margin: 52px auto 36px; max-width: 760px; }
.@page-head h1 { font-size: clamp(30px, 4.5vw, 42px); margin-bottom: 12px; }
.@page-head p { color: var(--muted); font-size: 17px; }
.@narrow { max-width: 760px; }
.@archive-month { margin-top: 40px; }
.@archive-month h2 { font: 600 15px/1.35 var(--font-ui); color: var(--muted); margin-bottom: 6px; }
.@missing { max-width: 640px; margin: 88px auto 64px; text-align: center; }
.@missing h1 { font-size: clamp(30px, 5vw, 44px); margin-bottom: 14px; }
.@missing p { color: var(--muted); font-size: 17px; }
.@missing .@code { font: 600 13px/1.4 var(--font-mono); letter-spacing: 0.2em; color: var(--accent); margin-bottom: 14px; }
.@actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 12px; margin-top: 28px; }
.@button { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 22px; border-radius: 999px; border: 1px solid var(--ink); font: 600 14px/1 var(--font-ui); transition: background-color 0.16s ease, color 0.16s ease, transform 0.16s ease; }
.@button-solid { background: var(--ink); color: var(--bg); }
.@button-solid:hover { color: var(--bg); opacity: 0.88; }
.@foot { margin-top: auto; border-top: 1px solid var(--line); padding: 40px 0 48px; font: 14px/1.7 var(--font-ui); color: var(--muted); }
.@foot-inner { display: grid; grid-template-columns: 1.4fr 1fr; gap: 24px 48px; }
.@foot strong { display: block; color: var(--ink); font-family: var(--font-display); font-size: 18px; margin-bottom: 6px; }
.@foot nav { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px 22px; align-self: start; }
.@foot nav a { display: inline-flex; align-items: center; min-height: 32px; }
.@fine { grid-column: 1 / -1; padding-top: 20px; border-top: 1px solid var(--line); font-size: 13px; text-wrap: pretty; }
.@fine-contact { white-space: nowrap; }
[aria-current="page"] { color: var(--ink); font-weight: 700; text-decoration: underline; text-underline-offset: 6px; text-decoration-thickness: 1.5px; }
@media (max-width: 860px) {
  .@cards { grid-template-columns: 1fr 1fr; gap: 28px 20px; }
  .@foot-inner { grid-template-columns: 1fr; }
  .@foot nav { justify-content: flex-start; }
}
@media (max-width: 768px) {
  .@lang button { display: inline-flex; align-items: center; min-height: 36px; padding: 8px 12px; }
}
@media (max-width: 600px) {
  .@cards { grid-template-columns: 1fr; }
  .@rows li { grid-template-columns: 1fr; gap: 4px; }
  .@rows .@tag { display: none; }
  .@facts { grid-template-columns: 1fr; }
  .@pager { grid-template-columns: 1fr; }
  .@pager .@next { text-align: left; }
  .@article { margin-top: 32px; }
  .@prose { font-size: 17px; }
  .@fine-contact { white-space: normal; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }
  a.@media:hover img { transform: none; }
}
`;

const THEME_CSS: Record<string, string> = {
    corporate: `
:root { --bg: #f6f7f5; --surface: #ffffff; --ink: #17181b; --muted: #525760; --line: rgba(23, 24, 27, 0.13); --accent: #9b2c22;
  --font-body: var(--font-serif); --font-display: var(--font-serif); --font-prose: var(--font-serif); --radius: 2px; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #111316; --surface: #181b20; --ink: #eef0f3; --muted: #98a1ac; --line: rgba(238, 240, 243, 0.14); --accent: #e57a67;
    --image-scrim: linear-gradient(180deg, rgba(0, 0, 0, 0.04), rgba(0, 0, 0, 0.18)); }
}
.@mast-top { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 0; border-bottom: 1px solid var(--line); font: 13px/1.4 var(--font-ui); color: var(--muted); }
.@mast-brand { padding: 30px 0 24px; text-align: center; }
.@brand { display: inline-block; font-family: var(--font-serif); font-size: clamp(36px, 6.2vw, 68px); font-weight: 700; letter-spacing: -0.025em; line-height: 1.04; }
.@tagline { margin-top: 10px; color: var(--muted); font: 15.5px/1.55 var(--font-body); }
html[lang="en-US"] .@tagline { font-style: italic; }
.@nav { display: flex; justify-content: center; flex-wrap: wrap; gap: 4px 28px; padding: 10px 0; border-top: 3px double var(--ink); border-bottom: 1px solid var(--ink); font: 600 14px/1.4 var(--font-ui); }
.@nav a { display: inline-flex; align-items: center; min-height: 32px; }
/* Taste 'field' asymmetric broadsheet lead: text column + anchored index opposite primary plate */
.@field { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); gap: 36px 44px; align-items: stretch; padding: 44px 0; border-bottom: 1px solid var(--line); }
.@field-copy { display: flex; flex-direction: column; justify-content: space-between; gap: 28px; min-width: 0; }
.@field-copy > div:first-child { margin-top: -10px; }
.@lead-title { font-size: clamp(32px, 4.2vw, 48px); line-height: 1.12; margin-bottom: 16px; }
.@field .@dek { font-size: 18px; line-height: 1.62; margin-bottom: 18px; }
.@field-index { border-top: 1px solid var(--line); padding-top: 16px; }
.@field-index-label { font: 600 12.5px/1.3 var(--font-ui); color: var(--muted); margin-bottom: 10px; }
.@field-index ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.@field-index li { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; font-size: 15px; }
.@field-index li a { font-weight: 600; }
.@field-index li span { font: 12.5px/1.4 var(--font-ui); color: var(--muted); white-space: nowrap; }
.@field-plate { display: flex; flex-direction: column; justify-content: flex-start; }
.@field-plate .@media img { aspect-ratio: 16 / 10; }
.@field-caption { margin-top: 10px; font: 13px/1.55 var(--font-ui); color: var(--muted); }
/* Asymmetric 2-over-1 editorial spread (breaks equal 3-card grid monotony) */
.@spread { padding: 44px 0; border-bottom: 1px solid var(--line); }
.@spread-grid { display: grid; grid-template-columns: minmax(0, 7fr) minmax(0, 5fr); gap: 36px; align-items: start; }
.@spread-feature h3 { font-size: clamp(24px, 2.8vw, 30px); line-height: 1.25; margin: 16px 0 10px; }
.@spread-feature .@dek { font-size: 16px; line-height: 1.65; margin-bottom: 12px; }
.@spread-stack { display: flex; flex-direction: column; gap: 24px; }
.@spread-item { display: grid; grid-template-columns: 164px minmax(0, 1fr); gap: 18px; align-items: start; padding-bottom: 24px; border-bottom: 1px solid var(--line); }
.@spread-item:last-child { padding-bottom: 0; border-bottom: 0; }
.@spread-item h3 { font-size: 19px; line-height: 1.32; margin-bottom: 8px; }
.@spread-item .@dek { font-size: 14.5px; line-height: 1.58; margin-bottom: 8px; }
.@split { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); gap: 56px; padding-top: 44px; }
.@stream article { display: grid; grid-template-columns: 220px 1fr; gap: 24px; padding: 22px 0; border-bottom: 1px solid var(--line); }
.@stream article:first-of-type { padding-top: 0; }
.@stream h3 { font-size: 22px; margin-bottom: 8px; }
.@stream .@dek { font-size: 15.5px; margin-bottom: 10px; }
.@picks { list-style: none; margin: 0; padding: 0; counter-reset: pick; }
.@picks li { counter-increment: pick; display: grid; grid-template-columns: 32px 1fr; gap: 10px; padding: 14px 0; border-bottom: 1px solid var(--line); }
.@picks li::before { content: counter(pick); font: 700 22px/1.1 var(--font-serif); color: var(--accent); font-variant-numeric: tabular-nums; }
.@picks a { font-weight: 600; font-size: 17px; line-height: 1.4; display: inline-block; margin-bottom: 4px; }
.@note { margin-top: 32px; padding: 22px; background: var(--surface); border: 1px solid var(--line); }
.@note strong { display: block; font-size: 16px; }
.@note p { font-size: 15px; color: var(--muted); margin: 8px 0 14px; }
.@note a { display: inline-flex; align-items: center; min-height: 32px; font: 600 13.5px/1 var(--font-ui); color: var(--accent); }
@media (max-width: 900px) {
  .@field, .@spread-grid, .@split { grid-template-columns: 1fr; gap: 28px; }
  .@field-plate { order: -1; }
  .@stream article { grid-template-columns: 160px 1fr; gap: 16px; }
}
@media (max-width: 600px) {
  .@mast-top > span { font-size: 12px; }
  .@nav { justify-content: flex-start; overflow-x: auto; flex-wrap: nowrap; white-space: nowrap; gap: 20px; scrollbar-width: none; }
  .@nav a { min-height: 40px; }
  .@spread-item, .@stream article { grid-template-columns: 1fr; gap: 14px; }
}
`,
    blog: `
:root { --bg: #f8f9f8; --surface: #ffffff; --ink: #181b1f; --muted: #59636e; --line: #e2e5e3; --accent: #1d5d51; --max: 960px; --radius: 4px;
  --font-body: var(--font-ui); --font-display: var(--font-ui); --font-prose: var(--font-ui); }
@media (prefers-color-scheme: dark) {
  :root { --bg: #101214; --surface: #171a1d; --ink: #e8ecea; --muted: #9aa3a0; --line: #252a2d; --accent: #74c2b1;
    --image-scrim: linear-gradient(180deg, rgba(0, 0, 0, 0.02), rgba(0, 0, 0, 0.16)); }
}
.@bar { display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 24px 0; border-bottom: 1px solid var(--line); }
.@brand { display: inline-flex; align-items: baseline; gap: 10px; }
.@brand strong { font-size: 18px; font-weight: 720; letter-spacing: -0.02em; line-height: 1.2; }
.@brand small { font-size: 13px; color: var(--muted); }
.@bar-end { display: flex; align-items: center; gap: 22px; }
.@nav { display: flex; align-items: center; gap: 20px; font-size: 14px; color: var(--muted); }
.@nav a { display: inline-flex; align-items: center; min-height: 32px; }
.@nav a:hover { color: var(--ink); }
/* Taste 'mosaic' contact-sheet opening: two offset film frames bridged by the display statement */
.@mosaic { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 5fr) minmax(0, 3fr); gap: 24px 28px; padding: 40px 0 48px; align-items: center; }
.@mosaic-top { grid-column: 1 / 3; }
.@mosaic-meta { grid-column: 3 / 4; align-self: end; font: 13.5px/1.6 var(--font-ui); color: var(--muted); }
.@mosaic-meta strong { display: block; color: var(--ink); font-size: 15px; margin-bottom: 4px; }
.@mosaic-title { grid-column: 1 / -1; font-size: clamp(28px, 4vw, 44px); font-weight: 680; line-height: 1.22; letter-spacing: -0.025em; max-width: 24ch; padding: 8px 0; }
.@mosaic-context { grid-column: 1 / 2; align-self: start; font-size: 15px; color: var(--muted); line-height: 1.65; }
.@mosaic-context a { display: inline-flex; align-items: center; min-height: 32px; margin-top: 10px; font-weight: 600; color: var(--accent); }
.@mosaic-bottom { grid-column: 2 / 4; }
.@posts { margin-top: 8px; }
.@post { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 36px; align-items: center; padding: 30px 0; border-top: 1px solid var(--line); }
.@post h3 { font-size: 24px; font-weight: 660; margin-bottom: 10px; }
.@post .@dek { font-size: 16px; margin-bottom: 12px; }
.@post .@meta { font: 13px/1.5 var(--font-ui); color: var(--muted); font-variant-numeric: tabular-nums; }
.@article-title { font-weight: 700; letter-spacing: -0.02em; }
@media (max-width: 720px) {
  .@bar { flex-wrap: wrap; padding: 18px 0; gap: 14px; }
  .@bar-end { width: 100%; justify-content: space-between; padding-top: 10px; border-top: 1px solid var(--line); }
  .@nav { gap: 16px; }
  .@nav a { min-height: 36px; }
  .@mosaic { grid-template-columns: 1fr; gap: 18px; padding: 28px 0 36px; }
  .@mosaic-top { grid-column: auto; margin-right: 10vw; }
  .@mosaic-meta, .@mosaic-title, .@mosaic-context { grid-column: auto; }
  .@mosaic-title { font-size: 23px; max-width: none; }
  .@mosaic-bottom { grid-column: auto; margin-left: 14vw; }
  .@post { grid-template-columns: 1fr; gap: 16px; }
  .@post .@media { order: -1; }
}
`,
    nginx: `
:root { --bg: #f5f7f6; --surface: #ffffff; --ink: #132019; --muted: #4e5e54; --line: rgba(19, 32, 25, 0.12); --accent: #1f5c3f; --accent-soft: #e2efe7; --warm: #9b4312; --radius: 8px;
  --font-body: var(--font-ui); --font-display: var(--font-ui); --font-prose: var(--font-ui); }
@media (prefers-color-scheme: dark) {
  :root { --bg: #0e1411; --surface: #151e19; --ink: #e6efe9; --muted: #99aea2; --line: rgba(230, 239, 233, 0.13); --accent: #7ec49f; --accent-soft: rgba(126, 196, 159, 0.14); --warm: #ea9a64;
    --image-scrim: linear-gradient(180deg, rgba(0, 0, 0, 0.02), rgba(0, 0, 0, 0.2)); }
}
.@bar { position: sticky; top: 0; z-index: 5; background: var(--bg); border-bottom: 1px solid var(--line); }
.@bar-inner { display: flex; align-items: center; gap: 28px; min-height: 64px; }
/* Flush wordmark aligns cleanly to 0px against the page H1 left edge */
.@brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 760; font-size: 17px; letter-spacing: -0.015em; white-space: nowrap; }
.@brand-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--accent); flex: none; }
.@nav { display: flex; align-items: center; gap: 20px; font-size: 14px; color: var(--muted); margin-right: auto; }
.@nav a { display: inline-flex; align-items: center; min-height: 36px; white-space: nowrap; }
.@nav a:hover { color: var(--ink); }
/* Taste 'horizon' editorial opening: monumental weekend dates opposite lead weekend photograph */
.@horizon { padding: 48px 0 44px; border-bottom: 1px solid var(--line); }
.@horizon-grid { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); gap: 36px 44px; align-items: end; }
.@horizon-copy { display: flex; flex-direction: column; gap: 16px; align-items: flex-start; }
.@horizon-copy h1 { font-size: clamp(38px, 5.4vw, 62px); line-height: 1.04; letter-spacing: -0.03em; }
.@horizon-copy p { font-size: 17px; color: var(--muted); max-width: 44ch; line-height: 1.62; }
.@horizon-edition { font: 500 13.5px/1.4 var(--font-ui); color: var(--muted); }
.@ts-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 22px; margin-top: 6px; border-radius: 999px; background: var(--accent); color: #ffffff; font: 600 14.5px/1 var(--font-ui); transition: opacity 0.16s ease, transform 0.16s ease; }
.@ts-btn:hover { color: #ffffff; opacity: 0.9; transform: translateY(-1px); }
@media (prefers-color-scheme: dark) {
  .@ts-btn { color: #0b1610; }
  .@ts-btn:hover { color: #0b1610; }
}
.@horizon-lead { display: flex; flex-direction: column; gap: 12px; }
.@horizon-caption { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 6px 14px; font: 13.5px/1.5 var(--font-ui); color: var(--muted); }
.@horizon-caption a { font-size: 16px; font-weight: 680; color: var(--ink); }
.@horizon-facts { display: flex; flex-wrap: wrap; gap: 4px 16px; font: 13px/1.5 var(--font-ui); color: var(--muted); padding-top: 8px; border-top: 1px solid var(--line); }
.@horizon-facts span strong { color: var(--ink); font-weight: 600; margin-inline-start: 6px; }
.@events-wrap { margin-top: 44px; }
.@events { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 24px; }
.@event { display: grid; grid-template-columns: minmax(0, 1fr); background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; transition: border-color 0.18s ease, transform 0.18s ease; }
.@event:hover { border-color: var(--accent); transform: translateY(-2px); }
.@event .@media { border-radius: 0; }
.@event-body { display: flex; flex-direction: column; gap: 10px; padding: 20px 22px 22px; }
.@event h3 { font-size: 21px; line-height: 1.3; }
.@event .@dek { font-size: 15px; line-height: 1.6; }
.@event dl { display: grid; grid-template-columns: auto 1fr; gap: 6px 14px; margin: auto 0 0; padding-top: 14px; border-top: 1px solid var(--line); font-size: 13.5px; }
.@event dt { color: var(--muted); }
.@event dd { margin: 0; font-weight: 600; }
.@event dd a { color: var(--warm); }
.@feature { display: grid; grid-template-columns: minmax(0, 6fr) minmax(0, 5fr); gap: 40px; align-items: center; }
.@feature h3 { font-size: clamp(24px, 3vw, 32px); margin: 0 0 12px; }
.@feature .@dek { font-size: 17px; margin-bottom: 14px; }
.@block { margin-top: 56px; }
.@section-title { border-bottom-color: var(--line); }
.@facts { border-radius: var(--radius); }
.@section-link { color: var(--warm); }
@media (max-width: 860px) {
  .@horizon-grid, .@feature { grid-template-columns: 1fr; gap: 24px; }
  .@events { grid-template-columns: 1fr; gap: 20px; }
}
@media (max-width: 720px) {
  .@bar-inner { flex-wrap: wrap; gap: 0; padding-top: 10px; min-height: 56px; justify-content: space-between; }
  .@nav { order: 3; width: 100%; margin: 10px 0 0; padding: 6px 0; border-top: 1px solid var(--line); overflow-x: auto; flex-wrap: nowrap; scrollbar-width: none; gap: 18px; }
  .@nav a { min-height: 40px; }
  .@horizon { padding: 28px 0 32px; }
}
`,
};

// ── layout ──────────────────────────────────────────────────

const UI = {
    skip: t('跳至正文', 'Skip to content'),
    home: t('首页', 'Home'),
    archive: t('归档', 'Archive'),
    about: t('关于', 'About'),
    inThisIssue: t('本期刊载', 'In this issue'),
    featured: t('本期精选', 'Featured stories'),
    latest: t('最新文章', 'Latest'),
    recentNotes: t('近期影像笔记', 'Recent notebooks'),
    picks: t('编辑推荐', 'Editors\' picks'),
    readMore: t('继续阅读', 'Keep reading'),
    allPosts: t('全部文章', 'All posts'),
    newer: t('较新的一篇', 'Newer'),
    older: t('较早的一篇', 'Older'),
    section: t('栏目', 'Section'),
    when: t('时间', 'When'),
    where: t('地点', 'Where'),
    price: t('费用', 'Price'),
    contact: t('来信', 'Write to us'),
    contactPrefix: t('来信：', 'Write to us: '),
    notFoundTitle: t('页面不存在', 'Page not found'),
    notFoundCopy: t('你要找的页面可能已经移动、更名或被删除。', 'The page you are looking for may have moved, been renamed or removed.'),
    backHome: t('返回首页', 'Back to home'),
    browseArchive: t('浏览归档', 'Browse the archive'),
    recent: t('最近更新', 'Recently published'),
    thisWeekend: t('本周末推荐', 'This weekend'),
    moreGuides: t('更多指南', 'More guides'),
};

function minutesLabel(minutes: number): Bilingual {
    return t(`${minutes} 分钟阅读`, `${minutes} min read`);
}

function langSwitch(): string {
    return `<div class="${cx('lang')}" role="group" aria-label="Language">`
        + '<button type="button" data-lang-button="zh-CN" aria-pressed="true">中文</button>'
        + '<button type="button" data-lang-button="en-US" aria-pressed="false">English</button>'
        + '</div>';
}

function navLink(href: string, label: Bilingual, currentPath: string): string {
    const active = currentPath === href ? ' aria-current="page"' : '';
    return `<a href="${href}"${active}>${bi(label)}</a>`;
}

function navLinks(site: SiteModel, includeSections: boolean, currentPath: string, includeHome = true): string {
    const links: string[] = [];
    if (includeHome) {
        links.push(navLink('/', UI.home, currentPath));
    }
    if (includeSections) {
        for (const section of site.content.sections) {
            links.push(navLink(`/section/${slugify(section.en)}`, section, currentPath));
        }
    }
    links.push(navLink('/archive', UI.archive, currentPath), navLink('/about', UI.about, currentPath));
    return links.join('');
}

function renderHeader(site: SiteModel, currentPath: string): string {
    const title = escapeHtml(site.title);
    if (site.templateName === 'blog') {
        return `<header class="${cx('wrap bar')}">`
            + `<a class="${cx('brand')}" href="/"><strong>${title}</strong><small>${bi(site.content.kicker)}</small></a>`
            + `<div class="${cx('bar-end')}"><nav class="${cx('nav')}" aria-label="Main">${navLinks(site, false, currentPath)}</nav>${langSwitch()}</div>`
            + '</header>';
    }
    if (site.templateName === 'nginx') {
        return `<header class="${cx('bar')}"><div class="${cx('wrap bar-inner')}">`
            + `<a class="${cx('brand')}" href="/">${title}<span class="${cx('brand-dot')}" aria-hidden="true"></span></a>`
            + `<nav class="${cx('nav')}" aria-label="Main">${navLinks(site, true, currentPath, false)}</nav>`
            + langSwitch()
            + '</div></header>';
    }
    const issue = t(`第 ${site.issueNumber} 期`, `Issue ${site.issueNumber}`);
    const date = formatDate(site.now);
    return `<header>`
        + `<div class="${cx('wrap mast-top')}"><span>${bi(issue)} · ${bi(date)}</span>${langSwitch()}</div>`
        + `<div class="${cx('wrap mast-brand')}"><a class="${cx('brand')}" href="/">${title}</a><p class="${cx('tagline')}">${bi(site.content.tagline)}</p></div>`
        + `<nav class="${cx('wrap nav')}" aria-label="Main">${navLinks(site, true, currentPath)}</nav>`
        + '</header>';
}

function renderFooter(site: SiteModel): string {
    const year = site.now.getUTCFullYear();
    const contact = site.contactEmail
        ? ` · <span class="${cx('fine-contact')}">${bi(UI.contact)} <a href="mailto:${escapeHtml(site.contactEmail)}">${escapeHtml(site.contactEmail)}</a></span>`
        : '';
    return `<footer class="${cx('foot')}"><div class="${cx('wrap foot-inner')}">`
        + `<div><strong>${escapeHtml(site.title)}</strong>${bi(site.content.tagline, { tag: 'p' })}</div>`
        + `<nav aria-label="Footer"><a href="/archive">${bi(UI.archive)}</a><a href="/about">${bi(UI.about)}</a><a href="/feed.xml">RSS</a></nav>`
        + `<p class="${cx('fine')}">© ${site.firstYear}–${year} ${escapeHtml(site.title)} · ${bi(t(site.content.colophon.zh.replace(/[。.]$/, ''), site.content.colophon.en.replace(/[。.]$/, '')))}${contact}</p>`
        + '</div></footer>';
}

const LANGUAGE_SCRIPT = `(() => {
  const key = '${LANGUAGE_STORAGE_KEY}';
  const root = document.documentElement;
  const items = document.querySelectorAll('[data-lang]');
  const buttons = document.querySelectorAll('[data-lang-button]');
  const imgs = document.querySelectorAll('img[data-alt-zh]');
  const apply = (lang) => {
    const next = lang === 'en-US' ? 'en-US' : 'zh-CN';
    root.lang = next;
    const title = root.getAttribute(next === 'en-US' ? 'data-title-en' : 'data-title-zh');
    if (title) document.title = title;
    items.forEach((item) => { item.hidden = item.getAttribute('data-lang') !== next; });
    imgs.forEach((img) => {
      const alt = img.getAttribute(next === 'en-US' ? 'data-alt-en' : 'data-alt-zh');
      if (alt !== null) img.alt = alt;
    });
    buttons.forEach((button) => button.setAttribute('aria-pressed', String(button.getAttribute('data-lang-button') === next)));
  };
  let initial = null;
  try { initial = window.localStorage.getItem(key); } catch (error) {}
  if (!initial) initial = /^en\\b/i.test(navigator.language || '') ? 'en-US' : 'zh-CN';
  apply(initial);
  buttons.forEach((button) => button.addEventListener('click', () => {
    const lang = button.getAttribute('data-lang-button');
    apply(lang);
    try { window.localStorage.setItem(key, lang); } catch (error) {}
  }));
})();`;

const LANGUAGE_SCRIPT_HASH = `sha256-${crypto.createHash('sha256').update(LANGUAGE_SCRIPT, 'utf8').digest('base64')}`;
export const CAMOUFLAGE_CONTENT_SECURITY_POLICY = [
    "default-src 'none'",
    "img-src 'self' data:",
    "style-src 'unsafe-inline'",
    `script-src '${LANGUAGE_SCRIPT_HASH}'`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
].join('; ');

interface PageSpec {
    title: Bilingual | null;
    description: Bilingual;
    path: string;
    body: string;
    type?: 'website' | 'article';
}

function renderDocument(site: SiteModel, page: PageSpec): string {
    const siteTitle = site.title;
    const fullTitle = page.title
        ? t(`${page.title.zh} | ${siteTitle}`, `${page.title.en} | ${siteTitle}`)
        : t(`${siteTitle} | ${site.content.kicker.zh}`, `${siteTitle} | ${site.content.kicker.en}`);
    const colors = THEME_COLORS[site.templateName] || THEME_COLORS.corporate;
    const canonical = site.origin && page.path ? `<link rel="canonical" href="${escapeHtml(site.origin + page.path)}" />` : '';
    const css = scopeCss(BASE_CSS + (THEME_CSS[site.templateName] || THEME_CSS.corporate));

    return `<!doctype html>
<html lang="zh-CN" data-title-zh="${escapeHtml(fullTitle.zh)}" data-title-en="${escapeHtml(fullTitle.en)}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(fullTitle.zh)}</title>
<meta name="description" content="${escapeHtml(page.description.zh)}" />
<meta name="theme-color" media="(prefers-color-scheme: light)" content="${colors.light}" />
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${colors.dark}" />
<meta property="og:site_name" content="${escapeHtml(siteTitle)}" />
<meta property="og:title" content="${escapeHtml(page.title ? page.title.zh : siteTitle)}" />
<meta property="og:type" content="${page.type || 'website'}" />
${canonical}
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="alternate" type="application/rss+xml" title="${escapeHtml(siteTitle)}" href="/feed.xml" />
<style>${css}</style>
</head>
<body class="${cx(`page theme-${site.templateName}`)}">
<a class="${cx('skip')}" href="#main">${bi(UI.skip)}</a>
${renderHeader(site, page.path)}
<main id="main" class="${cx('main')}">
${page.body}
</main>
${renderFooter(site)}
<script>${LANGUAGE_SCRIPT}</script>
</body>
</html>`;
}

// ── page fragments ──────────────────────────────────────────

function image(article: DatedArticle, { eager = false, link = true } = {}): string {
    if (link) {
        const img = `<img src="${article.image}" alt="" width="1600" height="1000"${eager ? '' : ' loading="lazy"'} decoding="async" />`;
        return `<a class="${cx('media')}" href="${article.url}" tabindex="-1" aria-hidden="true">${img}</a>`;
    }
    const img = `<img src="${article.image}" alt="${escapeHtml(article.caption.zh)}" data-alt-zh="${escapeHtml(article.caption.zh)}" data-alt-en="${escapeHtml(article.caption.en)}" width="1600" height="1000"${eager ? '' : ' loading="lazy"'} decoding="async" />`;
    return `<div class="${cx('media')}">${img}</div>`;
}

function byline(article: DatedArticle, { author = true, section = false } = {}): string {
    const parts: string[] = [];
    if (section) {
        parts.push(`<span><a class="${cx('section-link')}" href="/section/${article.sectionSlug}">${bi(article.section)}</a></span>`);
    }
    if (author) parts.push(`<span>${bi(article.author)}</span>`);
    parts.push(`<span><time datetime="${isoDate(article.date)}">${bi(formatDate(article.date))}</time></span>`);
    parts.push(`<span>${bi(minutesLabel(article.minutes))}</span>`);
    return `<p class="${cx('byline')}">${parts.join('')}</p>`;
}

function card(article: DatedArticle): string {
    return `<article class="${cx('card')}">${image(article)}`
        + `<h3><a href="${article.url}">${bi(article.title)}</a></h3>`
        + `<p class="${cx('dek')}">${bi(article.dek)}</p>`
        + `${byline(article, { author: false, section: true })}</article>`;
}

function rows(articles: DatedArticle[]): string {
    return `<ul class="${cx('rows')}">${articles.map((article) => `<li>`
        + `<time datetime="${isoDate(article.date)}">${isoDate(article.date)}</time>`
        + `<a href="${article.url}">${bi(article.title)}</a>`
        + `<span class="${cx('tag')}">${bi(article.section)}</span>`
        + '</li>').join('')}</ul>`;
}

function renderMagazineHome(site: SiteModel): string {
    const [lead, ...rest] = site.articles;
    const spreadLead = rest[0];
    const spreadSide = rest.slice(1, 3);
    const stream = site.articles.slice(4);
    const rand = createRandom(site.seed);
    const picks = shuffleDeterministic(site.articles, rand).slice(0, 3);

    return `<section class="${cx('wrap field')}">`
        + `<div class="${cx('field-copy')}">`
        + `<div><h1 class="${cx('lead-title')}"><a href="${lead.url}">${bi(lead.title)}</a></h1>`
        + `<p class="${cx('dek')}">${bi(lead.dek)}</p>${byline(lead, { section: true })}</div>`
        + `<div class="${cx('field-index')}"><p class="${cx('field-index-label')}">${bi(UI.inThisIssue)}</p><ul>`
        + rest.slice(0, 3).map((item) => `<li><a href="${item.url}">${bi(item.title)}</a><span>${bi(item.section)}</span></li>`).join('')
        + '</ul></div></div>'
        + `<div class="${cx('field-plate')}">${image(lead, { eager: true })}<p class="${cx('field-caption')}">${bi(lead.caption)}</p></div>`
        + '</section>'
        + (spreadLead
            ? `<section class="${cx('wrap spread')}"><h2 class="${cx('section-title')}">${bi(UI.featured)}<a href="/archive">${bi(UI.allPosts)}</a></h2>`
            + `<div class="${cx('spread-grid')}">`
            + `<article class="${cx('spread-feature')}">${image(spreadLead)}<h3><a href="${spreadLead.url}">${bi(spreadLead.title)}</a></h3><p class="${cx('dek')}">${bi(spreadLead.dek)}</p>${byline(spreadLead, { section: true })}</article>`
            + `<div class="${cx('spread-stack')}">`
            + spreadSide.map((item) => `<article class="${cx('spread-item')}">${image(item)}<div><h3><a href="${item.url}">${bi(item.title)}</a></h3><p class="${cx('dek')}">${bi(item.dek)}</p>${byline(item, { author: false, section: true })}</div></article>`).join('')
            + '</div></div></section>'
            : '')
        + `<section class="${cx('wrap split')}">`
        + `<div><h2 class="${cx('section-title')}">${bi(UI.latest)}<a href="/archive">${bi(UI.allPosts)}</a></h2><div class="${cx('stream')}">`
        + stream.map((article) => `<article>${image(article)}<div>`
            + `<h3><a href="${article.url}">${bi(article.title)}</a></h3>`
            + `<p class="${cx('dek')}">${bi(article.dek)}</p>${byline(article, { section: true })}</div></article>`).join('')
        + '</div></div>'
        + `<aside><h2 class="${cx('section-title')}">${bi(UI.picks)}</h2><ol class="${cx('picks')}">`
        + picks.map((article) => `<li><div><a href="${article.url}">${bi(article.title)}</a>${byline(article, { author: false })}</div></li>`).join('')
        + `</ol><div class="${cx('note')}"><strong>${bi(site.content.kicker)}</strong>${bi(t(site.content.about.zh[0], site.content.about.en[0]), { tag: 'p' })}<a href="/about">${bi(site.content.aboutTitle)}</a></div></aside>`
        + '</section>';
}

function renderBlogHome(site: SiteModel): string {
    const first = site.articles[0];
    const second = site.articles[1] || first;
    return `<section class="${cx('wrap mosaic')}">`
        + `<div class="${cx('mosaic-top')}">${image(first, { eager: true })}</div>`
        + `<div class="${cx('mosaic-meta')}"><strong><a href="${first.url}">${bi(first.title)}</a></strong><p>${bi(first.caption)}</p></div>`
        + `<h1 class="${cx('mosaic-title')}">${bi(site.content.tagline)}</h1>`
        + `<div class="${cx('mosaic-context')}">${bi(formatPostCount(site.articles.length), { tag: 'p' })}<a href="/archive">${bi(UI.browseArchive)}</a></div>`
        + `<div class="${cx('mosaic-bottom')}">${image(second, { eager: true })}</div>`
        + '</section>'
        + `<section class="${cx('wrap posts')}"><h2 class="${cx('section-title')}">${bi(UI.recentNotes)}<a href="/archive">${bi(UI.archive)}</a></h2>`
        + site.articles.map((article, index) => `<article class="${cx('post')}"><div>`
            + `<h3><a href="${article.url}">${bi(article.title)}</a></h3>`
            + `<p class="${cx('dek')}">${bi(article.dek)}</p>`
            + `<p class="${cx('meta')}"><time datetime="${isoDate(article.date)}">${isoDate(article.date)}</time> · ${article.tags.map((tag) => bi(tag)).join(' · ')}</p>`
            + `</div>${image(article, { eager: index < 2 })}</article>`).join('')
        + '</section>';
}

function upcomingWeekend(now: Date): [Date, Date] {
    const weekday = now.getUTCDay();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const offset = weekday === 0 ? -1 : 6 - weekday;
    const saturday = new Date(midnight + offset * DAY_MS);
    return [saturday, new Date(saturday.getTime() + DAY_MS)];
}

function renderGuideHome(site: SiteModel): string {
    const [saturday, sunday] = upcomingWeekend(site.now);
    const sameMonth = saturday.getUTCMonth() === sunday.getUTCMonth();
    const range = t(
        `${saturday.getUTCMonth() + 1}月${saturday.getUTCDate()}日 – ${sameMonth ? '' : `${sunday.getUTCMonth() + 1}月`}${sunday.getUTCDate()}日`,
        `${MONTHS_EN[saturday.getUTCMonth()]} ${saturday.getUTCDate()} – ${sameMonth ? '' : `${MONTHS_EN[sunday.getUTCMonth()]} `}${sunday.getUTCDate()}`,
    );
    const events = site.articles.filter((article) => article.event);
    const guides = site.articles.filter((article) => !article.event);
    const [leadEvent, ...restEvents] = events.length > 0 ? events : site.articles;
    const gridEvents = restEvents.length > 0 ? restEvents : events;

    return `<section class="${cx('horizon')}"><div class="${cx('wrap horizon-grid')}">`
        + `<div class="${cx('horizon-copy')}">`
        + `<h1>${bi(range)}</h1>`
        + `${bi(site.content.tagline, { tag: 'p' })}`
        + `<p class="${cx('horizon-edition')}">${bi(site.content.kicker)} · ${bi(t(`第 ${site.issueNumber} 期`, `Edition ${site.issueNumber}`))}</p>`
        + `<a class="${cx('ts-btn')}" href="/archive">${bi(UI.browseArchive)}</a>`
        + '</div>'
        + (leadEvent
            ? `<div class="${cx('horizon-lead')}">${image(leadEvent, { eager: true })}<div class="${cx('horizon-caption')}"><a href="${leadEvent.url}">${bi(leadEvent.title)}</a><span>${bi(leadEvent.caption)}</span></div>`
                + (leadEvent.event
                    ? `<div class="${cx('horizon-facts')}"><span>${bi(UI.when)}<strong>${bi(leadEvent.event.when)}</strong></span><span>${bi(UI.where)}<strong>${bi(leadEvent.event.venue)}</strong></span><span>${bi(UI.price)}<strong>${bi(leadEvent.event.price)}</strong></span></div>`
                    : '')
                + '</div>'
            : '')
        + '</div></section>'
        + `<section class="${cx('wrap events-wrap')}"><h2 class="${cx('section-title')}">${bi(UI.thisWeekend)}<a href="/archive">${bi(UI.archive)}</a></h2><div class="${cx('events')}">`
        + gridEvents.map((article, index) => `<article class="${cx('event')}">${image(article, { eager: index < 2 })}<div class="${cx('event-body')}">`
            + `<h3><a href="${article.url}">${bi(article.title)}</a></h3>`
            + `<p class="${cx('dek')}">${bi(article.dek)}</p>`
            + `<dl><dt>${bi(UI.section)}</dt><dd><a href="/section/${article.sectionSlug}">${bi(article.section)}</a></dd><dt>${bi(UI.when)}</dt><dd>${bi(article.event!.when)}</dd><dt>${bi(UI.where)}</dt><dd>${bi(article.event!.venue)}</dd><dt>${bi(UI.price)}</dt><dd>${bi(article.event!.price)}</dd></dl>`
            + '</div></article>').join('')
        + '</div></section>'
        + (guides.length
            ? `<section class="${cx('wrap block')}"><h2 class="${cx('section-title')}">${bi(UI.moreGuides)}</h2>${guides.length >= 3
                ? `<div class="${cx('cards')}">${guides.map(card).join('')}</div>`
                : guides.map((article) => `<article class="${cx('feature')}">${image(article)}<div><h3><a href="${article.url}">${bi(article.title)}</a></h3><p class="${cx('dek')}">${bi(article.dek)}</p>${byline(article, { section: true })}</div></article>`).join('')}</section>`
            : '');
}

function renderArticle(site: SiteModel, article: DatedArticle): string {
    const index = site.articles.indexOf(article);
    const newer = site.articles[index - 1];
    const older = site.articles[index + 1];
    const related = site.articles.filter((item) => item !== article).slice(0, 3);
    const facts = article.event
        ? `<dl class="${cx('facts')}"><div><dt>${bi(UI.when)}</dt><dd>${bi(article.event.when)}</dd></div><div><dt>${bi(UI.where)}</dt><dd>${bi(article.event.venue)}</dd></div><div><dt>${bi(UI.price)}</dt><dd>${bi(article.event.price)}</dd></div></dl>`
        : '';
    return `<article class="${cx('wrap article')}">`
        + `<header class="${cx('article-head')}">`
        + `<h1 class="${cx('article-title')}">${bi(article.title)}</h1>`
        + `<p class="${cx('dek')}">${bi(article.dek)}</p>${byline(article, { section: true })}</header>`
        + `<figure class="${cx('figure')}">${image(article, { eager: true, link: false })}<figcaption>${bi(article.caption)}</figcaption></figure>`
        + facts
        + `<div class="${cx('prose')}"><div data-lang="zh-CN">${article.body.zh.map((p) => `<p>${escapeHtml(p)}</p>`).join('')}</div>`
        + `<div data-lang="en-US" hidden>${article.body.en.map((p) => `<p>${escapeHtml(p)}</p>`).join('')}</div></div>`
        + `<div class="${cx('tags')}">${article.tags.map((tag) => `<span>${bi(tag)}</span>`).join('')}</div>`
        + `<nav class="${cx('pager')}" aria-label="Posts">`
        + (newer ? `<a href="${newer.url}"><small><span aria-hidden="true">← </span>${bi(UI.newer)}</small><strong>${bi(newer.title)}</strong></a>` : '<span></span>')
        + (older ? `<a class="${cx('next')}" href="${older.url}"><small>${bi(UI.older)}<span aria-hidden="true"> →</span></small><strong>${bi(older.title)}</strong></a>` : '<span></span>')
        + '</nav></article>'
        + `<section class="${cx('wrap related')}"><h2 class="${cx('section-title')}">${bi(UI.readMore)}</h2><div class="${cx('cards')}">${related.map(card).join('')}</div></section>`;
}

function renderArchive(site: SiteModel, articles: DatedArticle[], heading: Bilingual, intro: Bilingual): string {
    const groups = new Map<string, DatedArticle[]>();
    for (const article of articles) {
        const key = isoDate(article.date).slice(0, 7);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(article);
    }
    return `<section class="${cx('wrap page-head')}"><h1>${bi(heading)}</h1>${bi(intro, { tag: 'p' })}</section>`
        + `<section class="${cx('wrap narrow')}">`
        + [...groups.values()].map((items) => `<div class="${cx('archive-month')}"><h2>${bi(formatMonth(items[0].date))}</h2>${rows(items)}</div>`).join('')
        + '</section>';
}

function renderAbout(site: SiteModel): string {
    const contact = site.contactEmail
        ? `<p>${bi(UI.contactPrefix)}<a href="mailto:${escapeHtml(site.contactEmail)}">${escapeHtml(site.contactEmail)}</a></p>`
        : '';
    return `<section class="${cx('wrap page-head')}"><h1>${bi(site.content.aboutTitle)}</h1>${bi(site.content.kicker, { tag: 'p' })}</section>`
        + `<section class="${cx('wrap narrow prose')}"><div data-lang="zh-CN">${site.content.about.zh.map((p) => `<p>${escapeHtml(p)}</p>`).join('')}</div>`
        + `<div data-lang="en-US" hidden>${site.content.about.en.map((p) => `<p>${escapeHtml(p)}</p>`).join('')}</div>${contact}</section>`;
}

function renderNotFound(site: SiteModel): string {
    return `<section class="${cx('wrap missing')}"><p class="${cx('code')}">404</p><h1>${bi(UI.notFoundTitle)}</h1>${bi(UI.notFoundCopy, { tag: 'p' })}`
        + `<div class="${cx('actions')}"><a class="${cx('button button-solid')}" href="/">${bi(UI.backHome)}</a><a class="${cx('button')}" href="/archive">${bi(UI.browseArchive)}</a></div></section>`
        + `<section class="${cx('wrap narrow')}"><h2 class="${cx('section-title')}">${bi(UI.recent)}</h2>${rows(site.articles.slice(0, 4))}</section>`;
}

// ── feeds ───────────────────────────────────────────────────

function renderFeed(site: SiteModel): string {
    const origin = site.origin || '';
    const items = site.articles.map((article) => `    <item>
      <title>${escapeHtml(article.title.zh)}</title>
      <link>${escapeHtml(origin + article.url)}</link>
      <guid isPermaLink="true">${escapeHtml(origin + article.url)}</guid>
      <pubDate>${article.date.toUTCString()}</pubDate>
      <category>${escapeHtml(article.section.zh)}</category>
      <description>${escapeHtml(article.dek.zh)}</description>
    </item>`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeHtml(site.title)}</title>
    <link>${escapeHtml(origin + '/')}</link>
    <description>${escapeHtml(site.content.tagline.zh)}</description>
    <language>zh-cn</language>
    <lastBuildDate>${site.latest.toUTCString()}</lastBuildDate>
${items}
  </channel>
</rss>
`;
}

function renderSitemap(site: SiteModel): string {
    const origin = site.origin || '';
    const entries: Array<[string, Date]> = [
        ['/', site.latest],
        ['/archive', site.latest],
        ['/about', new Date(Date.UTC(site.firstYear + 1, 2, 14))],
        ...site.content.sections.map((section) => [`/section/${slugify(section.en)}`, site.latest] as [string, Date]),
        ...site.articles.map((article) => [article.url, article.date] as [string, Date]),
    ];
    return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.map(([path, date]) => `  <url><loc>${escapeHtml(origin + path)}</loc><lastmod>${isoDate(date)}</lastmod></url>`).join('\n')}
</urlset>
`;
}

// ── routing ─────────────────────────────────────────────────

export interface CamouflageResponse {
    status: number;
    contentType: string;
    body: string;
    cacheControl: string;
    lastModified?: string;
}

export interface RenderModelOptions {
    siteConfig?: any;
    template?: string;
    title?: string;
    statusCode?: number;
    requestPath?: string;
    requestMethod?: string;
    origin?: string;
    contactEmail?: string;
    now?: Date;
}

function normalizeRequestPath(value: unknown): string {
    let pathname = String(value || '/').split(/[?#]/)[0].trim() || '/';
    if (!pathname.startsWith('/')) pathname = `/${pathname}`;
    if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '') || '/';
    return pathname;
}

export function renderCamouflageResponse(options: RenderModelOptions = {}): CamouflageResponse {
    const siteConfig = {
        camouflageTemplate: options.template,
        camouflageTitle: options.title,
        ...(options.siteConfig && typeof options.siteConfig === 'object' ? options.siteConfig : {}),
    };
    const site = buildSiteModel(siteConfig, options);
    const pathname = normalizeRequestPath(options.requestPath);
    const lastModified = site.latest.toUTCString();
    const html = (status: number, page: PageSpec): CamouflageResponse => ({
        status,
        contentType: 'text/html; charset=utf-8',
        body: renderDocument(site, page),
        cacheControl: CAMOUFLAGE_PAGE_CACHE_CONTROL,
        lastModified: status === 200 ? lastModified : undefined,
    });
    const tagline = site.content.tagline;

    if (pathname === '/' || pathname === '/index.html') {
        const body = site.templateName === 'blog'
            ? renderBlogHome(site)
            : site.templateName === 'nginx' ? renderGuideHome(site) : renderMagazineHome(site);
        return html(200, { title: null, description: tagline, path: '/', body });
    }

    if (pathname.startsWith(`${site.content.articleBase}/`)) {
        const slug = pathname.slice(site.content.articleBase.length + 1);
        const article = site.articles.find((item) => item.slug === slug);
        if (article) {
            return html(200, { title: article.title, description: article.dek, path: article.url, body: renderArticle(site, article), type: 'article' });
        }
    }

    if (pathname === '/archive') {
        return html(200, {
            title: UI.archive,
            description: tagline,
            path: '/archive',
            body: renderArchive(site, site.articles, UI.archive, formatPostCount(site.articles.length)),
        });
    }

    if (pathname === '/about') {
        return html(200, { title: site.content.aboutTitle, description: t(site.content.about.zh[0], site.content.about.en[0]), path: '/about', body: renderAbout(site) });
    }

    if (pathname.startsWith('/section/')) {
        const sectionSlug = pathname.slice('/section/'.length);
        const section = site.content.sections.find((item) => (
            slugify(item.en) === sectionSlug
            || item.en.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') === sectionSlug
        ));
        if (section) {
            const canonicalSlug = slugify(section.en);
            const articles = site.articles.filter((article) => article.sectionSlug === canonicalSlug);
            return html(200, {
                title: section,
                description: tagline,
                path: `/section/${canonicalSlug}`,
                body: renderArchive(
                    site,
                    articles,
                    section,
                    articles.length
                        ? t(`${articles.length} 篇文章`, articles.length === 1 ? '1 post' : `${articles.length} posts`)
                        : t('这个栏目暂时还没有文章。', 'Nothing in this section yet.'),
                ),
            });
        }
    }

    if (pathname === '/feed.xml') {
        return { status: 200, contentType: 'application/rss+xml; charset=utf-8', body: renderFeed(site), cacheControl: CAMOUFLAGE_PAGE_CACHE_CONTROL, lastModified };
    }

    if (pathname === '/sitemap.xml') {
        return { status: 200, contentType: 'application/xml; charset=utf-8', body: renderSitemap(site), cacheControl: CAMOUFLAGE_PAGE_CACHE_CONTROL, lastModified };
    }

    return html(404, { title: UI.notFoundTitle, description: UI.notFoundCopy, path: '', body: renderNotFound(site) });
}

/** Renders an HTML page of the camouflage site (the 404 page for unknown paths). */
export function createSiteCamouflageHtml(options: RenderModelOptions = {}): string {
    const result = renderCamouflageResponse(options);
    if (result.contentType.startsWith('text/html')) return result.body;
    return renderCamouflageResponse({ ...options, requestPath: '/__missing__' }).body;
}

// ── static media ────────────────────────────────────────────

export function resolveCamouflageAsset(siteConfig: any, pathname: string): { contentType: string; body: string } | null {
    const templateName = normalizeTemplate(siteConfig?.camouflageTemplate);
    const title = normalizeTitle(siteConfig?.camouflageTitle);
    if (pathname === '/favicon.svg' || pathname === '/favicon.ico') {
        return { contentType: 'image/svg+xml', body: createFaviconSvg(templateName, title) };
    }
    const match = /^\/media\/([a-z0-9-]+)\.svg$/.exec(pathname);
    if (!match) return null;
    const article = CAMOUFLAGE_CONTENT[templateName].articles.find((item) => item.slug === match[1]);
    if (!article) return null;
    return { contentType: 'image/svg+xml', body: createArtworkSvg(article.art, `${templateName}:${article.slug}`) };
}

export function getCamouflageRuntime() {
    return {
        classSuffix: CLASS_SUFFIX,
        templates: [...CAMOUFLAGE_TEMPLATE_IDS],
    };
}

export function applyCamouflageResponseHeaders(res: Response, cacheControl: string = CAMOUFLAGE_RESPONSE_CACHE_CONTROL): Response {
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('Content-Security-Policy', CAMOUFLAGE_CONTENT_SECURITY_POLICY);
    // Drop headers that would identify an application rather than a static site.
    for (const header of ['X-Powered-By', 'X-Request-Id', 'X-Robots-Tag', 'Access-Control-Allow-Credentials', 'Access-Control-Allow-Origin', 'Vary']) {
        res.removeHeader(header);
    }
    return res;
}

export interface CamouflageAssetMiddlewareOptions {
    getSiteConfig?: () => any;
}

export function createCamouflageAssetMiddleware({
    getSiteConfig = () => ({}),
}: CamouflageAssetMiddlewareOptions = {}) {
    return (req: Request, res: Response, next: NextFunction): void => {
        const siteConfig = getSiteConfig() || {};
        if (siteConfig.camouflageEnabled !== true) {
            return next();
        }

        const method = String(req.method || 'GET').toUpperCase();
        if (!['GET', 'HEAD'].includes(method)) {
            return next();
        }

        const asset = resolveCamouflageAsset(siteConfig, String(req.path || ''));
        if (!asset) {
            return next();
        }

        applyCamouflageResponseHeaders(res);
        res.status(200).type(asset.contentType).send(asset.body);
    };
}
