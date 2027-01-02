import React, { useMemo } from 'react';
import { useI18n } from '../../contexts/LanguageContext';

export const PLATFORM_TOOL_KEYS: Record<string, string[]> = {
    windows: ['clash-verge', 'mihomo-party', 'flclash', 'v2rayn', 'happ', 'hiddify', 'singbox'],
    macos: ['clash-verge', 'mihomo-party', 'flclash', 'surge', 'stash', 'happ', 'singbox'],
    android: ['flclash', 'v2rayng', 'nekobox-android', 'cmfa', 'happ', 'hiddify', 'singbox', 'karing'],
    ios: ['shadowrocket', 'stash', 'surge', 'loon', 'egern', 'happ', 'singbox', 'karing'],
    linux: ['clash-verge', 'flclash', 'nekobox-windows', 'hiddify', 'singbox'],
    router: ['openclash', 'passwall', 'shellcrash', 'homeproxy'],
};

function buildToolLookup(items = []) {
    const map = new Map();
    items.forEach((item) => {
        if (String(item?.url || '').trim()) {
            map.set(item.key, {
                key: item.key,
                label: item.label,
                url: item.url,
            });
        }
        if (Array.isArray(item?.links)) {
            item.links.forEach((link) => {
                if (!String(link?.url || '').trim()) return;
                map.set(link.key, {
                    key: link.key,
                    label: link.label,
                    url: link.url,
                    group: item.label,
                });
            });
        }
    });
    return map;
}

function buildProfileLookup(bundle, labelOverrides = {}) {
    const profiles = Array.isArray(bundle?.availableProfiles) ? bundle.availableProfiles : [];
    return new Map(profiles.map((item) => [
        item.key,
        {
            ...item,
            label: labelOverrides[item.key] || item.label,
        },
    ]));
}

function buildQuickActionLookup(items = []) {
    return new Map((Array.isArray(items) ? items : []).map((item) => [item.key, item]));
}

function hasSection(sections = [], key) {
    return Array.isArray(sections) ? sections.includes(key) : false;
}

function buildLinks(toolLookup, keys = []) {
    return keys
        .map((key) => toolLookup.get(key))
        .filter(Boolean);
}

function buildRule(toolLookup, profileLookup, toolKeys = [], profileKey, profileLabelOverride = '') {
    const tools = toolKeys
        .map((key) => toolLookup.get(key)?.label)
        .filter(Boolean);
    const profileLabel = String(profileLabelOverride || profileLookup.get(profileKey)?.label || '').trim();
    if (!tools.length || !profileLabel) return null;
    return {
        key: `${toolKeys.join('-')}::${profileKey}`,
        tools,
        profileLabel,
    };
}

export default function SubscriptionClientLinks({
    bundle,
    sections = ['devices'],
    compact = false,
    showHeading = true,
    showImportMethods = true,
    profileLabelOverrides = {},
    platformFilter = 'all',
    detectedPlatform = null,
}: {
    bundle: any;
    sections?: string[];
    compact?: boolean;
    showHeading?: boolean;
    showImportMethods?: boolean;
    profileLabelOverrides?: Record<string, string>;
    platformFilter?: string;
    detectedPlatform?: string | null;
}) {
    const { locale } = useI18n();
    const copy = useMemo(() => (
        locale === 'en-US'
            ? {
                sectionTitle: 'Client Downloads',
                sectionCaption: 'Install a client for your device, then import the config above.',
                downloads: 'Client Downloads',
                recommended: 'Recommended Config',
                importMethod: 'Import Method',
                copyAddress: 'Copy the URL above to import manually.',
            }
            : {
                sectionTitle: '客户端下载',
                sectionCaption: '按设备选择客户端下载并导入配置。',
                downloads: '客户端下载',
                recommended: '推荐配置文件',
                importMethod: '导入方式',
                copyAddress: '可复制上方地址手动导入。',
            }
    ), [locale]);
    const quickActions = useMemo(() => (Array.isArray(bundle?.importActions)
        ? bundle.importActions.filter((item) => (
            String(item?.href || '').trim()
            || (Array.isArray(item?.actions) && item.actions.some((action) => String(action?.href || '').trim()))
        ))
        : []), [bundle]);
    const toolSites = useMemo(() => (Array.isArray(bundle?.toolSites)
        ? bundle.toolSites.filter((item) => (
            String(item?.url || '').trim()
            || (Array.isArray(item?.links) && item.links.some((link) => String(link?.url || '').trim()))
        ))
        : []), [bundle]);
    const toolLookup = useMemo(() => buildToolLookup(toolSites), [toolSites]);
    const quickActionLookup = useMemo(() => buildQuickActionLookup(quickActions), [quickActions]);
    const profileLookup = useMemo(
        () => buildProfileLookup(bundle, profileLabelOverrides),
        [bundle, profileLabelOverrides]
    );

    const isEn = locale === 'en-US';
    const universalProfileLabel = isEn ? 'Universal (Base64)' : '通用订阅 (Base64)';
    const clashProfileLabel = 'Clash / Mihomo';
    const surgeProfileLabel = isEn ? 'Surge Profile' : 'Surge 配置';
    const singboxProfileLabel = 'sing-box JSON';
    const deviceGuides = useMemo(() => ([
        {
            key: 'windows',
            title: 'Windows',
            summary: '',
            badge: isEn ? 'PC / Desktop' : 'PC / 桌面端',
            appLinks: buildLinks(toolLookup, ['clash-verge', 'mihomo-party', 'flclash', 'v2rayn', 'happ', 'hiddify', 'singbox']),
            profileRules: [
                buildRule(toolLookup, profileLookup, ['clash-verge', 'mihomo-party', 'flclash'], 'clash', clashProfileLabel),
                buildRule(toolLookup, profileLookup, ['v2rayn', 'happ'], 'v2rayn', universalProfileLabel),
                buildRule(toolLookup, profileLookup, ['hiddify', 'singbox'], 'singbox', singboxProfileLabel),
            ].filter(Boolean),
            quickKeys: ['clash-family', 'hiddify', 'happ'],
        },
        {
            key: 'macos',
            title: 'macOS',
            summary: '',
            badge: isEn ? 'Mac / Desktop' : 'Mac / 桌面端',
            appLinks: buildLinks(toolLookup, ['clash-verge', 'mihomo-party', 'flclash', 'surge', 'stash', 'happ', 'singbox']),
            profileRules: [
                buildRule(toolLookup, profileLookup, ['clash-verge', 'mihomo-party', 'flclash', 'stash'], 'clash', clashProfileLabel),
                buildRule(toolLookup, profileLookup, ['surge'], 'surge', surgeProfileLabel),
                buildRule(toolLookup, profileLookup, ['happ'], 'happ', 'Happ'),
                buildRule(toolLookup, profileLookup, ['singbox'], 'singbox', singboxProfileLabel),
            ].filter(Boolean),
            quickKeys: ['clash-family', 'surge', 'happ'],
        },
        {
            key: 'android',
            title: 'Android',
            summary: '',
            badge: isEn ? 'Android / Mobile' : '安卓 / 移动端',
            appLinks: buildLinks(toolLookup, ['flclash', 'v2rayng', 'nekobox-android', 'cmfa', 'happ', 'hiddify', 'singbox', 'karing']),
            profileRules: [
                buildRule(toolLookup, profileLookup, ['flclash', 'cmfa'], 'clash', clashProfileLabel),
                buildRule(toolLookup, profileLookup, ['v2rayng', 'nekobox-android'], 'v2rayn', universalProfileLabel),
                buildRule(toolLookup, profileLookup, ['happ'], 'happ', 'Happ'),
                buildRule(toolLookup, profileLookup, ['hiddify', 'singbox', 'karing'], 'singbox', singboxProfileLabel),
            ].filter(Boolean),
            quickKeys: ['v2rayng', 'happ', 'hiddify', 'karing'],
        },
        {
            key: 'ios',
            title: 'iPhone / iPad',
            summary: '',
            badge: isEn ? 'iOS / Mobile' : 'iOS / 移动端',
            appLinks: buildLinks(toolLookup, ['shadowrocket', 'stash', 'surge', 'loon', 'egern', 'happ', 'singbox', 'karing']),
            profileRules: [
                buildRule(toolLookup, profileLookup, ['stash'], 'clash', clashProfileLabel),
                buildRule(toolLookup, profileLookup, ['shadowrocket'], 'v2rayn', universalProfileLabel),
                buildRule(toolLookup, profileLookup, ['happ'], 'happ', 'Happ'),
                buildRule(toolLookup, profileLookup, ['surge', 'loon', 'egern'], 'surge', surgeProfileLabel),
                buildRule(toolLookup, profileLookup, ['singbox', 'karing'], 'singbox', singboxProfileLabel),
            ].filter(Boolean),
            quickKeys: ['shadowrocket', 'happ', 'clash-family', 'surge', 'loon', 'singbox', 'karing'],
        },
        {
            key: 'linux',
            title: 'Linux',
            summary: '',
            badge: isEn ? 'Linux / Server' : 'Linux / 服务器',
            appLinks: buildLinks(toolLookup, ['clash-verge', 'flclash', 'nekobox-windows', 'hiddify', 'singbox']),
            profileRules: [
                buildRule(toolLookup, profileLookup, ['clash-verge', 'flclash'], 'clash', clashProfileLabel),
                buildRule(toolLookup, profileLookup, ['nekobox-windows'], 'v2rayn', universalProfileLabel),
                buildRule(toolLookup, profileLookup, ['hiddify', 'singbox'], 'singbox', singboxProfileLabel),
            ].filter(Boolean),
            quickKeys: [],
        },
        {
            key: 'router',
            title: isEn ? 'Routers & OpenWrt' : '路由器 / 软路由',
            summary: '',
            badge: isEn ? 'Gateway / Router' : '网关 / 路由器',
            appLinks: buildLinks(toolLookup, ['openclash', 'passwall', 'shellcrash', 'homeproxy']),
            profileRules: [
                buildRule(toolLookup, profileLookup, ['openclash', 'shellcrash'], 'clash', clashProfileLabel),
                buildRule(toolLookup, profileLookup, ['passwall'], 'v2rayn', universalProfileLabel),
                buildRule(toolLookup, profileLookup, ['homeproxy'], 'singbox', singboxProfileLabel),
            ].filter(Boolean),
            quickKeys: [],
        },
    ]), [clashProfileLabel, isEn, profileLookup, singboxProfileLabel, surgeProfileLabel, toolLookup, universalProfileLabel]);

    const visibleDeviceGuides = useMemo(() => {
        const filtered = deviceGuides.filter((guide) => {
            if (platformFilter && platformFilter !== 'all' && guide.key !== platformFilter) return false;
            return guide.appLinks.length > 0 || guide.profileRules.length > 0;
        });
        if (!detectedPlatform || (platformFilter && platformFilter !== 'all')) return filtered;
        return [...filtered].sort((a, b) => {
            if (a.key === detectedPlatform && b.key !== detectedPlatform) return -1;
            if (b.key === detectedPlatform && a.key !== detectedPlatform) return 1;
            return 0;
        });
    }, [detectedPlatform, deviceGuides, platformFilter]);

    if (quickActions.length === 0 && toolSites.length === 0) return null;

    return (
        <div className={`subscription-client-links${compact ? ' subscription-client-links--compact' : ''}`}>
            {hasSection(sections, 'devices') && (
                <div className="subscription-client-links-section">
                    {showHeading && (
                            <div className="subscription-client-links-heading">
                            <div className="subscription-client-links-title">{copy.sectionTitle}</div>
                            <div className="subscription-client-links-caption">{copy.sectionCaption}</div>
                        </div>
                    )}
                    <div className={`subscription-device-grid${visibleDeviceGuides.length === 1 ? ' is-single' : ''}`}>
                        {visibleDeviceGuides.map((item) => {
                            const isDetectedDevice = Boolean(detectedPlatform && item.key === detectedPlatform);
                            const quickItems = item.quickKeys
                                .map((key) => quickActionLookup.get(key))
                                .filter(Boolean)
                                .map((action) => {
                                    if (Array.isArray(action?.actions)) {
                                        return action.actions.find((subAction) => subAction.key === 'clash') || action.actions[0] || null;
                                    }
                                    return action;
                                })
                                .filter((action) => String(action?.href || '').trim());

                            return (
                                <div key={item.key} className={`subscription-device-card${compact ? ' subscription-device-card--compact' : ''}${isDetectedDevice ? ' is-current-device' : ''}`}>
                                    <div className="subscription-device-card-head">
                                        <div className="subscription-device-title-row">
                                            <div className="subscription-device-title">
                                                {item.title}
                                                {isDetectedDevice ? (
                                                    <span className="subscription-device-current-note">
                                                        {isEn ? 'Current device' : '当前设备'}
                                                    </span>
                                                ) : null}
                                            </div>
                                            {item.badge && <span className="badge badge-neutral">{item.badge}</span>}
                                        </div>
                                        {!compact && item.summary ? <div className="subscription-device-text">{item.summary}</div> : null}
                                    </div>
                                    {compact ? (
                                        <div className="subscription-device-compact-layout">
                                            <div className="subscription-device-compact-row">
                                                <div className="subscription-device-compact-label">{copy.downloads}</div>
                                                <div className="subscription-device-actions subscription-device-actions--downloads">
                                                    {item.appLinks.map((link) => (
                                                        <a
                                                            key={link.key}
                                                            href={link.url}
                                                            target="_blank"
                                                            rel="noreferrer"
                                                            className="btn btn-secondary btn-sm subscription-device-download-btn"
                                                        >
                                                            {link.label}
                                                        </a>
                                                    ))}
                                                </div>
                                            </div>
                                            <div className="subscription-device-compact-row">
                                                <div className="subscription-device-compact-label">{copy.recommended}</div>
                                                <div className="subscription-device-rules subscription-device-rules--compact">
                                                    {item.profileRules.map((rule) => (
                                                        <div key={rule.key} className="subscription-device-rule">
                                                            <span className="subscription-device-rule-tools">{rule.tools.join(' / ')}</span>
                                                            <span className="subscription-device-rule-profile">{rule.profileLabel}</span>
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                            {showImportMethods && (
                                                <div className="subscription-device-compact-row subscription-device-compact-row--push">
                                                    <div className="subscription-device-compact-label">{copy.importMethod}</div>
                                                    {quickItems.length > 0 ? (
                                                        <div className="subscription-device-actions">
                                                            {quickItems.map((action) => (
                                                                <a key={`${item.key}-${action.key}`} href={action.href} className="btn btn-primary btn-sm">
                                                                    {action.label}
                                                                </a>
                                                            ))}
                                                        </div>
                                                    ) : (
                                                        <div className="subscription-device-empty">
                                                            {copy.copyAddress}
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    ) : (
                                        <>
                                            <div className="subscription-device-block">
                                                <div className="subscription-device-block-label">{copy.downloads}</div>
                                                <div className="subscription-device-actions subscription-device-actions--downloads">
                                                    {item.appLinks.map((link) => (
                                                        <a
                                                            key={link.key}
                                                            href={link.url}
                                                            target="_blank"
                                                            rel="noreferrer"
                                                            className="btn btn-secondary btn-sm subscription-device-download-btn"
                                                        >
                                                            {link.label}
                                                        </a>
                                                    ))}
                                                </div>
                                            </div>
                                            <div className="subscription-device-block">
                                                <div className="subscription-device-block-label">{copy.recommended}</div>
                                                <div className="subscription-device-rules">
                                                    {item.profileRules.map((rule) => (
                                                        <div key={rule.key} className="subscription-device-rule">
                                                            <span className="subscription-device-rule-tools">{rule.tools.join(' / ')}</span>
                                                            <span className="subscription-device-rule-profile">{rule.profileLabel}</span>
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                            {showImportMethods && (
                                                <div className="subscription-device-block subscription-device-block--push">
                                                    <div className="subscription-device-block-label">{copy.importMethod}</div>
                                                    {quickItems.length > 0 ? (
                                                        <div className="subscription-device-actions">
                                                            {quickItems.map((action) => (
                                                                <a key={`${item.key}-${action.key}`} href={action.href} className="btn btn-primary btn-sm">
                                                                    {action.label}
                                                                </a>
                                                            ))}
                                                        </div>
                                                    ) : (
                                                        <div className="subscription-device-empty">
                                                            {copy.copyAddress}
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}
        </div>
    );
}
