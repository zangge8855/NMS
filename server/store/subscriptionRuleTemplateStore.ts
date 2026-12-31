import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import config from '../config.js';
import { mirrorStoreSnapshot } from './dbMirror.js';
import { saveObjectAtomic } from './fileUtils.js';

const TEMPLATES_FILE = path.join(config.dataDir, 'subscription_rule_templates.json');
const MAX_CUSTOM_TEMPLATES = 50;
const MAX_RULES_PER_LIST = 200;
const MAX_OVERRIDE_LENGTH = 32768;

export type BaseRulePreset = 'smart-routing' | 'global' | 'direct-nodes';
export type DnsMode = 'fake-ip' | 'redir-host';

export interface RegionGroupRule {
    id: string;
    name: string;
    pattern: string;
}

export interface FeatureGroupToggles {
    ai: boolean;
    streaming: boolean;
    telegram: boolean;
}

export interface SubscriptionRuleTemplate {
    id: string;
    name: string;
    description: string;
    builtin: boolean;
    basePreset: BaseRulePreset;
    allowEndUserSelect: boolean;
    isDefault?: boolean;
    regionAutoGroup: boolean;
    regionGroups: RegionGroupRule[];
    featureGroups: FeatureGroupToggles;
    customDirectRules: string[];
    customProxyRules: string[];
    dnsMode: DnsMode;
    enableTun: boolean;
    enableIpv6: boolean;
    mihomoOverrideYaml: string;
    singboxOverrideJson: string;
    surgeOverrideConf: string;
    createdAt: string;
    updatedAt: string;
    updatedBy: string;
}

interface StoredTemplatesData {
    defaultTemplateId: string;
    builtinVisibility: Record<string, boolean>;
    customTemplates: SubscriptionRuleTemplate[];
    updatedAt: string;
}

export const DEFAULT_REGION_GROUPS: RegionGroupRule[] = [
    { id: 'hk', name: '🇭🇰 香港节点', pattern: '🇭🇰|港|HK|Hong\\s*Kong' },
    { id: 'tw', name: '🇹🇼 台湾节点', pattern: '🇹🇼|台|TW|Taiwan' },
    { id: 'jp', name: '🇯🇵 日本节点', pattern: '🇯🇵|日|JP|Japan|Tokyo|Osaka' },
    { id: 'sg', name: '🇸🇬 新加坡节点', pattern: '🇸🇬|坡|SG|Singapore' },
    { id: 'us', name: '🇺🇸 美国节点', pattern: '🇺🇸|美|US|United\\s*States|Los\\s*Angeles|San\\s*Jose|Seattle|New\\s*York' },
    { id: 'eu', name: '🇪🇺 欧洲节点', pattern: '🇬🇧|🇩🇪|🇫🇷|🇳🇱|🇪🇺|英|德|法|荷|UK|DE|FR|NL|Europe|Frankfurt|London|Amsterdam' },
];

export const BUILTIN_TEMPLATES: SubscriptionRuleTemplate[] = [
    {
        id: 'smart-routing',
        name: '智能分流（地区 + AI/流媒体）',
        description: '国内与局域网直连，按地区自动测速优选，独立 AI / 流媒体 / Telegram 策略组。',
        builtin: true,
        basePreset: 'smart-routing',
        allowEndUserSelect: true,
        regionAutoGroup: true,
        regionGroups: DEFAULT_REGION_GROUPS.map((item) => ({ ...item })),
        featureGroups: { ai: true, streaming: true, telegram: true },
        customDirectRules: [],
        customProxyRules: [],
        dnsMode: 'fake-ip',
        enableTun: false,
        enableIpv6: true,
        mihomoOverrideYaml: '',
        singboxOverrideJson: '',
        surgeOverrideConf: '',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        updatedBy: 'system',
    },
    {
        id: 'global',
        name: '全局代理',
        description: '除局域网外全部流量默认走代理，适合跨境调试或全量代理需求。',
        builtin: true,
        basePreset: 'global',
        allowEndUserSelect: true,
        regionAutoGroup: false,
        regionGroups: [],
        featureGroups: { ai: false, streaming: false, telegram: false },
        customDirectRules: [],
        customProxyRules: [],
        dnsMode: 'fake-ip',
        enableTun: false,
        enableIpv6: true,
        mihomoOverrideYaml: '',
        singboxOverrideJson: '',
        surgeOverrideConf: '',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        updatedBy: 'system',
    },
    {
        id: 'direct-nodes',
        name: '纯净节点（自动测速）',
        description: '极简配置：仅保留自动测速与基础直连，不含多余策略组，启动最轻量。',
        builtin: true,
        basePreset: 'direct-nodes',
        allowEndUserSelect: true,
        regionAutoGroup: false,
        regionGroups: [],
        featureGroups: { ai: false, streaming: false, telegram: false },
        customDirectRules: [],
        customProxyRules: [],
        dnsMode: 'fake-ip',
        enableTun: false,
        enableIpv6: true,
        mihomoOverrideYaml: '',
        singboxOverrideJson: '',
        surgeOverrideConf: '',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        updatedBy: 'system',
    },
];

const BUILTIN_IDS = new Set(BUILTIN_TEMPLATES.map((item) => item.id));
const BASE_PRESETS = new Set<BaseRulePreset>(['smart-routing', 'global', 'direct-nodes']);
const DNS_MODES = new Set<DnsMode>(['fake-ip', 'redir-host']);

function normalizeText(value: unknown, maxLen = 200): string {
    return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function normalizeMultilineText(value: unknown, maxLen = MAX_OVERRIDE_LENGTH): string {
    return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function normalizeRuleEntryList(input: unknown): string[] {
    const rawList = Array.isArray(input)
        ? input
        : (typeof input === 'string' ? input.split(/[\r\n]+/) : []);
    const result: string[] = [];
    const seen = new Set<string>();
    for (const entry of rawList) {
        const cleaned = normalizeText(entry, 256);
        if (!cleaned || cleaned.startsWith('#')) continue;
        const key = cleaned.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(cleaned);
        if (result.length >= MAX_RULES_PER_LIST) break;
    }
    return result;
}

function normalizeRegionGroups(input: unknown, fallbackDefault = false): RegionGroupRule[] {
    if (!Array.isArray(input)) {
        return fallbackDefault ? DEFAULT_REGION_GROUPS.map((item) => ({ ...item })) : [];
    }
    const result: RegionGroupRule[] = [];
    const seen = new Set<string>();
    for (const entry of input) {
        if (!entry || typeof entry !== 'object') continue;
        const name = normalizeText((entry as any).name, 48);
        const pattern = normalizeText((entry as any).pattern, 240);
        if (!name || !pattern) continue;
        // Reject obviously nested-quantifier ReDoS patterns before compiling
        if (/\([^)]*[+*][^)]*\)[+*?]|\(\?:[^)]*[+*][^)]*\)[+*?]/.test(pattern)) {
            throw new Error(`Unsafe region group regex pattern for "${name}": nested quantifiers are not allowed`);
        }
        try {
            // Validate regex compiles cleanly
            new RegExp(pattern, 'i');
        } catch {
            throw new Error(`Invalid region group regex pattern for "${name}": ${pattern}`);
        }
        const id = normalizeText((entry as any).id, 32) || `region-${result.length + 1}`;
        if (seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        result.push({ id, name, pattern });
        if (result.length >= 24) break;
    }
    return result;
}

export function validateOverrideSnippets(input: {
    mihomoOverrideYaml?: string;
    singboxOverrideJson?: string;
    surgeOverrideConf?: string;
}): void {
    const singboxJson = normalizeMultilineText(input.singboxOverrideJson);
    if (singboxJson) {
        let parsed: any;
        try {
            parsed = JSON.parse(singboxJson);
        } catch (error: any) {
            throw new Error(`sing-box JSON override syntax error: ${error?.message || 'invalid JSON'}`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('sing-box override must be a JSON object');
        }
    }

    const mihomoYaml = normalizeMultilineText(input.mihomoOverrideYaml);
    if (mihomoYaml) {
        const lines = mihomoYaml.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            if (/^\t/.test(line)) {
                throw new Error(`Mihomo YAML override line ${i + 1}: tabs are not allowed for indentation`);
            }
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            if (!trimmed.startsWith('-') && !trimmed.includes(':')) {
                throw new Error(`Mihomo YAML override line ${i + 1}: expected key: value or list item`);
            }
        }
    }

    const surgeConf = normalizeMultilineText(input.surgeOverrideConf);
    if (surgeConf) {
        const lines = surgeConf.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
            const trimmed = lines[i].trim();
            if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith(';')) continue;
            if (trimmed.startsWith('[') && !trimmed.endsWith(']')) {
                throw new Error(`Surge override line ${i + 1}: malformed section header`);
            }
        }
    }
}

function normalizeCustomTemplate(input: any = {}, existing: SubscriptionRuleTemplate | null = null, actor = 'admin'): SubscriptionRuleTemplate {
    const name = normalizeText(input.name ?? existing?.name, 80);
    if (!name) {
        throw new Error('模板名称不能为空');
    }

    const rawPreset = String(input.basePreset ?? existing?.basePreset ?? 'smart-routing').trim().toLowerCase() as BaseRulePreset;
    const basePreset: BaseRulePreset = BASE_PRESETS.has(rawPreset) ? rawPreset : 'smart-routing';
    const rawDnsMode = String(input.dnsMode ?? existing?.dnsMode ?? 'fake-ip').trim().toLowerCase() as DnsMode;
    const dnsMode: DnsMode = DNS_MODES.has(rawDnsMode) ? rawDnsMode : 'fake-ip';
    const regionAutoGroup = input.regionAutoGroup !== undefined
        ? Boolean(input.regionAutoGroup)
        : (existing ? existing.regionAutoGroup : basePreset === 'smart-routing');

    const rawFeatures = input.featureGroups && typeof input.featureGroups === 'object'
        ? input.featureGroups
        : (existing?.featureGroups || {
            ai: basePreset === 'smart-routing',
            streaming: basePreset === 'smart-routing',
            telegram: basePreset === 'smart-routing',
        });

    const mihomoOverrideYaml = normalizeMultilineText(
        input.mihomoOverrideYaml !== undefined ? input.mihomoOverrideYaml : (existing?.mihomoOverrideYaml || '')
    );
    const singboxOverrideJson = normalizeMultilineText(
        input.singboxOverrideJson !== undefined ? input.singboxOverrideJson : (existing?.singboxOverrideJson || '')
    );
    const surgeOverrideConf = normalizeMultilineText(
        input.surgeOverrideConf !== undefined ? input.surgeOverrideConf : (existing?.surgeOverrideConf || '')
    );

    validateOverrideSnippets({ mihomoOverrideYaml, singboxOverrideJson, surgeOverrideConf });

    const now = new Date().toISOString();
    const rawId = normalizeText(input.id ?? existing?.id, 64);
    const id = rawId && !BUILTIN_IDS.has(rawId) ? rawId : `tpl-${crypto.randomUUID().slice(0, 8)}`;

    const regionGroups = input.regionGroups !== undefined
        ? normalizeRegionGroups(input.regionGroups, false)
        : (existing?.regionGroups ? existing.regionGroups.map((g) => ({ ...g })) : (regionAutoGroup ? DEFAULT_REGION_GROUPS.map((g) => ({ ...g })) : []));

    return {
        id,
        name,
        description: normalizeText(input.description ?? existing?.description, 240),
        builtin: false,
        basePreset,
        allowEndUserSelect: input.allowEndUserSelect !== undefined
            ? Boolean(input.allowEndUserSelect)
            : (existing ? existing.allowEndUserSelect : true),
        regionAutoGroup,
        regionGroups,
        featureGroups: {
            ai: Boolean(rawFeatures.ai),
            streaming: Boolean(rawFeatures.streaming),
            telegram: Boolean(rawFeatures.telegram),
        },
        customDirectRules: input.customDirectRules !== undefined
            ? normalizeRuleEntryList(input.customDirectRules)
            : (existing?.customDirectRules ? [...existing.customDirectRules] : []),
        customProxyRules: input.customProxyRules !== undefined
            ? normalizeRuleEntryList(input.customProxyRules)
            : (existing?.customProxyRules ? [...existing.customProxyRules] : []),
        dnsMode,
        enableTun: input.enableTun !== undefined ? Boolean(input.enableTun) : (existing?.enableTun === true),
        enableIpv6: input.enableIpv6 !== undefined ? Boolean(input.enableIpv6) : (existing?.enableIpv6 !== false),
        mihomoOverrideYaml,
        singboxOverrideJson,
        surgeOverrideConf,
        createdAt: existing?.createdAt || normalizeText(input.createdAt, 64) || now,
        updatedAt: now,
        updatedBy: normalizeText(actor || input.updatedBy || existing?.updatedBy, 64) || 'admin',
    };
}

function defaultStoredData(): StoredTemplatesData {
    return {
        defaultTemplateId: 'smart-routing',
        builtinVisibility: {
            'smart-routing': true,
            global: true,
            'direct-nodes': true,
        },
        customTemplates: [],
        updatedAt: new Date().toISOString(),
    };
}

export function mapLegacyPolicyToTemplateId(policy: unknown): string {
    const raw = String(policy || '').trim().toLowerCase();
    if (raw === 'global') return 'global';
    if (raw === 'auto' || raw === 'direct-nodes') return 'direct-nodes';
    if (raw === 'rules' || raw === 'smart-routing') return 'smart-routing';
    return '';
}

class SubscriptionRuleTemplateStore {
    data: StoredTemplatesData;

    constructor() {
        this._ensureDataDir();
        this.data = this._load();
    }

    _ensureDataDir(): void {
        if (!fs.existsSync(config.dataDir)) {
            fs.mkdirSync(config.dataDir, { recursive: true });
        }
    }

    _normalizeData(raw: any = {}): StoredTemplatesData {
        const base = defaultStoredData();
        const rawVisibility = raw?.builtinVisibility && typeof raw.builtinVisibility === 'object' ? raw.builtinVisibility : {};
        const builtinVisibility: Record<string, boolean> = {};
        BUILTIN_TEMPLATES.forEach((tpl) => {
            builtinVisibility[tpl.id] = rawVisibility[tpl.id] !== undefined ? Boolean(rawVisibility[tpl.id]) : true;
        });

        const customTemplates: SubscriptionRuleTemplate[] = [];
        const seenIds = new Set<string>(BUILTIN_IDS);
        (Array.isArray(raw?.customTemplates) ? raw.customTemplates : []).forEach((item: any) => {
            try {
                const normalized = normalizeCustomTemplate(item, null, item?.updatedBy || 'admin');
                if (seenIds.has(normalized.id)) return;
                seenIds.add(normalized.id);
                customTemplates.push(normalized);
            } catch {
                // Skip corrupted entries rather than breaking startup
            }
        });

        const candidateDefault = normalizeText(raw?.defaultTemplateId, 64);
        const validIds = new Set<string>([...BUILTIN_IDS, ...customTemplates.map((item) => item.id)]);
        const defaultTemplateId = validIds.has(candidateDefault) ? candidateDefault : base.defaultTemplateId;

        return {
            defaultTemplateId,
            builtinVisibility,
            customTemplates: customTemplates.slice(0, MAX_CUSTOM_TEMPLATES),
            updatedAt: normalizeText(raw?.updatedAt, 64) || new Date().toISOString(),
        };
    }

    _load(): StoredTemplatesData {
        if (!fs.existsSync(TEMPLATES_FILE)) return defaultStoredData();
        try {
            const parsed = JSON.parse(fs.readFileSync(TEMPLATES_FILE, 'utf8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return defaultStoredData();
            }
            return this._normalizeData(parsed);
        } catch (error: any) {
            console.error('Failed to load subscription_rule_templates.json:', error?.message || error);
            return defaultStoredData();
        }
    }

    _save(): void {
        this.data.updatedAt = new Date().toISOString();
        saveObjectAtomic(TEMPLATES_FILE, this.data);
        mirrorStoreSnapshot('subscription_rule_templates', this.exportState());
    }

    listAll(): SubscriptionRuleTemplate[] {
        const builtins = BUILTIN_TEMPLATES.map((tpl) => ({
            ...tpl,
            regionGroups: tpl.regionGroups.map((g) => ({ ...g })),
            featureGroups: { ...tpl.featureGroups },
            customDirectRules: [...tpl.customDirectRules],
            customProxyRules: [...tpl.customProxyRules],
            allowEndUserSelect: this.data.builtinVisibility[tpl.id] !== false,
            isDefault: this.data.defaultTemplateId === tpl.id,
        }));
        const customs = this.data.customTemplates.map((tpl) => ({
            ...tpl,
            regionGroups: tpl.regionGroups.map((g) => ({ ...g })),
            featureGroups: { ...tpl.featureGroups },
            customDirectRules: [...tpl.customDirectRules],
            customProxyRules: [...tpl.customProxyRules],
            isDefault: this.data.defaultTemplateId === tpl.id,
        }));
        return [...builtins, ...customs];
    }

    listPublicForEndUser(boundTemplateId = ''): SubscriptionRuleTemplate[] {
        const normalizedBound = normalizeText(boundTemplateId, 64);
        const effectiveBound = normalizedBound || this.getDefaultTemplateId();
        return this.listAll().filter((tpl) => (
            tpl.allowEndUserSelect === true
            || tpl.id === effectiveBound
        ));
    }

    getDefaultTemplateId(): string {
        return this.data.defaultTemplateId || 'smart-routing';
    }

    getById(id: string): SubscriptionRuleTemplate | null {
        const normalizedId = normalizeText(id, 64);
        if (!normalizedId) return null;
        return this.listAll().find((item) => item.id === normalizedId) || null;
    }

    resolveTemplate(options: {
        requestedTemplateId?: string;
        legacyPolicy?: string;
        userPolicyTemplateId?: string;
        groupPolicyTemplateId?: string;
        isEndUser?: boolean;
    } = {}): SubscriptionRuleTemplate {
        const requested = normalizeText(options.requestedTemplateId, 64);
        const userBound = normalizeText(options.userPolicyTemplateId, 64);
        const groupBound = normalizeText(options.groupPolicyTemplateId, 64);
        const legacyMapped = mapLegacyPolicyToTemplateId(options.legacyPolicy);
        const effectiveBound = userBound || groupBound || this.getDefaultTemplateId();

        if (requested) {
            const candidate = this.getById(requested);
            if (candidate) {
                if (!options.isEndUser || candidate.allowEndUserSelect || candidate.id === effectiveBound) {
                    return candidate;
                }
            }
        }

        if (legacyMapped && options.legacyPolicy && String(options.legacyPolicy).trim().toLowerCase() !== 'rules') {
            const legacyCandidate = this.getById(legacyMapped);
            if (legacyCandidate) {
                if (!options.isEndUser || legacyCandidate.allowEndUserSelect || legacyCandidate.id === effectiveBound) {
                    return legacyCandidate;
                }
            }
        }

        return this.getById(effectiveBound)
            || this.getById(this.getDefaultTemplateId())
            || this.getById('smart-routing')!;
    }

    create(payload: any = {}, actor = 'admin'): SubscriptionRuleTemplate {
        if (this.data.customTemplates.length >= MAX_CUSTOM_TEMPLATES) {
            throw new Error(`最多支持创建 ${MAX_CUSTOM_TEMPLATES} 个自定义规则模板`);
        }
        const created = normalizeCustomTemplate(payload, null, actor);
        const duplicate = this.listAll().find((item) => item.name.toLowerCase() === created.name.toLowerCase());
        if (duplicate) {
            throw new Error(`规则模板 "${created.name}" 已存在`);
        }
        this.data.customTemplates.push(created);
        if (payload?.isDefault === true) {
            this.data.defaultTemplateId = created.id;
        }
        this._save();
        return this.getById(created.id)!;
    }

    update(id: string, payload: any = {}, actor = 'admin'): SubscriptionRuleTemplate | null {
        const normalizedId = normalizeText(id, 64);
        if (!normalizedId) return null;

        if (BUILTIN_IDS.has(normalizedId)) {
            if (payload?.allowEndUserSelect !== undefined) {
                this.data.builtinVisibility[normalizedId] = Boolean(payload.allowEndUserSelect);
            }
            if (payload?.isDefault === true) {
                this.data.defaultTemplateId = normalizedId;
            }
            this._save();
            return this.getById(normalizedId);
        }

        const idx = this.data.customTemplates.findIndex((item) => item.id === normalizedId);
        if (idx === -1) return null;

        const existing = this.data.customTemplates[idx];
        const next = normalizeCustomTemplate({ ...payload, id: normalizedId }, existing, actor);
        const duplicate = this.listAll().find((item) => item.id !== normalizedId && item.name.toLowerCase() === next.name.toLowerCase());
        if (duplicate) {
            throw new Error(`规则模板 "${next.name}" 已存在`);
        }

        this.data.customTemplates[idx] = next;
        if (payload?.isDefault === true) {
            this.data.defaultTemplateId = normalizedId;
        }
        this._save();
        return this.getById(normalizedId);
    }

    setDefault(id: string): SubscriptionRuleTemplate | null {
        const target = this.getById(id);
        if (!target) return null;
        this.data.defaultTemplateId = target.id;
        this._save();
        return this.getById(target.id);
    }

    remove(id: string): boolean {
        const normalizedId = normalizeText(id, 64);
        if (!normalizedId) return false;
        if (BUILTIN_IDS.has(normalizedId)) {
            throw new Error('内置规则预设不可删除');
        }
        const before = this.data.customTemplates.length;
        this.data.customTemplates = this.data.customTemplates.filter((item) => item.id !== normalizedId);
        if (this.data.customTemplates.length === before) return false;
        if (this.data.defaultTemplateId === normalizedId) {
            this.data.defaultTemplateId = 'smart-routing';
        }
        this._save();
        return true;
    }

    exportState(): StoredTemplatesData {
        return JSON.parse(JSON.stringify(this.data));
    }

    importState(snapshot: any): void {
        this.data = this._normalizeData(snapshot || {});
    }

    resetForTests(): void {
        this.data = defaultStoredData();
        this._save();
    }
}

const subscriptionRuleTemplateStore = new SubscriptionRuleTemplateStore();
export { SubscriptionRuleTemplateStore, normalizeCustomTemplate };
export default subscriptionRuleTemplateStore;
