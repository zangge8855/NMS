import React from 'react';
import { HiOutlineCheck, HiOutlineXMark } from 'react-icons/hi2';
import ModalShell from '../../UI/ModalShell';
import ModalDirtyBadge from '../../UI/ModalDirtyBadge';
import EmptyState from '../../UI/EmptyState';
import CountryFlag from '../../UI/CountryFlag';
import { resolveNodeFlag, resolveServerFlag } from '../../../utils/accessGeo';

export interface UserGroupModalProps {
    isOpen: boolean;
    saving: boolean;
    dirty: boolean;
    setDirty: (v: boolean) => void;
    closeRef: React.MutableRefObject<(() => void) | null>;
    onClose: () => void;
    onSubmit: (e: React.FormEvent) => void;
    editingGroup: any;
    locale: string;
    t: (key: string, params?: Record<string, any>) => string;
    groupName: string;
    setGroupName: (v: string) => void;
    groupEnabled: boolean;
    setGroupEnabled: (v: boolean) => void;
    groupDescription: string;
    setGroupDescription: (v: string) => void;
    allInbounds: any[];
    serverById: Map<string, any>;
    groupAllowedInboundKeys: string[];
    toggleGroupAllowedInbound: (key: string, checked: boolean) => void;
    groupMemberIds: string[];
    setGroupMemberIds: (ids: string[]) => void;
    groupMemberQuery: string;
    setGroupMemberQuery: (v: string) => void;
    visibleGroupMemberCandidates: any[];
    userGroupMap: Map<string, any>;
    toggleGroupMember: (userId: string, checked: boolean) => void;
    groupLimitIp: string | number;
    setGroupLimitIp: (v: any) => void;
    groupTrafficLimitGb: string | number;
    setGroupTrafficLimitGb: (v: any) => void;
    groupTrafficResetCycle: string;
    setGroupTrafficResetCycle: (v: string) => void;
    groupTrafficResetAnchor: string;
    setGroupTrafficResetAnchor: (v: string) => void;
    groupRuleTemplateId: string;
    setGroupRuleTemplateId: (v: string) => void;
    ruleTemplateOptions: any[];
    formatRuleTemplateOptionLabel: (tpl: any, locale: string) => string;
}

export default function UserGroupModal({
    isOpen,
    saving,
    dirty,
    setDirty,
    closeRef,
    onClose,
    onSubmit,
    editingGroup,
    locale,
    t,
    groupName,
    setGroupName,
    groupEnabled,
    setGroupEnabled,
    groupDescription,
    setGroupDescription,
    allInbounds,
    serverById,
    groupAllowedInboundKeys,
    toggleGroupAllowedInbound,
    groupMemberIds,
    setGroupMemberIds,
    groupMemberQuery,
    setGroupMemberQuery,
    visibleGroupMemberCandidates,
    userGroupMap,
    toggleGroupMember,
    groupLimitIp,
    setGroupLimitIp,
    groupTrafficLimitGb,
    setGroupTrafficLimitGb,
    groupTrafficResetCycle,
    setGroupTrafficResetCycle,
    groupTrafficResetAnchor,
    setGroupTrafficResetAnchor,
    groupRuleTemplateId,
    setGroupRuleTemplateId,
    ruleTemplateOptions,
    formatRuleTemplateOptionLabel,
}: UserGroupModalProps) {
    return (
        <ModalShell isOpen={isOpen} onClose={saving ? () => {} : onClose} isDirty={dirty} closeRef={closeRef}>
            <div className="modal modal-lg">
                <div className="modal-header">
                    <div className="modal-title-group">
                        <h3 className="modal-title">{editingGroup ? t('pages.usersHub.groups.modal.titleEdit') : t('pages.usersHub.groups.modal.titleNew')}</h3>
                        <ModalDirtyBadge show={dirty} />
                    </div>
                    <button
                        type="button"
                        className="modal-close"
                        onClick={() => (closeRef.current ? closeRef.current() : onClose())}
                        disabled={saving}
                        aria-label={t('pages.usersHub.groups.modal.close')}
                        title={t('pages.usersHub.groups.modal.close')}
                    >
                        <HiOutlineXMark />
                    </button>
                </div>
                <form
                    onSubmit={onSubmit}
                    onChange={(e) => {
                        const target = e.target as HTMLInputElement | null;
                        if (target?.name === 'usersHubGroupMemberQuery') return;
                        setDirty(true);
                    }}
                >
                    <div className="modal-body">
                        <div className="grid-auto-280-tight">
                            <div className="form-group">
                                <label htmlFor="users-hub-modal-name-label" className="form-label">{t('pages.usersHub.groups.modal.nameLabel')}</label>
                                <input id="users-hub-modal-name-label" name="usersHubModalNameLabel" className="form-input" value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder={t('pages.usersHub.groups.modal.namePlaceholder')} />
                            </div>
                            <div className="form-group">
                                <label htmlFor="users-hub-modal-status-label" className="form-label">{t('pages.usersHub.groups.modal.statusLabel')}</label>
                                <select id="users-hub-modal-status-label" name="usersHubModalStatusLabel" className="form-select" value={groupEnabled ? 'enabled' : 'disabled'} onChange={(e) => setGroupEnabled(e.target.value === 'enabled')}>
                                    <option value="enabled">{t('pages.usersHub.groups.modal.statusEnable')}</option>
                                    <option value="disabled">{t('pages.usersHub.groups.modal.statusDisable')}</option>
                                </select>
                            </div>
                        </div>
                        <div className="form-group">
                            <label htmlFor="users-hub-modal-description-label" className="form-label">{t('pages.usersHub.groups.modal.descriptionLabel')}</label>
                            <input id="users-hub-modal-description-label" name="usersHubModalDescriptionLabel" className="form-input" value={groupDescription} onChange={(e) => setGroupDescription(e.target.value)} placeholder={t('pages.usersHub.groups.modal.descriptionPlaceholder')} />
                        </div>

                        <div className="mb-3">
                            <div className="flex items-center justify-between gap-3 mb-2 flex-wrap">
                                <div>
                                    <div className="text-sm font-medium">{t('pages.usersHub.groups.modal.stepInbounds')}</div>
                                    <div className="text-xs text-muted">{t('pages.usersHub.groups.modal.stepInboundsHint')}</div>
                                </div>
                                <span className="badge badge-info">{t('pages.usersHub.groups.modal.selectedCount', { count: groupAllowedInboundKeys.length })}</span>
                            </div>
                            <div className="list-selection-container">
                                {allInbounds.length === 0 ? (
                                    <EmptyState title={t('pages.usersHub.groups.modal.noAvailableInbounds')} size="compact" />
                                ) : allInbounds.map((inbound) => {
                                    const srv = serverById.get(String(inbound.serverId || '').trim()) || { name: inbound.serverName, countryCode: inbound.serverCountryCode };
                                    const inboundName = inbound.remark || inbound.protocol;
                                    return (
                                        <label key={inbound.key} className="list-selection-item">
                                            <input
                                                name="usersHubField3"
                                                type="checkbox"
                                                checked={groupAllowedInboundKeys.includes(inbound.key)}
                                                onChange={(e) => toggleGroupAllowedInbound(inbound.key, e.target.checked)}
                                                aria-label={`${t('pages.usersHub.groups.modal.assignAction')} ${inboundName}`}
                                            />
                                            <span className="list-selection-text">
                                                <span className="font-medium text-sm">
                                                    <CountryFlag flag={resolveNodeFlag(inboundName, srv)} label={inboundName} />
                                                    {inboundName}
                                                </span>
                                                <span className="text-xs text-muted">
                                                    <CountryFlag flag={resolveServerFlag(srv)} label={inbound.serverName} />
                                                    {inbound.serverName}
                                                </span>
                                            </span>
                                            <span className="badge badge-neutral text-xs ml-auto">{inbound.protocol}:{inbound.port}</span>
                                        </label>
                                    );
                                })}
                            </div>
                        </div>

                        <div className="mb-3">
                            <div className="flex items-center justify-between gap-3 mb-2 flex-wrap">
                                <div>
                                    <div className="text-sm font-medium">{t('pages.usersHub.groups.modal.stepMembers')}</div>
                                    <div className="text-xs text-muted">{t('pages.usersHub.groups.modal.stepMembersHint')}</div>
                                </div>
                                <span className="badge badge-info">{t('pages.usersHub.groups.modal.selectedCount', { count: groupMemberIds.length })}</span>
                            </div>
                            <div className="flex items-center flex-wrap gap-2 mb-2">
                                <input
                                    name="usersHubGroupMemberQuery"
                                    className="form-input"
                                    value={groupMemberQuery}
                                    onChange={(e) => setGroupMemberQuery(e.target.value)}
                                    placeholder={t('pages.usersHub.groups.modal.memberSearchPlaceholder')}
                                />
                                <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => {
                                        setDirty(true);
                                        setGroupMemberIds(Array.from(new Set([
                                            ...groupMemberIds,
                                            ...visibleGroupMemberCandidates.map((user) => user.id),
                                        ])));
                                    }}
                                >
                                    {t('pages.usersHub.groups.modal.selectAllCurrent')}
                                </button>
                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setDirty(true); setGroupMemberIds([]); }}>
                                    {t('pages.usersHub.groups.modal.clearAll')}
                                </button>
                            </div>
                            <div className="list-selection-container">
                                {visibleGroupMemberCandidates.length === 0 ? (
                                    <EmptyState title={t('pages.usersHub.groups.modal.noMatchingUsers')} size="compact" />
                                ) : visibleGroupMemberCandidates.map((user) => {
                                    const currentGroupName = user.groupName || userGroupMap.get(String(user.groupId || ''))?.name || '';
                                    const movingFromOtherGroup = currentGroupName && String(user.groupId || '') !== String(editingGroup?.id || '');
                                    return (
                                        <label key={user.id} className="list-selection-item">
                                            <input
                                                name="usersHubField4"
                                                type="checkbox"
                                                checked={groupMemberIds.includes(user.id)}
                                                onChange={(e) => toggleGroupMember(user.id, e.target.checked)}
                                            />
                                            <span className="list-selection-text">
                                                <span className="font-medium text-sm">{user.username}</span>
                                                <span className="text-xs text-muted">{user.subscriptionEmail || user.email || t('pages.usersHub.groups.modal.noSubEmail')}</span>
                                            </span>
                                            {currentGroupName ? (
                                                <span className={`badge ${movingFromOtherGroup ? 'badge-warning' : 'badge-neutral'} text-xs ml-auto`}>
                                                    {movingFromOtherGroup ? t('pages.usersHub.groups.modal.moveFromGroup', { name: currentGroupName }) : currentGroupName}
                                                </span>
                                            ) : <span className="badge badge-neutral text-xs ml-auto">{t('pages.usersHub.groups.modal.ungrouped')}</span>}
                                        </label>
                                    );
                                })}
                            </div>
                        </div>

                        <div>
                            <div className="text-sm font-medium mb-2">{t('pages.usersHub.groups.modal.limitsLabel')}</div>
                            <div className="grid-auto-280-tight">
                                <div className="form-group mb-0">
                                    <label htmlFor="users-hub-modal-limit-ip-label" className="form-label">{t('pages.usersHub.groups.modal.limitIpLabel')}</label>
                                    <input id="users-hub-modal-limit-ip-label" name="usersHubModalLimitIpLabel" className="form-input" type="number" min={0} value={groupLimitIp} onChange={(e) => setGroupLimitIp(e.target.value)} />
                                </div>
                                <div className="form-group mb-0">
                                    <label htmlFor="users-hub-modal-limit-traffic-label" className="form-label">{t('pages.usersHub.groups.modal.limitTrafficLabel')}</label>
                                    <div className="flex items-center gap-2">
                                        <input id="users-hub-modal-limit-traffic-label" name="usersHubModalLimitTrafficLabel" className="form-input" type="number" min={0} step="0.5" value={groupTrafficLimitGb} onChange={(e) => setGroupTrafficLimitGb(e.target.value)} />
                                        <span className="text-sm text-muted">GB</span>
                                    </div>
                                </div>
                                <div className="form-group mb-0">
                                    <label htmlFor="users-hub-group-reset-cycle" className="form-label">
                                        {locale === 'en-US' ? 'Traffic Reset Cycle' : '自动流量重置周期'}
                                    </label>
                                    <select
                                        id="users-hub-group-reset-cycle"
                                        name="usersHubGroupResetCycle"
                                        className="form-select"
                                        value={groupTrafficResetCycle}
                                        onChange={(e) => setGroupTrafficResetCycle(e.target.value)}
                                    >
                                        <option value="none">{locale === 'en-US' ? 'None' : '不重置'}</option>
                                        <option value="hourly">{locale === 'en-US' ? 'Hourly' : '每小时'}</option>
                                        <option value="daily">{locale === 'en-US' ? 'Daily' : '每日'}</option>
                                        <option value="weekly">{locale === 'en-US' ? 'Weekly' : '每周'}</option>
                                        <option value="monthly">{locale === 'en-US' ? 'Monthly' : '每月'}</option>
                                    </select>
                                </div>
                                <div className="form-group mb-0">
                                    <label htmlFor="users-hub-group-reset-anchor" className="form-label">
                                        {locale === 'en-US' ? 'Reset Anchor' : '重置基准'}
                                    </label>
                                    <select
                                        id="users-hub-group-reset-anchor"
                                        name="usersHubGroupResetAnchor"
                                        className="form-select"
                                        value={groupTrafficResetAnchor}
                                        onChange={(e) => setGroupTrafficResetAnchor(e.target.value)}
                                    >
                                        <option value="calendar">{locale === 'en-US' ? 'Calendar (natural period)' : '自然周期（按系统时区）'}</option>
                                        <option value="rolling">{locale === 'en-US' ? 'Rolling (from join/anchor)' : '滚动周期（按开通日锚点）'}</option>
                                    </select>
                                </div>
                                <div className="form-group mb-0">
                                    <label htmlFor="users-hub-group-rule-template" className="form-label">
                                        {locale === 'en-US' ? 'Default Rule Template' : '默认订阅规则模板'}
                                    </label>
                                    <select
                                        id="users-hub-group-rule-template"
                                        name="usersHubGroupRuleTemplate"
                                        className="form-select"
                                        value={groupRuleTemplateId}
                                        onChange={(e) => setGroupRuleTemplateId(e.target.value)}
                                    >
                                        <option value="">{locale === 'en-US' ? 'Follow system default' : '跟随系统默认'}</option>
                                        {ruleTemplateOptions.map((tpl) => (
                                            <option key={tpl.id} value={tpl.id}>{formatRuleTemplateOptionLabel(tpl, locale)}</option>
                                        ))}
                                    </select>
                                </div>
                            </div>
                        </div>
                    </div>
                    <div className="modal-footer">
                        <button type="button" className="btn btn-secondary" onClick={() => (closeRef.current ? closeRef.current() : onClose())} disabled={saving}>{t('pages.usersHub.groups.modal.cancel')}</button>
                        <button type="submit" className="btn btn-primary" disabled={saving}>
                            {saving ? <span className="spinner" /> : <><HiOutlineCheck /> {t('pages.usersHub.groups.modal.saveAndSync')}</>}
                        </button>
                    </div>
                </form>
            </div>
        </ModalShell>
    );
}
