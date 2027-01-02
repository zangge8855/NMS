import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    HiOutlineArrowPath,
    HiOutlineCheck,
    HiOutlineCodeBracket,
    HiOutlineDocumentDuplicate,
    HiOutlineExclamationTriangle,
    HiOutlinePlus,
    HiOutlineStar,
    HiOutlineTrash,
} from 'react-icons/hi2';
import toast from 'react-hot-toast';
import api from '../../api/client';
import { useI18n } from '../../contexts/LanguageContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useOptionalServer } from '../../contexts/ServerContext';
import { getManagedUsersSnapshotMeta } from '../../utils/managedUsersCache';
import CopyFeedbackButton from '../UI/CopyFeedbackButton';
import { getErrorMessage } from '../../utils/format';

interface RegionGroup {
    id: string;
    name: string;
    pattern: string;
}

interface RuleTemplate {
    id: string;
    name: string;
    description: string;
    builtin: boolean;
    basePreset: 'smart-routing' | 'global' | 'direct-nodes';
    allowEndUserSelect: boolean;
    isDefault?: boolean;
    regionAutoGroup: boolean;
    regionGroups: RegionGroup[];
    featureGroups: { ai: boolean; streaming: boolean; telegram: boolean };
    customDirectRules: string[];
    customProxyRules: string[];
    dnsMode: 'fake-ip' | 'redir-host';
    enableTun: boolean;
    enableIpv6: boolean;
    mihomoOverrideYaml: string;
    singboxOverrideJson: string;
    surgeOverrideConf: string;
}

const DEFAULT_REGIONS: RegionGroup[] = [
    { id: 'hk', name: '🇭🇰 香港节点', pattern: '🇭🇰|港|HK|Hong\\s*Kong' },
    { id: 'tw', name: '🇹🇼 台湾节点', pattern: '🇹🇼|台|TW|Taiwan' },
    { id: 'jp', name: '🇯🇵 日本节点', pattern: '🇯🇵|日|JP|Japan|Tokyo|Osaka' },
    { id: 'sg', name: '🇸🇬 新加坡节点', pattern: '🇸🇬|坡|SG|Singapore' },
    { id: 'us', name: '🇺🇸 美国节点', pattern: '🇺🇸|美|US|United\\s*States|Los\\s*Angeles|San\\s*Jose|Seattle|New\\s*York' },
    { id: 'eu', name: '🇪🇺 欧洲节点', pattern: '🇬🇧|🇩🇪|🇫🇷|🇳🇱|🇪🇺|英|德|法|荷|UK|DE|FR|NL|Europe|Frankfurt|London|Amsterdam' },
];

const BUILTIN_TEMPLATE_EN_COPY: Record<string, { name: string; description: string }> = {
    'smart-routing': {
        name: 'Smart Routing',
        description: 'Direct CN traffic, proxy international traffic, with region and service groups.',
    },
    global: {
        name: 'Global Proxy',
        description: 'Route all traffic through the selected proxy group without CN split rules.',
    },
    'direct-nodes': {
        name: 'Minimal Auto-Select',
        description: 'Keep only auto-selected proxy nodes without extra routing rule sets.',
    },
};

function getLocalizedTemplateName(tpl: { id?: string; builtin?: boolean; name?: string } | null | undefined, isEn: boolean): string {
    if (!tpl) return '';
    if (isEn && tpl.builtin && tpl.id && BUILTIN_TEMPLATE_EN_COPY[tpl.id]) {
        return BUILTIN_TEMPLATE_EN_COPY[tpl.id].name;
    }
    return String(tpl.name || '');
}

function getLocalizedTemplateDescription(tpl: { id?: string; builtin?: boolean; description?: string; basePreset?: string } | null | undefined, isEn: boolean): string {
    if (!tpl) return '';
    if (isEn && tpl.builtin && tpl.id && BUILTIN_TEMPLATE_EN_COPY[tpl.id]) {
        return BUILTIN_TEMPLATE_EN_COPY[tpl.id].description;
    }
    return String(tpl.description || tpl.basePreset || '');
}

function createEmptyDraft(): Omit<RuleTemplate, 'id'> & { id?: string } {
    return {
        name: '',
        description: '',
        builtin: false,
        basePreset: 'smart-routing',
        allowEndUserSelect: true,
        isDefault: false,
        regionAutoGroup: true,
        regionGroups: DEFAULT_REGIONS.map((item) => ({ ...item })),
        featureGroups: { ai: true, streaming: true, telegram: true },
        customDirectRules: [],
        customProxyRules: [],
        dnsMode: 'fake-ip',
        enableTun: false,
        enableIpv6: true,
        mihomoOverrideYaml: '',
        singboxOverrideJson: '',
        surgeOverrideConf: '',
    };
}

export interface SubscriptionRuleTemplatesPanelProps {
    previewEmail?: string;
    canEdit?: boolean;
    onDirtyChange?: (dirty: boolean) => void;
    onTemplatesChanged?: () => void;
}

export default function SubscriptionRuleTemplatesPanel({
    previewEmail = '',
    canEdit = false,
    onDirtyChange,
    onTemplatesChanged,
}: SubscriptionRuleTemplatesPanelProps) {
    const { locale } = useI18n();
    const isEn = locale === 'en-US';
    const localeRef = useRef(locale);
    localeRef.current = locale;
    const previewSeqRef = useRef(0);
    const confirmAction = useConfirm();
    const serverContext = useOptionalServer();
    const servers = useMemo(() => serverContext?.servers ?? [], [serverContext?.servers]);

    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [templates, setTemplates] = useState<RuleTemplate[]>([]);
    const [selectedId, setSelectedId] = useState<string>('smart-routing');
    const selectedIdRef = useRef<string>('smart-routing');
    selectedIdRef.current = selectedId;
    const [isCreating, setIsCreating] = useState(false);
    const [draft, setDraft] = useState<any>(createEmptyDraft());
    const [directRulesText, setDirectRulesText] = useState('');
    const [proxyRulesText, setProxyRulesText] = useState('');
    const [savedSnapshot, setSavedSnapshot] = useState<string>('');
    const [selectedPreviewEmail, setSelectedPreviewEmail] = useState<string>(previewEmail || '');

    useEffect(() => {
        if (previewEmail && !selectedPreviewEmail) {
            setSelectedPreviewEmail(previewEmail);
        }
    }, [previewEmail, selectedPreviewEmail]);

    const previewUserOptions = useMemo(() => {
        const cached = getManagedUsersSnapshotMeta().users || [];
        const emails = new Set<string>();
        const list: Array<{ email: string; label: string }> = [];
        if (previewEmail) {
            const norm = String(previewEmail).trim().toLowerCase();
            if (norm && !emails.has(norm)) {
                emails.add(norm);
                list.push({ email: norm, label: norm });
            }
        }
        cached.forEach((u: any) => {
            const email = String(u?.subscriptionEmail || u?.email || '').trim().toLowerCase();
            if (!email || emails.has(email)) return;
            emails.add(email);
            list.push({ email, label: u?.username ? `${u.username} (${email})` : email });
        });
        return list.slice(0, 60);
    }, [previewEmail]);

    const validationErrors = useMemo(() => {
        const regionErrors: Record<number, string> = {};
        const regions: RegionGroup[] = Array.isArray(draft?.regionGroups) ? draft.regionGroups : [];
        if (draft?.regionAutoGroup) {
            regions.forEach((reg, idx) => {
                const pat = String(reg?.pattern || '').trim();
                if (!pat) return;
                try {
                    new RegExp(pat, 'i');
                } catch (err: any) {
                    regionErrors[idx] = String(err?.message || (isEn ? 'Invalid regular expression' : '正则表达式语法错误'));
                }
            });
        }

        let singboxJsonError = '';
        const sbOverride = String(draft?.singboxOverrideJson || '').trim();
        if (sbOverride) {
            try {
                const parsed = JSON.parse(sbOverride);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    singboxJsonError = isEn ? 'sing-box override must be a JSON object.' : 'sing-box 覆写必须是 JSON 对象。';
                }
            } catch (err: any) {
                singboxJsonError = isEn
                    ? `Invalid JSON: ${err?.message || 'parse error'}`
                    : `JSON 语法错误：${err?.message || '解析失败'}`;
            }
        }

        let mihomoYamlError = '';
        const yamlOverride = String(draft?.mihomoOverrideYaml || '').trim();
        if (yamlOverride) {
            const badLineIdx = yamlOverride.split(/\r?\n/).findIndex((raw) => {
                const line = raw.trim();
                if (!line || line.startsWith('#') || line.startsWith('-')) return false;
                return !/^[A-Za-z0-9_.-]+\s*:(?:\s|$)/.test(line);
            });
            if (badLineIdx >= 0) {
                mihomoYamlError = isEn
                    ? `Line ${badLineIdx + 1}: expected "key: value" or "- item" YAML syntax.`
                    : `第 ${badLineIdx + 1} 行 YAML 语法异常，请使用 key: value 或 - 列表格式。`;
            }
        }

        const hasBlockingError = Object.keys(regionErrors).length > 0 || Boolean(singboxJsonError) || Boolean(mihomoYamlError);
        return { regionErrors, singboxJsonError, mihomoYamlError, hasBlockingError };
    }, [draft?.mihomoOverrideYaml, draft?.regionAutoGroup, draft?.regionGroups, draft?.singboxOverrideJson, isEn]);

    const serverMatchNames = useMemo(
        () => servers.map((s: any) => String(s?.name || s?.remark || s?.id || '').trim()).filter(Boolean),
        [servers]
    );

    const serializeEditorState = useCallback((nextDraft: any, directText: string, proxyText: string) => JSON.stringify({
        name: String(nextDraft?.name || ''),
        description: String(nextDraft?.description || ''),
        basePreset: String(nextDraft?.basePreset || 'smart-routing'),
        allowEndUserSelect: nextDraft?.allowEndUserSelect !== false,
        regionAutoGroup: Boolean(nextDraft?.regionAutoGroup),
        regionGroups: Array.isArray(nextDraft?.regionGroups) ? nextDraft.regionGroups : [],
        featureGroups: {
            ai: Boolean(nextDraft?.featureGroups?.ai),
            streaming: Boolean(nextDraft?.featureGroups?.streaming),
            telegram: Boolean(nextDraft?.featureGroups?.telegram),
        },
        dnsMode: String(nextDraft?.dnsMode || 'fake-ip'),
        enableTun: Boolean(nextDraft?.enableTun),
        enableIpv6: nextDraft?.enableIpv6 !== false,
        mihomoOverrideYaml: String(nextDraft?.mihomoOverrideYaml || ''),
        singboxOverrideJson: String(nextDraft?.singboxOverrideJson || ''),
        surgeOverrideConf: String(nextDraft?.surgeOverrideConf || ''),
        directRulesText: directText,
        proxyRulesText: proxyText,
    }), []);

    const currentSnapshot = serializeEditorState(draft, directRulesText, proxyRulesText);
    const isDirty = savedSnapshot !== '' && currentSnapshot !== savedSnapshot;

    useEffect(() => {
        onDirtyChange?.(isDirty);
    }, [isDirty, onDirtyChange]);

    useEffect(() => () => {
        onDirtyChange?.(false);
    }, [onDirtyChange]);

    // Live Preview State
    const [previewFormat, setPreviewFormat] = useState<'clash' | 'singbox' | 'surge'>('clash');
    const [previewLoading, setPreviewLoading] = useState(false);
    const [previewResult, setPreviewResult] = useState<{
        content: string;
        usedSampleLinks: boolean;
        linkCount: number;
        warnings?: string[];
    } | null>(null);

    const hydrateEditor = useCallback((tpl: RuleTemplate) => {
        const nextDraft = {
            ...tpl,
            regionGroups: Array.isArray(tpl.regionGroups) ? tpl.regionGroups.map((g) => ({ ...g })) : [],
            featureGroups: {
                ai: Boolean(tpl.featureGroups?.ai),
                streaming: Boolean(tpl.featureGroups?.streaming),
                telegram: Boolean(tpl.featureGroups?.telegram),
            },
        };
        const nextDirect = (tpl.customDirectRules || []).join('\n');
        const nextProxy = (tpl.customProxyRules || []).join('\n');
        setDraft(nextDraft);
        setDirectRulesText(nextDirect);
        setProxyRulesText(nextProxy);
        setSavedSnapshot(serializeEditorState(nextDraft, nextDirect, nextProxy));
        setPreviewResult(null);
    }, [serializeEditorState]);

    const loadTemplates = useCallback(async (preferredId?: string) => {
        setLoading(true);
        try {
            const res = await api.get('/subscriptions/rule-templates');
            const items: RuleTemplate[] = Array.isArray(res.data?.obj?.items) ? res.data.obj.items : [];
            setTemplates(items);
            const targetId = preferredId || selectedIdRef.current || res.data?.obj?.defaultTemplateId || 'smart-routing';
            const found = items.find((item) => item.id === targetId) || items[0];
            if (found) {
                setSelectedId(found.id);
                setIsCreating(false);
                hydrateEditor(found);
            }
        } catch (err) {
            const activeLocale = localeRef.current;
            toast.error(getErrorMessage(err, activeLocale === 'en-US' ? 'Failed to load rule templates' : '加载订阅规则模板失败', activeLocale));
        } finally {
            setLoading(false);
        }
    }, [hydrateEditor]);

    useEffect(() => {
        void loadTemplates();
    }, [loadTemplates]);

    const confirmDiscardIfDirty = async () => {
        if (!isDirty) return true;
        return confirmAction({
            title: isEn ? 'Discard unsaved changes?' : '放弃未保存的更改？',
            message: isEn
                ? 'You have unsaved edits in this rule template. Switching now will discard them.'
                : '当前规则模板有未保存的修改，切换后将丢失这些修改。',
            confirmText: isEn ? 'Discard changes' : '放弃更改',
            cancelText: isEn ? 'Keep editing' : '继续编辑',
            tone: 'danger',
        });
    };

    const handleSelect = async (tpl: RuleTemplate) => {
        if (!isCreating && selectedId === tpl.id) return;
        if (!(await confirmDiscardIfDirty())) return;
        setSelectedId(tpl.id);
        setIsCreating(false);
        hydrateEditor(tpl);
    };

    const handleStartCreate = async (cloneFrom?: RuleTemplate) => {
        if (!(await confirmDiscardIfDirty())) return;
        const base = cloneFrom
            ? {
                ...cloneFrom,
                id: undefined,
                builtin: false,
                isDefault: false,
                name: `${cloneFrom.name} (${isEn ? 'Copy' : '自定义'})`,
                regionGroups: (cloneFrom.regionGroups || []).map((g) => ({ ...g })),
                featureGroups: { ...(cloneFrom.featureGroups || { ai: true, streaming: true, telegram: true }) },
            }
            : createEmptyDraft();
        const nextDirect = (base.customDirectRules || []).join('\n');
        const nextProxy = (base.customProxyRules || []).join('\n');
        setIsCreating(true);
        setSelectedId('');
        setDraft(base);
        setDirectRulesText(nextDirect);
        setProxyRulesText(nextProxy);
        setSavedSnapshot(serializeEditorState(base, nextDirect, nextProxy));
        setPreviewResult(null);
    };

    const buildPayload = () => ({
        ...draft,
        customDirectRules: directRulesText
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean),
        customProxyRules: proxyRulesText
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean),
    });

    const handleSave = async () => {
        const trimmedName = String(draft?.name || '').trim();
        if (!isBuiltinEditing && !trimmedName) {
            toast.error(isEn ? 'Template name is required' : '请先填写规则模板名称');
            return;
        }
        if (!isBuiltinEditing && validationErrors.hasBlockingError) {
            toast.error(isEn ? 'Please fix regex or override syntax errors before saving' : '保存前请先修正正则或高级覆写语法错误');
            return;
        }
        setSaving(true);
        try {
            const payload = { ...buildPayload(), name: trimmedName || draft.name };
            if (isCreating) {
                const res = await api.post('/subscriptions/rule-templates', payload);
                const createdId = res.data?.obj?.id;
                toast.success(isEn ? 'Rule template created' : '规则模板已创建');
                await loadTemplates(createdId);
            } else {
                const res = await api.put(`/subscriptions/rule-templates/${encodeURIComponent(draft.id)}`, payload);
                toast.success(isEn ? 'Rule template saved' : '规则模板已保存');
                await loadTemplates(res.data?.obj?.id || draft.id);
            }
            onTemplatesChanged?.();
        } catch (err) {
            toast.error(getErrorMessage(err, isEn ? 'Failed to save rule template' : '保存规则模板失败', locale));
        } finally {
            setSaving(false);
        }
    };

    const handleSetDefault = async (tplId: string) => {
        setSaving(true);
        try {
            await api.put(`/subscriptions/rule-templates/${encodeURIComponent(tplId)}`, { isDefault: true });
            toast.success(isEn ? 'Default template updated' : '已设为全局默认规则模板');
            if (isDirty) {
                // Preserve unsaved editor changes while updating the default badge in place
                setTemplates((prev) => prev.map((item) => ({ ...item, isDefault: item.id === tplId })));
                setDraft((prev: any) => (prev?.id === tplId ? { ...prev, isDefault: true } : prev));
            } else {
                await loadTemplates(tplId);
            }
            onTemplatesChanged?.();
        } catch (err) {
            toast.error(getErrorMessage(err, isEn ? 'Failed to set default template' : '设置默认模板失败', locale));
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async (tpl: RuleTemplate) => {
        const ok = await confirmAction({
            title: isEn ? 'Delete rule template' : '删除自定义规则模板',
            message: isEn ? `Delete "${tpl.name}"? Groups or users bound to it will fall back to the default template.` : `确认删除规则模板「${tpl.name}」？已绑定该模板的用户或分组将自动回退至全局默认模板。`,
            confirmText: isEn ? 'Delete' : '确认删除',
            tone: 'danger',
        });
        if (!ok) return;
        try {
            await api.delete(`/subscriptions/rule-templates/${encodeURIComponent(tpl.id)}`);
            toast.success(isEn ? 'Template deleted' : '规则模板已删除');
            await loadTemplates('smart-routing');
            onTemplatesChanged?.();
        } catch (err) {
            toast.error(getErrorMessage(err, isEn ? 'Delete failed' : '删除失败', locale));
        }
    };

    const handlePreviewCompile = async (fmt = previewFormat, emailOverride?: string) => {
        const seq = ++previewSeqRef.current;
        const effectiveEmail = String(emailOverride !== undefined ? emailOverride : (selectedPreviewEmail || previewEmail || '')).trim();
        setPreviewLoading(true);
        try {
            const res = await api.post('/subscriptions/rule-templates/preview', {
                format: fmt,
                email: effectiveEmail || undefined,
                template: buildPayload(),
                previewAsUser: true,
            });
            if (seq !== previewSeqRef.current) return;
            setPreviewResult(res.data?.obj || null);
        } catch (err) {
            if (seq !== previewSeqRef.current) return;
            toast.error(getErrorMessage(err, isEn ? 'Failed to compile preview' : '编译规则预览失败', locale));
        } finally {
            if (seq === previewSeqRef.current) {
                setPreviewLoading(false);
            }
        }
    };

    const isBuiltinEditing = !isCreating && draft?.builtin === true;

    return (
        <div className="rule-studio-grid">
            {/* Left Template Selector Column */}
            <div className="card">
                <div className="card-header">
                    <h2 className="card-title">{isEn ? 'Rule Templates' : '规则模板列表'}</h2>
                    {canEdit && (
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => handleStartCreate()}>
                            <HiOutlinePlus /> {isEn ? 'New' : '新建'}
                        </button>
                    )}
                </div>
                <div className="card-body">
                    {loading ? (
                        <div className="auto-loading-row text-sm text-muted">
                            <span className="spinner spinner-sm" aria-hidden="true" />
                            <span>{isEn ? 'Loading templates...' : '正在加载模板...'}</span>
                        </div>
                    ) : (
                        <div className="rule-template-list">
                            {templates.map((tpl) => {
                                const isSelected = !isCreating && selectedId === tpl.id;
                                return (
                                    <button
                                        key={tpl.id}
                                        type="button"
                                        aria-current={isSelected ? 'true' : undefined}
                                        className={`rule-template-item${isSelected ? ' is-selected' : ''}`}
                                        onClick={() => void handleSelect(tpl)}
                                    >
                                        <div className="rule-template-item-head">
                                            <span className="rule-template-item-name">{getLocalizedTemplateName(tpl, isEn)}</span>
                                            <div className="rule-template-item-badges">
                                                {tpl.isDefault && <span className="badge badge-success">{isEn ? 'Default' : '默认'}</span>}
                                                {tpl.builtin && <span className="badge badge-neutral">{isEn ? 'Built-in' : '内置'}</span>}
                                            </div>
                                        </div>
                                        <span className="rule-template-item-desc">{getLocalizedTemplateDescription(tpl, isEn)}</span>
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>

            {/* Right Editor + Live Compiler Column */}
            <div className="auto-panel-stack">
                <div className={`card${isBuiltinEditing ? ' rule-template-card--readonly' : ''}`}>
                    <div className="card-header">
                        <div>
                            <div className="modal-title-group">
                                <h2 className="card-title">
                                    {isCreating
                                        ? (isEn ? 'Create Custom Rule Template' : '新建自定义规则模板')
                                        : (getLocalizedTemplateName(draft, isEn) || (isEn ? 'Rule Template' : '规则模板详情'))}
                                </h2>
                                {isDirty && (
                                    <span className="modal-dirty-badge" role="status">
                                        {isEn ? 'Unsaved changes' : '未保存更改'}
                                    </span>
                                )}
                            </div>
                            <p className="text-xs text-muted mt-1">
                                {isBuiltinEditing
                                    ? (isEn ? 'Built-in preset is read-only. Toggle end-user visibility, set as default, or duplicate to edit.' : '内置预设只读；可开关用户自选、设为默认，或复制后自定义规则。')
                                    : (isEn ? 'Compiles into Mihomo (Clash) YAML, sing-box JSON, and Surge CONF.' : '保存后自动编译为 Mihomo (Clash)、sing-box 与 Surge 配置。')}
                            </p>
                        </div>
                        <div className="auto-actions-row">
                            {isBuiltinEditing && canEdit && (
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => void handleStartCreate(draft)}
                                >
                                    <HiOutlineDocumentDuplicate /> {isEn ? 'Duplicate & Customize' : '复制并自定义'}
                                </button>
                            )}
                            {!isCreating && !draft.isDefault && canEdit && (
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => handleSetDefault(draft.id)}
                                    disabled={saving}
                                >
                                    <HiOutlineStar /> {isEn ? 'Set Default' : '设为全局默认'}
                                </button>
                            )}
                            {!isCreating && !draft.builtin && canEdit && (
                                <button
                                    type="button"
                                    className="btn btn-danger btn-sm"
                                    onClick={() => handleDelete(draft)}
                                    disabled={saving}
                                >
                                    <HiOutlineTrash /> {isEn ? 'Delete' : '删除'}
                                </button>
                            )}
                            {canEdit && (
                                <button
                                    type="button"
                                    className="btn btn-primary btn-sm"
                                    onClick={handleSave}
                                    disabled={saving || (!isCreating && !isDirty)}
                                >
                                    {saving ? <span className="spinner" /> : <><HiOutlineCheck /> {isEn ? 'Save' : '保存模板'}</>}
                                </button>
                            )}
                        </div>
                    </div>

                    <div className="card-body auto-panel-stack">
                        <div className="auto-form-grid">
                            <div className="form-group mb-0">
                                <label htmlFor="rule-tpl-name" className="form-label">{isEn ? 'Template Name' : '模板名称'}</label>
                                <input
                                    id="rule-tpl-name"
                                    className="form-input"
                                    required
                                    value={isBuiltinEditing ? getLocalizedTemplateName(draft, isEn) : (draft.name || '')}
                                    disabled={isBuiltinEditing || !canEdit}
                                    placeholder={isEn ? 'e.g. Office Smart Split' : '例如：团队办公智能分流'}
                                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                                />
                            </div>
                            <div className="form-group mb-0">
                                <label htmlFor="rule-tpl-preset" className="form-label">{isEn ? 'Base Strategy' : '基础分流基线'}</label>
                                <select
                                    id="rule-tpl-preset"
                                    className="form-select"
                                    value={draft.basePreset || 'smart-routing'}
                                    disabled={isBuiltinEditing || !canEdit}
                                    onChange={(e) => setDraft({ ...draft, basePreset: e.target.value })}
                                >
                                    <option value="smart-routing">{isEn ? 'Smart Routing (CN Direct + Groups)' : '智能分流（国内直连 + 策略组）'}</option>
                                    <option value="global">{isEn ? 'Global Proxy' : '全局代理'}</option>
                                    <option value="direct-nodes">{isEn ? 'Minimal Auto-Select' : '纯净节点（自动测速）'}</option>
                                </select>
                            </div>
                        </div>

                        <div className="form-group mb-0">
                            <label htmlFor="rule-tpl-desc" className="form-label">{isEn ? 'Description' : '说明'}</label>
                            <input
                                id="rule-tpl-desc"
                                className="form-input"
                                value={isBuiltinEditing ? getLocalizedTemplateDescription(draft, isEn) : (draft.description || '')}
                                disabled={isBuiltinEditing || !canEdit}
                                placeholder={isEn ? 'Short note shown to operators and end users' : '简要说明该规则模板的适用场景'}
                                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                            />
                        </div>

                        <div className="auto-toggle-grid">
                            <label className="auto-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={draft.allowEndUserSelect !== false}
                                    disabled={!canEdit}
                                    onChange={(e) => setDraft({ ...draft, allowEndUserSelect: e.target.checked })}
                                />
                                <span className="auto-toggle-copy">
                                    <span className="auto-toggle-title">{isEn ? 'Publish to end-user portal' : '开放给终端用户自选'}</span>
                                    <span className="auto-toggle-desc">{isEn ? 'Users can select this preset on /subscriptions.' : '开启后普通用户可在个人订阅页切换使用该模板。'}</span>
                                </span>
                            </label>

                            <label className="auto-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={Boolean(draft.regionAutoGroup)}
                                    disabled={isBuiltinEditing || !canEdit}
                                    onChange={(e) => setDraft({ ...draft, regionAutoGroup: e.target.checked })}
                                />
                                <span className="auto-toggle-copy">
                                    <span className="auto-toggle-title">{isEn ? 'Auto-group nodes by region' : '按地区自动测速分组'}</span>
                                    <span className="auto-toggle-desc">{isEn ? 'Automatically creates HK/TW/JP/SG/US/EU url-test groups.' : '按国旗与节点名自动归类港/台/日/新/美/欧测速组。'}</span>
                                </span>
                            </label>

                            <label className="auto-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={Boolean(draft.featureGroups?.ai)}
                                    disabled={isBuiltinEditing || !canEdit}
                                    onChange={(e) => setDraft({
                                        ...draft,
                                        featureGroups: { ...(draft.featureGroups || {}), ai: e.target.checked },
                                    })}
                                />
                                <span className="auto-toggle-copy">
                                    <span className="auto-toggle-title">{isEn ? 'AI Service Group' : 'AI 服务独立分组'}</span>
                                    <span className="auto-toggle-desc">OpenAI / Claude / Gemini / Perplexity / Grok</span>
                                </span>
                            </label>

                            <label className="auto-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={Boolean(draft.featureGroups?.streaming)}
                                    disabled={isBuiltinEditing || !canEdit}
                                    onChange={(e) => setDraft({
                                        ...draft,
                                        featureGroups: { ...(draft.featureGroups || {}), streaming: e.target.checked },
                                    })}
                                />
                                <span className="auto-toggle-copy">
                                    <span className="auto-toggle-title">{isEn ? 'Streaming Media Group' : '流媒体独立分组'}</span>
                                    <span className="auto-toggle-desc">Netflix / YouTube / Disney+ / Spotify / TikTok</span>
                                </span>
                            </label>

                            <label className="auto-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={Boolean(draft.featureGroups?.telegram)}
                                    disabled={isBuiltinEditing || !canEdit}
                                    onChange={(e) => setDraft({
                                        ...draft,
                                        featureGroups: { ...(draft.featureGroups || {}), telegram: e.target.checked },
                                    })}
                                />
                                <span className="auto-toggle-copy">
                                    <span className="auto-toggle-title">{isEn ? 'Telegram Group' : 'Telegram 独立分组'}</span>
                                    <span className="auto-toggle-desc">Telegram domains + official IP CIDRs</span>
                                </span>
                            </label>

                            <label className="auto-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={Boolean(draft.enableTun)}
                                    disabled={isBuiltinEditing || !canEdit}
                                    onChange={(e) => setDraft({ ...draft, enableTun: e.target.checked })}
                                />
                                <span className="auto-toggle-copy">
                                    <span className="auto-toggle-title">{isEn ? 'Enable TUN mode' : '默认开启 TUN 虚拟网卡'}</span>
                                    <span className="auto-toggle-desc">{isEn ? 'Injects mixed-stack TUN configuration for Mihomo & sing-box.' : '为 Mihomo 与 sing-box 生成系统级 TUN 接管配置。'}</span>
                                </span>
                            </label>
                        </div>

                        {!isBuiltinEditing && (
                            <>
                                <div className="auto-form-grid">
                                    <div className="form-group mb-0">
                                        <label htmlFor="rule-tpl-dns" className="form-label">{isEn ? 'DNS Mode' : 'DNS 解析模式'}</label>
                                        <select
                                            id="rule-tpl-dns"
                                            className="form-select"
                                            value={draft.dnsMode || 'fake-ip'}
                                            disabled={!canEdit}
                                            onChange={(e) => setDraft({ ...draft, dnsMode: e.target.value })}
                                        >
                                            <option value="fake-ip">Fake-IP ({isEn ? 'Recommended' : '推荐'})</option>
                                            <option value="redir-host">Redir-Host</option>
                                        </select>
                                    </div>
                                    <div className="form-group mb-0 flex items-end">
                                        <label className="auto-toggle-item" style={{ width: '100%' }}>
                                            <input
                                                type="checkbox"
                                                checked={draft.enableIpv6 !== false}
                                                disabled={!canEdit}
                                                onChange={(e) => setDraft({ ...draft, enableIpv6: e.target.checked })}
                                            />
                                            <span className="auto-toggle-copy">
                                                <span className="auto-toggle-title">{isEn ? 'Enable IPv6' : '允许 IPv6 流量'}</span>
                                            </span>
                                        </label>
                                    </div>
                                </div>

                                <div className="auto-form-grid">
                                    <div className="form-group mb-0">
                                        <label htmlFor="rule-tpl-direct" className="form-label">
                                            {isEn ? 'Custom Direct Rules (one per line)' : '自定义直连规则（每行一条域名或 CIDR）'}
                                        </label>
                                        <textarea
                                            id="rule-tpl-direct"
                                            className="form-input font-mono text-xs"
                                            rows={4}
                                            disabled={!canEdit}
                                            value={directRulesText}
                                            placeholder={'company.internal\n10.20.0.0/16\nDOMAIN-KEYWORD,intranet'}
                                            onChange={(e) => setDirectRulesText(e.target.value)}
                                        />
                                    </div>
                                    <div className="form-group mb-0">
                                        <label htmlFor="rule-tpl-proxy" className="form-label">
                                            {isEn ? 'Custom Proxy Rules (one per line)' : '自定义强制代理规则（每行一条域名或 CIDR）'}
                                        </label>
                                        <textarea
                                            id="rule-tpl-proxy"
                                            className="form-input font-mono text-xs"
                                            rows={4}
                                            disabled={!canEdit}
                                            value={proxyRulesText}
                                            placeholder={'github.com\nDOMAIN-SUFFIX,dev.example.org'}
                                            onChange={(e) => setProxyRulesText(e.target.value)}
                                        />
                                    </div>
                                </div>

                                {draft.regionAutoGroup && (
                                    <div className="auto-panel-stack">
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="form-label mb-0">{isEn ? 'Region Auto-Group Patterns' : '地区分组匹配正则'}</span>
                                            {canEdit && (
                                                <button
                                                    type="button"
                                                    className="btn btn-secondary btn-sm"
                                                    onClick={() => setDraft({
                                                        ...draft,
                                                        regionGroups: [
                                                            ...(draft.regionGroups || []),
                                                            { id: `reg-${Date.now()}`, name: '', pattern: '' },
                                                        ],
                                                    })}
                                                >
                                                    <HiOutlinePlus /> {isEn ? 'Add Region' : '添加地区'}
                                                </button>
                                            )}
                                        </div>
                                        {(draft.regionGroups || []).map((reg: RegionGroup, idx: number) => {
                                            const regexErr = validationErrors.regionErrors[idx];
                                            let matchedServers: string[] = [];
                                            if (!regexErr && String(reg.pattern || '').trim() && serverMatchNames.length > 0) {
                                                try {
                                                    const re = new RegExp(reg.pattern, 'i');
                                                    matchedServers = serverMatchNames.filter((name) => re.test(name));
                                                } catch {
                                                    matchedServers = [];
                                                }
                                            }
                                            return (
                                            <div key={reg.id || idx} className="flex flex-col gap-1">
                                                <div className="rule-region-row">
                                                    <input
                                                        className="form-input form-input-sm"
                                                        value={reg.name}
                                                        disabled={!canEdit}
                                                        placeholder={isEn ? 'Group Name' : '分组名称'}
                                                        aria-label={isEn ? `Region name ${idx + 1}` : `地区名称 ${idx + 1}`}
                                                        onChange={(e) => {
                                                            const next = [...draft.regionGroups];
                                                            next[idx] = { ...reg, name: e.target.value };
                                                            setDraft({ ...draft, regionGroups: next });
                                                        }}
                                                    />
                                                    <input
                                                        className="form-input form-input-sm font-mono text-xs"
                                                        value={reg.pattern}
                                                        disabled={!canEdit}
                                                        placeholder="HK|Hong Kong"
                                                        aria-label={isEn ? `Region regex ${idx + 1}` : `地区匹配正则 ${idx + 1}`}
                                                        aria-invalid={Boolean(regexErr)}
                                                        onChange={(e) => {
                                                            const next = [...draft.regionGroups];
                                                            next[idx] = { ...reg, pattern: e.target.value };
                                                            setDraft({ ...draft, regionGroups: next });
                                                        }}
                                                    />
                                                    {canEdit && (
                                                        <button
                                                            type="button"
                                                            className="btn btn-secondary btn-sm"
                                                            aria-label={isEn ? 'Remove region' : '删除地区'}
                                                            onClick={() => {
                                                                const next = draft.regionGroups.filter((_: any, i: number) => i !== idx);
                                                                setDraft({ ...draft, regionGroups: next });
                                                            }}
                                                        >
                                                            <HiOutlineTrash />
                                                        </button>
                                                    )}
                                                </div>
                                                {regexErr ? (
                                                    <div className="text-xs text-danger" role="alert">{regexErr}</div>
                                                ) : serverMatchNames.length > 0 && String(reg.pattern || '').trim() ? (
                                                    <div className="text-xs text-muted">
                                                        {matchedServers.length > 0
                                                            ? (isEn
                                                                ? `Matches ${matchedServers.length} node(s): ${matchedServers.slice(0, 4).join(', ')}${matchedServers.length > 4 ? '…' : ''}`
                                                                : `匹配 ${matchedServers.length} 个节点：${matchedServers.slice(0, 4).join('、')}${matchedServers.length > 4 ? '…' : ''}`)
                                                            : (isEn ? 'Matches 0 current nodes' : '当前未命中任何已接入节点')}
                                                    </div>
                                                ) : null}
                                            </div>
                                            );
                                        })}
                                    </div>
                                )}

                                <details className="rule-expert-details">
                                    <summary>
                                        {isEn ? 'Expert Overrides (Mihomo YAML / sing-box JSON / Surge CONF)' : '专家级高级片段覆写（可选，保存前自动语法校验）'}
                                    </summary>
                                    <div className="auto-panel-stack mt-3">
                                        <div className="form-group mb-0">
                                            <label htmlFor="rule-tpl-yaml-override" className="form-label">Mihomo YAML Override</label>
                                            <textarea
                                                id="rule-tpl-yaml-override"
                                                className="form-input font-mono text-xs"
                                                rows={4}
                                                disabled={!canEdit}
                                                aria-invalid={Boolean(validationErrors.mihomoYamlError)}
                                                value={draft.mihomoOverrideYaml || ''}
                                                placeholder={'log-level: warning\nrules:\n  - DOMAIN,custom.example.com,DIRECT'}
                                                onChange={(e) => setDraft({ ...draft, mihomoOverrideYaml: e.target.value })}
                                            />
                                            {validationErrors.mihomoYamlError && (
                                                <div className="text-xs text-danger mt-1" role="alert">{validationErrors.mihomoYamlError}</div>
                                            )}
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="rule-tpl-sb-override" className="form-label">sing-box JSON Override</label>
                                            <textarea
                                                id="rule-tpl-sb-override"
                                                className="form-input font-mono text-xs"
                                                rows={4}
                                                disabled={!canEdit}
                                                aria-invalid={Boolean(validationErrors.singboxJsonError)}
                                                value={draft.singboxOverrideJson || ''}
                                                placeholder={'{"log":{"level":"warn"}}'}
                                                onChange={(e) => setDraft({ ...draft, singboxOverrideJson: e.target.value })}
                                            />
                                            {validationErrors.singboxJsonError && (
                                                <div className="text-xs text-danger mt-1" role="alert">{validationErrors.singboxJsonError}</div>
                                            )}
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="rule-tpl-surge-override" className="form-label">Surge CONF Override</label>
                                            <textarea
                                                id="rule-tpl-surge-override"
                                                className="form-input font-mono text-xs"
                                                rows={3}
                                                disabled={!canEdit}
                                                value={draft.surgeOverrideConf || ''}
                                                placeholder={'[Rule]\nDOMAIN,custom.example.com,DIRECT'}
                                                onChange={(e) => setDraft({ ...draft, surgeOverrideConf: e.target.value })}
                                            />
                                        </div>
                                    </div>
                                </details>
                            </>
                        )}
                    </div>
                </div>

                {/* Live Compiled Config Preview */}
                <div className="card">
                    <div className="card-header">
                        <div className="flex items-center gap-2">
                            <HiOutlineCodeBracket />
                            <h2 className="card-title">{isEn ? 'Live Compiled Config Preview' : '实时编译配置预览'}</h2>
                        </div>
                        <div className="auto-actions-row">
                            {previewUserOptions.length > 0 && (
                                <select
                                    className="form-select form-select-sm"
                                    aria-label={isEn ? 'Preview user' : '选择预览用户'}
                                    value={selectedPreviewEmail}
                                    onChange={(e) => {
                                        const nextEmail = e.target.value;
                                        setSelectedPreviewEmail(nextEmail);
                                        if (previewResult) {
                                            void handlePreviewCompile(previewFormat, nextEmail);
                                        }
                                    }}
                                >
                                    <option value="">{isEn ? 'Sample Nodes' : '示例节点（默认）'}</option>
                                    {previewUserOptions.map((item) => (
                                        <option key={item.email} value={item.email}>{item.label}</option>
                                    ))}
                                </select>
                            )}
                            <select
                                className="form-select form-select-sm"
                                aria-label={isEn ? 'Preview format' : '预览客户端格式'}
                                value={previewFormat}
                                onChange={(e) => {
                                    const nextFmt = e.target.value as 'clash' | 'singbox' | 'surge';
                                    setPreviewFormat(nextFmt);
                                    void handlePreviewCompile(nextFmt);
                                }}
                            >
                                <option value="clash">Mihomo / Clash YAML</option>
                                <option value="singbox">sing-box JSON</option>
                                <option value="surge">Surge CONF</option>
                            </select>
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => handlePreviewCompile(previewFormat)}
                                disabled={previewLoading}
                            >
                                {previewLoading ? <span className="spinner" /> : <><HiOutlineArrowPath /> {isEn ? 'Compile Preview' : '实时编译预览'}</>}
                            </button>
                            {previewResult?.content && (
                                <CopyFeedbackButton
                                    className="btn btn-secondary btn-sm"
                                    text={previewResult.content}
                                    successText={isEn ? 'Config copied' : '配置已复制'}
                                >
                                    {isEn ? 'Copy' : '复制'}
                                </CopyFeedbackButton>
                            )}
                        </div>
                    </div>
                    <div className="card-body">
                        {!previewResult ? (
                            <p className="text-sm text-muted">
                                {isEn
                                    ? 'Click "Compile Preview" to verify the exact rendered YAML/JSON/CONF before publishing.'
                                    : '点击「实时编译预览」即可查看当前模板草稿生成的真实客户端配置文件。'}
                            </p>
                        ) : (
                            <div className="auto-panel-stack">
                                <div className="text-xs text-muted">
                                    {previewResult.usedSampleLinks || !(selectedPreviewEmail || previewEmail)
                                        ? (isEn ? 'Rendered using sample HK/JP/US preview nodes.' : '当前用户无活跃节点，已使用 HK/JP/US 示例节点渲染预览。')
                                        : (isEn ? `Rendered using ${previewResult.linkCount} live links for ${selectedPreviewEmail || previewEmail}.` : `已基于 ${selectedPreviewEmail || previewEmail} 的 ${previewResult.linkCount} 条真实订阅节点实时编译。`)}
                                </div>
                                {Array.isArray(previewResult.warnings) && previewResult.warnings.length > 0 && (
                                    <div className="p-3 rounded border border-warning bg-surface-soft text-xs flex flex-col gap-1" role="status">
                                        <div className="font-semibold text-warning flex items-center gap-1">
                                            <HiOutlineExclamationTriangle aria-hidden="true" />
                                            <span>{isEn ? 'Compatibility Warnings' : '兼容性提示'}</span>
                                        </div>
                                        {previewResult.warnings.map((warn, idx) => (
                                            <div key={idx} className="text-muted">• {warn}</div>
                                        ))}
                                    </div>
                                )}
                                <pre
                                    className="rule-preview-code"
                                    tabIndex={0}
                                    aria-label={isEn ? 'Compiled configuration preview' : '编译后的配置预览'}
                                >
                                    {previewResult.content}
                                </pre>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
