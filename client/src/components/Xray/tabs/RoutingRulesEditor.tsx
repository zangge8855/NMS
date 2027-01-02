import React, { useState, useEffect } from 'react';
import XrayJsonEditor from '../XrayJsonEditor';
import EmptyState from '../../UI/EmptyState';
import { HiOutlineCodeBracket, HiOutlineSquares2X2, HiOutlinePlus, HiOutlineTrash, HiOutlineArrowUp, HiOutlineArrowDown } from 'react-icons/hi2';
import toast from 'react-hot-toast';

function sanitizeRoutingRule(rule: any) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return rule;
    const next: Record<string, any> = {};
    Object.entries(rule).forEach(([key, val]) => {
        if (Array.isArray(val) && val.length === 0) return;
        next[key] = val;
    });
    return next;
}

function sanitizeRoutingConfig(rawConfig: any) {
    if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) return rawConfig;
    if (!Array.isArray(rawConfig.rules)) return rawConfig;
    return {
        ...rawConfig,
        rules: rawConfig.rules.map(sanitizeRoutingRule),
    };
}

export default function RoutingRulesEditor({ locale = 'zh-CN', value, onSave, saving = false, onDirtyChange }: {
    locale?: string;
    value?: any;
    onSave: (payload: any) => void;
    saving?: boolean;
    onDirtyChange?: (dirty: boolean) => void;
}) {
    const [mode, setMode] = useState('visual'); // 'visual' or 'json'
    const [config, setConfig] = useState(() => {
        try {
            return typeof value === 'object' && value !== null ? structuredClone(value) : { domainStrategy: 'AsIs', rules: [] };
        } catch {
            return { domainStrategy: 'AsIs', rules: [] };
        }
    });

    const [jsonText, setJsonText] = useState('');
    const [rawInputs, setRawInputs] = useState({});
    const initialSerialized = React.useMemo(() => {
        try {
            return JSON.stringify(value && typeof value === 'object' ? value : { domainStrategy: 'AsIs', rules: [] });
        } catch {
            return '';
        }
    }, [value]);

    useEffect(() => {
        if (mode !== 'visual') return;
        try {
            onDirtyChange?.(JSON.stringify(config) !== initialSerialized);
        } catch {
            onDirtyChange?.(false);
        }
    }, [config, initialSerialized, mode, onDirtyChange]);

    useEffect(() => () => {
        onDirtyChange?.(false);
    }, [onDirtyChange]);

    useEffect(() => {
        try {
            if (value && typeof value === 'object') {
                setConfig(structuredClone(value));
            } else {
                setConfig({ domainStrategy: 'AsIs', rules: [] });
            }
            setRawInputs({});
        } catch {
            setConfig({ domainStrategy: 'AsIs', rules: [] });
            setRawInputs({});
        }
    }, [value]);

    const handleSwitchToVisual = () => {
        if (mode === 'json' && jsonText) {
            try {
                const parsed = JSON.parse(jsonText);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    setConfig(parsed);
                } else {
                    toast.error(locale === 'en-US' ? 'JSON must be a non-array object.' : 'JSON 必须为非数组对象。');
                    return;
                }
            } catch (err) {
                toast.error(locale === 'en-US' ? `Invalid JSON: ${err.message}` : `JSON 无效: ${err.message}`);
                return;
            }
        }
        setMode('visual');
    };

    const handleSwitchToJSON = () => {
        setJsonText(JSON.stringify(config, null, 2));
        setMode('json');
    };

    const handleVisualSave = () => {
        onSave(sanitizeRoutingConfig(config));
    };

    const addRule = () => {
        const newRules = [...(config.rules || [])];
        newRules.push({ type: 'field', outboundTag: 'direct' });
        setConfig({ ...config, rules: newRules });
    };

    const removeRule = (index) => {
        const newRules = [...(config.rules || [])];
        newRules.splice(index, 1);
        setRawInputs({});
        setConfig({ ...config, rules: newRules });
    };

    const moveRule = (index, direction) => {
        const newRules = [...(config.rules || [])];
        if (direction === -1 && index > 0) {
            const temp = newRules[index];
            newRules[index] = newRules[index - 1];
            newRules[index - 1] = temp;
        } else if (direction === 1 && index < newRules.length - 1) {
            const temp = newRules[index];
            newRules[index] = newRules[index + 1];
            newRules[index + 1] = temp;
        }
        setRawInputs({});
        setConfig({ ...config, rules: newRules });
    };

    const updateRule = (index, field, val) => {
        const newRules = [...(config.rules || [])];
        const nextRule = { ...(newRules[index] || {}) };
        if (field === 'domain' || field === 'ip' || field === 'inboundTag' || field === 'protocol') {
            setRawInputs((prev) => ({ ...prev, [`${index}:${field}`]: val }));
            const arr = val.split(',').map(s => s.trim()).filter(Boolean);
            if (arr.length > 0) {
                nextRule[field] = arr;
            } else {
                delete nextRule[field];
            }
        } else if (field === 'port' || field === 'network') {
            const trimmed = String(val || '').trim();
            if (trimmed) {
                nextRule[field] = trimmed;
            } else {
                delete nextRule[field];
            }
        } else {
            nextRule[field] = val;
        }
        newRules[index] = nextRule;
        setConfig({ ...config, rules: newRules });
    };

    const getRuleArrayInput = (rule, index, field) => {
        const rawKey = `${index}:${field}`;
        if (Object.prototype.hasOwnProperty.call(rawInputs, rawKey)) {
            return rawInputs[rawKey];
        }
        return (rule?.[field] || []).join(', ');
    };

    const clearRawInput = (index, field) => {
        const rawKey = `${index}:${field}`;
        setRawInputs((prev) => {
            if (!Object.prototype.hasOwnProperty.call(prev, rawKey)) return prev;
            const next = { ...prev };
            delete next[rawKey];
            return next;
        });
    };

    return (
        <div className="xray-routing-editor">
            <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
                <h3 className="text-lg font-medium text-primary">{locale === 'en-US' ? 'Routing Rules' : '路由规则'}</h3>
                <div className="btn-group" role="group" aria-label={locale === 'en-US' ? 'Editor mode' : '编辑模式'}>
                    <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        aria-pressed={mode === 'visual'}
                        onClick={handleSwitchToVisual}
                    >
                        <HiOutlineSquares2X2 className="mr-1" /> {locale === 'en-US' ? 'Visual' : '可视化'}
                    </button>
                    <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        aria-pressed={mode === 'json'}
                        onClick={handleSwitchToJSON}
                    >
                        <HiOutlineCodeBracket className="mr-1" /> {locale === 'en-US' ? 'JSON' : '代码'}
                    </button>
                </div>
            </div>

            {mode === 'json' ? (
                <XrayJsonEditor
                    locale={locale}
                    label=""
                    description={
                        locale === 'en-US'
                            ? 'Update the routing block (rules, domainStrategy, balancers). The api rule is automatically kept first by the server.'
                            : '更新 routing 段（rules、domainStrategy、balancers）。服务端会确保 api 规则保持在第一条。'
                    }
                    initialValue={config}
                    onChangeText={setJsonText}
                    onDirtyChange={onDirtyChange}
                    onSave={(parsed) => onSave(sanitizeRoutingConfig(parsed))}
                    saving={saving}
                    hint="Schema: { domainStrategy?, rules: [...], balancers: [...] }"
                />
            ) : (
                <div className="visual-routing-container">
                    <div className="form-group mb-6">
                        <label htmlFor="routing-rules-editor-config-domain-strategy" className="form-label">{locale === 'en-US' ? 'Domain Strategy' : '域名解析策略（domainStrategy）'}</label>
                        <select id="routing-rules-editor-config-domain-strategy" name="routingRulesEditorConfigDomainStrategy"
                            className="form-select"
                            value={config.domainStrategy || 'AsIs'}
                            onChange={(e) => setConfig({ ...config, domainStrategy: e.target.value })}
                        >
                            <option value="AsIs">AsIs</option>
                            <option value="IPIfNonMatch">IPIfNonMatch</option>
                            <option value="IPOnDemand">IPOnDemand</option>
                        </select>
                    </div>

                    <div className="rules-list mb-6">
                        <div className="flex items-center justify-between mb-3">
                            <span className="form-label mb-0">{locale === 'en-US' ? 'Rules' : '路由规则列表'}</span>
                            <button type="button" className="btn btn-sm btn-secondary" onClick={addRule}>
                                <HiOutlinePlus className="mr-1" /> {locale === 'en-US' ? 'Add Rule' : '添加规则'}
                            </button>
                        </div>

                        {(!config.rules || config.rules.length === 0) ? (
                            <EmptyState
                                size="compact"
                                hideIcon
                                surface
                                title={locale === 'en-US' ? 'No rules defined' : '暂无路由规则'}
                            />
                        ) : (
                            <div className="flex flex-col gap-3">
                                {config.rules.map((rule, index) => (
                                    <div key={index} className="p-4 bg-[var(--surface-panel-soft)] border border-[var(--border-color)] rounded-lg relative">
                                        <div className="flex flex-col sm:flex-row sm:items-end gap-3 mb-3">
                                            <div className="flex-1 min-w-0">
                                                <label htmlFor={`routing-rules-editor-e-g-block-direct-proxy-${index}`} className="block text-xs text-muted mb-1">{locale === 'en-US' ? 'Outbound Tag' : '目标出站（outboundTag）'}</label>
                                                <input id={`routing-rules-editor-e-g-block-direct-proxy-${index}`} name={`routingRulesEditorEGBlockDirectProxy-${index}`}
                                                    type="text"
                                                    className="form-input form-input-sm"
                                                    value={rule.outboundTag || ''}
                                                    onChange={(e) => updateRule(index, 'outboundTag', e.target.value)}
                                                    placeholder="e.g. block, direct, proxy"
                                                />
                                            </div>
                                            <div className="flex-none shrink-0">
                                                <div className="flex items-center gap-1">
                                                    <button
                                                        type="button"
                                                        className="btn btn-sm btn-icon btn-secondary"
                                                        onClick={() => moveRule(index, -1)}
                                                        disabled={index === 0}
                                                        title={locale === 'en-US' ? 'Move Up' : '上移'}
                                                        aria-label={locale === 'en-US' ? 'Move Up' : '上移'}
                                                    >
                                                        <HiOutlineArrowUp />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="btn btn-sm btn-icon btn-secondary"
                                                        onClick={() => moveRule(index, 1)}
                                                        disabled={index === config.rules.length - 1}
                                                        title={locale === 'en-US' ? 'Move Down' : '下移'}
                                                        aria-label={locale === 'en-US' ? 'Move Down' : '下移'}
                                                    >
                                                        <HiOutlineArrowDown />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="btn btn-sm btn-icon btn-danger ml-2"
                                                        onClick={() => removeRule(index)}
                                                        title={locale === 'en-US' ? 'Remove' : '删除'}
                                                        aria-label={locale === 'en-US' ? 'Remove' : '删除'}
                                                    >
                                                        <HiOutlineTrash />
                                                    </button>
                                                </div>
                                            </div>
                                        </div>
                                        <div className="flex flex-col sm:flex-row gap-3 mb-3">
                                            <div className="flex-1 min-w-0">
                                                <label htmlFor={`routing-rules-editor-e-g-geosite-google-domain-example-c-${index}`} className="block text-xs text-muted mb-1">{locale === 'en-US' ? 'Domains (Comma separated)' : '域名匹配 (domain) - 逗号分隔'}</label>
                                                <input id={`routing-rules-editor-e-g-geosite-google-domain-example-c-${index}`} name={`routingRulesEditorEGGeositeGoogleDomainExampleC-${index}`}
                                                    type="text"
                                                    className="form-input form-input-sm"
                                                    value={getRuleArrayInput(rule, index, 'domain')}
                                                    onChange={(e) => updateRule(index, 'domain', e.target.value)}
                                                    onBlur={() => clearRawInput(index, 'domain')}
                                                    placeholder="e.g. geosite:google, domain:example.com"
                                                />
                                            </div>
                                            <div className="flex-1 min-w-0">
                                                <label htmlFor={`routing-rules-editor-e-g-geoip-cn-8-8-8-8-${index}`} className="block text-xs text-muted mb-1">{locale === 'en-US' ? 'IPs (Comma separated)' : 'IP 匹配 (ip) - 逗号分隔'}</label>
                                                <input id={`routing-rules-editor-e-g-geoip-cn-8-8-8-8-${index}`} name={`routingRulesEditorEGGeoipCn8888-${index}`}
                                                    type="text"
                                                    className="form-input form-input-sm"
                                                    value={getRuleArrayInput(rule, index, 'ip')}
                                                    onChange={(e) => updateRule(index, 'ip', e.target.value)}
                                                    onBlur={() => clearRawInput(index, 'ip')}
                                                    placeholder="e.g. geoip:cn, 8.8.8.8"
                                                />
                                            </div>
                                        </div>
                                        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
                                            <div>
                                                <label htmlFor={`routing-rules-editor-e-g-inbound-443-${index}`} className="block text-xs text-muted mb-1">{locale === 'en-US' ? 'Inbound Tags (inboundTag)' : '入站标签 (inboundTag)'}</label>
                                                <input id={`routing-rules-editor-e-g-inbound-443-${index}`} name={`routingRulesEditorEGInbound443-${index}`}
                                                    type="text"
                                                    className="form-input form-input-sm"
                                                    value={getRuleArrayInput(rule, index, 'inboundTag')}
                                                    onChange={(e) => updateRule(index, 'inboundTag', e.target.value)}
                                                    onBlur={() => clearRawInput(index, 'inboundTag')}
                                                    placeholder="e.g. inbound-443"
                                                />
                                            </div>
                                            <div>
                                                <label htmlFor={`routing-rules-editor-e-g-bittorrent-tls-http-${index}`} className="block text-xs text-muted mb-1">{locale === 'en-US' ? 'Protocols (protocol)' : '协议匹配 (protocol)'}</label>
                                                <input id={`routing-rules-editor-e-g-bittorrent-tls-http-${index}`} name={`routingRulesEditorEGBittorrentTlsHttp-${index}`}
                                                    type="text"
                                                    className="form-input form-input-sm"
                                                    value={getRuleArrayInput(rule, index, 'protocol')}
                                                    onChange={(e) => updateRule(index, 'protocol', e.target.value)}
                                                    onBlur={() => clearRawInput(index, 'protocol')}
                                                    placeholder="e.g. bittorrent, tls, http"
                                                />
                                            </div>
                                            <div>
                                                <label htmlFor={`routing-rules-editor-e-g-53-443-1000-2000-${index}`} className="block text-xs text-muted mb-1">{locale === 'en-US' ? 'Ports (port)' : '端口范围 (port)'}</label>
                                                <input id={`routing-rules-editor-e-g-53-443-1000-2000-${index}`} name={`routingRulesEditorEG5344310002000-${index}`}
                                                    type="text"
                                                    className="form-input form-input-sm"
                                                    value={rule.port || ''}
                                                    onChange={(e) => updateRule(index, 'port', e.target.value)}
                                                    placeholder="e.g. 53, 443, 1000-2000"
                                                />
                                            </div>
                                            <div>
                                                <label htmlFor={`routing-rules-editor-network-${index}`} className="block text-xs text-muted mb-1">{locale === 'en-US' ? 'Network (network)' : '传输协议 (network)'}</label>
                                                <select id={`routing-rules-editor-network-${index}`} name={`routingRulesEditorNetwork-${index}`}
                                                    className="form-select form-select-sm"
                                                    value={rule.network || ''}
                                                    onChange={(e) => updateRule(index, 'network', e.target.value)}
                                                >
                                                    <option value="">{locale === 'en-US' ? 'Any (TCP/UDP)' : '不限 (TCP/UDP)'}</option>
                                                    <option value="tcp">TCP</option>
                                                    <option value="udp">UDP</option>
                                                    <option value="tcp,udp">TCP + UDP</option>
                                                </select>
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>

                    <div className="flex justify-end pt-4 border-t border-[var(--border-color)]">
                        <button type="button" className="btn btn-primary" onClick={handleVisualSave} disabled={saving}>
                            {saving ? (locale === 'en-US' ? 'Saving...' : '保存中...') : (locale === 'en-US' ? 'Save Changes' : '保存设置')}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}
