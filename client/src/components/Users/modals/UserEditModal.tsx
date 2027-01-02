import React from 'react';
import {
    HiOutlineArrowPath,
    HiOutlineCheck,
    HiOutlineEye,
    HiOutlineEyeSlash,
    HiOutlineNoSymbol,
    HiOutlinePlayCircle,
    HiOutlineXMark,
} from 'react-icons/hi2';
import ModalShell from '../../UI/ModalShell';
import ModalDirtyBadge from '../../UI/ModalDirtyBadge';
import PasswordStrengthMeter from '../../UI/PasswordStrengthMeter';
import CountryFlag from '../../UI/CountryFlag';
import { resolveServerFlag } from '../../../utils/accessGeo';
import { getPasswordPolicyHint } from '../../../utils/passwordPolicy';
import { generateSecurePassword } from '../../../utils/crypto';

export interface UserEditModalProps {
    isOpen: boolean;
    editUser: any;
    saving: boolean;
    dirty: boolean;
    setDirty: (v: boolean) => void;
    closeRef: React.MutableRefObject<(() => void) | null>;
    onClose: () => void;
    onSubmit: (e: React.FormEvent) => void;
    locale: string;
    t: (key: string, params?: Record<string, any>) => string;
    editUsername: string;
    setEditUsername: (v: string) => void;
    editEmail: string;
    handleEditEmailChange: (v: string) => void;
    editSubscriptionEmail: string;
    handleEditSubscriptionEmailChange: (v: string) => void;
    editSubscriptionFollowLogin: boolean;
    editGroupId: string;
    setEditGroupId: (v: string) => void;
    editInheritGroup: boolean;
    setEditInheritGroup: (v: boolean) => void;
    userGroups: any[];
    userGroupMap: Map<string, any>;
    editEnabled: boolean;
    setEditEnabled: (v: boolean) => void;
    editPassword: string;
    setEditPassword: (v: string) => void;
    showEditPassword: boolean;
    setShowEditPassword: React.Dispatch<React.SetStateAction<boolean>>;
    editExpiryDate: string;
    editExpiryInitial: string;
    setEditExpiryDate: (v: string) => void;
    expiryPresetDays: readonly number[];
    formatExpiryPresetLabel: (days: number, locale: string) => string;
    toLocalDateTimeString: (ts: number) => string;
    editPolicyLoading: boolean;
    editPolicyError: string;
    loadEditUserPolicy: (user: any, fallbackExpiry?: string) => Promise<void>;
    editNoServerLimit: boolean;
    setEditNoServerLimit: (v: boolean) => void;
    servers: any[];
    editServerIds: string[];
    setEditServerIds: React.Dispatch<React.SetStateAction<string[]>>;
    editNoProtocolLimit: boolean;
    setEditNoProtocolLimit: (v: boolean) => void;
    protocolOptions: Array<{ key: string; label: string }>;
    editProtocols: string[];
    setEditProtocols: React.Dispatch<React.SetStateAction<string[]>>;
    editLimitIp: string | number;
    setEditLimitIp: (v: any) => void;
    editTrafficLimitGb: string | number;
    setEditTrafficLimitGb: (v: any) => void;
    editSpeedLimitUp: string | number;
    setEditSpeedLimitUp: (v: any) => void;
    editSpeedLimitDown: string | number;
    setEditSpeedLimitDown: (v: any) => void;
    editTgId: string | number;
    setEditTgId: (v: any) => void;
    editReset: string | number;
    setEditReset: (v: any) => void;
    editGroup: string;
    setEditGroup: (v: string) => void;
    editComment: string;
    setEditComment: (v: string) => void;
    editTrafficResetCycle: string;
    setEditTrafficResetCycle: (v: string) => void;
    editTrafficResetAnchor: string;
    setEditTrafficResetAnchor: (v: string) => void;
    editRuleTemplateId: string;
    setEditRuleTemplateId: (v: string) => void;
    ruleTemplateOptions: any[];
    formatRuleTemplateOptionLabel: (tpl: any, locale: string) => string;
}

export default function UserEditModal(props: UserEditModalProps) {
    const {
        isOpen, editUser, saving, dirty, setDirty, closeRef, onClose, onSubmit, locale, t,
        editUsername, setEditUsername, editEmail, handleEditEmailChange,
        editSubscriptionEmail, handleEditSubscriptionEmailChange, editSubscriptionFollowLogin,
        editGroupId, setEditGroupId, editInheritGroup, setEditInheritGroup, userGroups, userGroupMap,
        editEnabled, setEditEnabled, editPassword, setEditPassword, showEditPassword, setShowEditPassword,
        editExpiryDate, editExpiryInitial, setEditExpiryDate, expiryPresetDays, formatExpiryPresetLabel, toLocalDateTimeString,
        editPolicyLoading, editPolicyError, loadEditUserPolicy,
        editNoServerLimit, setEditNoServerLimit, servers, editServerIds, setEditServerIds,
        editNoProtocolLimit, setEditNoProtocolLimit, protocolOptions, editProtocols, setEditProtocols,
        editLimitIp, setEditLimitIp, editTrafficLimitGb, setEditTrafficLimitGb,
        editSpeedLimitUp, setEditSpeedLimitUp, editSpeedLimitDown, setEditSpeedLimitDown,
        editTgId, setEditTgId, editReset, setEditReset, editGroup, setEditGroup, editComment, setEditComment,
        editTrafficResetCycle, setEditTrafficResetCycle, editTrafficResetAnchor, setEditTrafficResetAnchor,
        editRuleTemplateId, setEditRuleTemplateId, ruleTemplateOptions, formatRuleTemplateOptionLabel,
    } = props;

    return (
        <ModalShell isOpen={isOpen} onClose={saving ? () => {} : onClose} isDirty={dirty} closeRef={closeRef}>
            <div className="modal modal-lg">
                <div className="modal-header">
                    <div className="modal-title-group">
                        <h3 className="modal-title">{t('comp.users.editTitle', { username: editUser.username })}</h3>
                        <ModalDirtyBadge show={dirty} />
                    </div>
                    <button type="button" className="modal-close" onClick={() => (closeRef.current ? closeRef.current() : onClose())} disabled={saving} aria-label={t('comp.users.close')} title={t('comp.users.close')}><HiOutlineXMark /></button>
                </div>
                <form onSubmit={onSubmit} onChange={() => setDirty(true)}>
                    <div className="modal-body">
                        <div className="page-field-grid">
                            <div className="form-group">
                                <label htmlFor="users-hub-users-edit-username" className="form-label">{t('comp.users.editUsername')}</label>
                                <input id="users-hub-users-edit-username" name="usersHubUsersEditUsername" className="form-input" value={editUsername} onChange={(e) => setEditUsername(e.target.value)} />
                            </div>
                            <div className="form-group">
                                <label htmlFor="users-hub-users-edit-email" className="form-label">{t('comp.users.editEmail')}</label>
                                <input id="users-hub-users-edit-email" name="usersHubUsersEditEmail" type="email" className="form-input" value={editEmail} onChange={(e) => handleEditEmailChange(e.target.value)} />
                            </div>
                            <div className="form-group">
                                <label htmlFor="users-hub-users-provision-email-label" className="form-label">{t('comp.users.provisionEmailLabel')}</label>
                                <input id="users-hub-users-provision-email-label" name="usersHubUsersProvisionEmailLabel" type="email" className="form-input" value={editSubscriptionEmail} onChange={(e) => handleEditSubscriptionEmailChange(e.target.value)} placeholder={t('comp.users.editSubEmailHintNoBind')} />
                                <p className="text-muted text-sm mt-1">
                                    {editSubscriptionFollowLogin ? t('comp.users.editSubEmailFollow') : t('comp.users.editSubEmailCustom')}
                                </p>
                            </div>
                            <div className="form-group">
                                <label htmlFor="users-hub-users-edit-group" className="form-label">{t('comp.users.editGroup')}</label>
                                <select
                                    id="users-hub-users-edit-group"
                                    name="usersHubUsersEditGroup"
                                    className="form-select"
                                    value={editGroupId}
                                    onChange={(e) => {
                                        const nextGroupId = e.target.value;
                                        setEditGroupId(nextGroupId);
                                        setEditInheritGroup(Boolean(nextGroupId));
                                    }}
                                >
                                    <option value="">{t('comp.users.editGroupNone')}</option>
                                    {userGroups.map((group) => (
                                        <option key={group.id} value={group.id}>{group.name}</option>
                                    ))}
                                </select>
                                {editGroupId && (
                                    <label className="badge badge-info flex items-center gap-2 cursor-pointer mt-2">
                                        <input name="usersHubField6" type="checkbox" checked={editInheritGroup} onChange={(e) => setEditInheritGroup(e.target.checked)} />
                                        {t('comp.users.editGroupInherit')}
                                    </label>
                                )}
                            </div>
                            <div className="form-group">
                                <span className="form-label">{t('comp.users.editStatus')}</span>
                                <div className="users-edit-status-toggle" role="group" aria-label={t('comp.users.editStatus')}>
                                    <button type="button" className={`users-edit-status-option${editEnabled ? ' is-active is-success' : ''}`} onClick={() => { setDirty(true); setEditEnabled(true); }} aria-pressed={editEnabled}>
                                        <HiOutlinePlayCircle />
                                        <span>{t('comp.users.editStatusEnable')}</span>
                                    </button>
                                    <button type="button" className={`users-edit-status-option${!editEnabled ? ' is-active is-danger' : ''}`} onClick={() => { setDirty(true); setEditEnabled(false); }} aria-pressed={!editEnabled}>
                                        <HiOutlineNoSymbol />
                                        <span>{t('comp.users.editStatusDisable')}</span>
                                    </button>
                                </div>
                                <p className="text-muted text-sm mt-1">
                                    {editEnabled ? t('comp.users.editStatusEnableDesc') : t('comp.users.editStatusDisableDesc')}
                                </p>
                            </div>
                            <div className="form-group">
                                <label htmlFor="users-hub-users-edit-password" className="form-label">{t('comp.users.editPassword')}</label>
                                <div className="flex gap-2">
                                    <input id="users-hub-users-edit-password" name="usersHubUsersEditPassword" type={showEditPassword ? 'text' : 'password'} autoComplete="new-password" className="form-input font-mono" value={editPassword} onChange={(e) => setEditPassword(e.target.value)} placeholder={t('comp.users.editPasswordHint')} />
                                    <button type="button" className="btn btn-secondary btn-sm btn-icon" onClick={() => setShowEditPassword((v) => !v)} title={showEditPassword ? t('comp.users.hidePassword') : t('comp.users.showPassword')} aria-label={showEditPassword ? t('comp.users.hidePassword') : t('comp.users.showPassword')}>
                                        {showEditPassword ? <HiOutlineEyeSlash /> : <HiOutlineEye />}
                                    </button>
                                    <button type="button" className="btn btn-secondary btn-sm btn-icon" onClick={() => { const p = generateSecurePassword(); setDirty(true); setEditPassword(p); setShowEditPassword(true); }} title={t('comp.users.genPassword')} aria-label={t('comp.users.genPassword')}>
                                        <HiOutlineArrowPath />
                                    </button>
                                </div>
                                <PasswordStrengthMeter password={editPassword} locale={locale} />
                                <p className="text-muted text-sm mt-1">{getPasswordPolicyHint(locale)}</p>
                            </div>
                            <div className="form-group">
                                <div className="flex items-center justify-between mb-1">
                                    <label htmlFor="users-hub-users-provision-expiry-label" className="form-label mb-0">{t('comp.users.provisionExpiryLabel')}</label>
                                    <div className="flex items-center gap-1 flex-wrap">
                                        {expiryPresetDays.map((days) => (
                                            <button
                                                key={days}
                                                type="button"
                                                className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5"
                                                onClick={() => {
                                                    const base = editExpiryDate ? new Date(editExpiryDate).getTime() : Date.now();
                                                    const start = base > Date.now() ? base : Date.now();
                                                    setDirty(true);
                                                    setEditExpiryDate(toLocalDateTimeString(start + days * 86400000));
                                                }}
                                            >
                                                {formatExpiryPresetLabel(days, locale)}
                                            </button>
                                        ))}
                                        <button type="button" className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5 text-danger" onClick={() => { setDirty(true); setEditExpiryDate(''); }} title={locale === 'en-US' ? 'Clear (Permanent)' : '清除到期时间（设为永久）'}>
                                            {locale === 'en-US' ? 'Clear' : '永久'}
                                        </button>
                                    </div>
                                </div>
                                <input id="users-hub-users-provision-expiry-label" name="usersHubUsersProvisionExpiryLabel" type="datetime-local" className="form-input" value={editExpiryDate} onChange={(e) => setEditExpiryDate(e.target.value)} />
                                <p className="text-muted text-sm mt-1">{t('comp.users.editExpiryHint')}</p>
                            </div>
                        </div>
                        <div className="form-group">
                            <span className="form-label">{t('comp.users.editPolicy')}</span>
                            {editPolicyLoading ? (
                                <div className="text-center p-4"><span className="spinner" /></div>
                            ) : editPolicyError ? (
                                <div className="card p-4 text-center space-y-2">
                                    <div className="text-sm text-danger">{editPolicyError}</div>
                                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadEditUserPolicy(editUser, editExpiryDate || editExpiryInitial)}>
                                        <HiOutlineArrowPath /> {locale === 'en-US' ? 'Retry' : '重试'}
                                    </button>
                                </div>
                            ) : editGroupId && editInheritGroup ? (
                                <div className="card">
                                    <div className="text-sm font-medium mb-2">{t('comp.users.editGroupInherit')}: {userGroupMap.get(editGroupId)?.name || t('comp.users.editGroup')}</div>
                                    <div className="text-xs text-muted">{t('comp.users.editPolicyInheritDesc')}</div>
                                </div>
                            ) : (
                                <>
                                    <div className="card mb-3">
                                        <div className="flex items-center justify-between mb-2">
                                            <span className="text-sm font-medium">{t('comp.users.editServerAccess')}</span>
                                            <label className="flex items-center gap-2 text-xs cursor-pointer">
                                                <input name="usersHubField7" type="checkbox" checked={editNoServerLimit} onChange={(e) => setEditNoServerLimit(e.target.checked)} />
                                                {t('comp.users.editNoLimit')}
                                            </label>
                                        </div>
                                        <div className="flex flex-wrap gap-2">
                                            {servers.map((s) => (
                                                <label key={s.id} className="badge badge-neutral flex items-center gap-2 cursor-pointer text-xs">
                                                    <input
                                                        name="usersHubField8"
                                                        type="checkbox"
                                                        disabled={editNoServerLimit}
                                                        checked={editServerIds.includes(s.id)}
                                                        onChange={(e) => {
                                                            setEditServerIds((prev) => (e.target.checked ? Array.from(new Set([...prev, s.id])) : prev.filter((x) => x !== s.id)));
                                                        }}
                                                    />
                                                    <CountryFlag flag={resolveServerFlag(s)} label={s.name} />
                                                    {s.name}
                                                </label>
                                            ))}
                                        </div>
                                    </div>
                                    <div className="card">
                                        <div className="flex items-center justify-between mb-2">
                                            <span className="text-sm font-medium">{t('comp.users.editProtocolAccess')}</span>
                                            <label className="flex items-center gap-2 text-xs cursor-pointer">
                                                <input name="usersHubField9" type="checkbox" checked={editNoProtocolLimit} onChange={(e) => setEditNoProtocolLimit(e.target.checked)} />
                                                {t('comp.users.editNoLimit')}
                                            </label>
                                        </div>
                                        <div className="flex flex-wrap gap-2">
                                            {protocolOptions.map((p) => (
                                                <label key={p.key} className="badge badge-neutral flex items-center gap-2 cursor-pointer text-xs">
                                                    <input
                                                        name="usersHubField10"
                                                        type="checkbox"
                                                        disabled={editNoProtocolLimit}
                                                        checked={editProtocols.includes(p.key)}
                                                        onChange={(e) => {
                                                            setEditProtocols((prev) => (e.target.checked ? Array.from(new Set([...prev, p.key])) : prev.filter((x) => x !== p.key)));
                                                        }}
                                                    />
                                                    {p.label}
                                                </label>
                                            ))}
                                        </div>
                                    </div>
                                    <div className="card mt-3">
                                        <div className="text-sm font-medium mb-2">{t('comp.users.provisionLimitTitle')}</div>
                                        <div className="text-xs text-muted mb-3">{t('comp.users.editLimitDesc')}</div>
                                        <div className="grid-auto-280-tight">
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-users-provision-ip-limit-label" className="form-label">{t('comp.users.provisionIpLimitLabel')}</label>
                                                <input id="users-hub-users-provision-ip-limit-label" name="usersHubUsersProvisionIpLimitLabel" type="number" className="form-input" min={0} value={editLimitIp} onChange={(e) => setEditLimitIp(e.target.value)} />
                                                <p className="text-muted text-sm mt-1">{t('comp.users.provisionIpLimitHint')}</p>
                                            </div>
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-users-provision-traffic-limit-label" className="form-label">{t('comp.users.provisionTrafficLimitLabel')}</label>
                                                <div className="flex items-center gap-2">
                                                    <input id="users-hub-users-provision-traffic-limit-label" name="usersHubUsersProvisionTrafficLimitLabel" type="number" className="form-input" min={0} step="0.5" value={editTrafficLimitGb} onChange={(e) => setEditTrafficLimitGb(e.target.value)} />
                                                    <span className="text-sm text-muted">GB</span>
                                                </div>
                                                <p className="text-muted text-sm mt-1">{t('comp.users.provisionTrafficLimitHint')}</p>
                                            </div>
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-users-provision-speed-limit-up-label" className="form-label">{t('comp.users.provisionSpeedLimitUpLabel')}</label>
                                                <input id="users-hub-users-provision-speed-limit-up-label" name="usersHubUsersProvisionSpeedLimitUpLabel" type="number" className="form-input" min={0} value={editSpeedLimitUp} onChange={(e) => setEditSpeedLimitUp(e.target.value)} />
                                                <p className="text-muted text-sm mt-1">{t('comp.users.provisionSpeedLimitUpHint')}</p>
                                            </div>
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-users-provision-speed-limit-down-label" className="form-label">{t('comp.users.provisionSpeedLimitDownLabel')}</label>
                                                <input id="users-hub-users-provision-speed-limit-down-label" name="usersHubUsersProvisionSpeedLimitDownLabel" type="number" className="form-input" min={0} value={editSpeedLimitDown} onChange={(e) => setEditSpeedLimitDown(e.target.value)} />
                                                <p className="text-muted text-sm mt-1">{t('comp.users.provisionSpeedLimitDownHint')}</p>
                                            </div>
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-users-provision-tg-id-label" className="form-label">{t('comp.users.provisionTgIdLabel')}</label>
                                                <input id="users-hub-users-provision-tg-id-label" name="usersHubUsersProvisionTgIdLabel" type="number" className="form-input" min={0} value={editTgId} onChange={(e) => setEditTgId(e.target.value)} />
                                                <p className="text-muted text-sm mt-1">{t('comp.users.provisionTgIdHint')}</p>
                                            </div>
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-users-provision-reset-label" className="form-label">{t('comp.users.provisionResetLabel')}</label>
                                                <input id="users-hub-users-provision-reset-label" name="usersHubUsersProvisionResetLabel" type="number" className="form-input" min={0} value={editReset} onChange={(e) => setEditReset(e.target.value)} />
                                                <p className="text-muted text-sm mt-1">{t('comp.users.provisionResetHint')}</p>
                                            </div>
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-users-provision-group-label" className="form-label">{t('comp.users.provisionGroupLabel')}</label>
                                                <input id="users-hub-users-provision-group-label" name="usersHubUsersProvisionGroupLabel" type="text" className="form-input" value={editGroup} onChange={(e) => setEditGroup(e.target.value)} />
                                                <p className="text-muted text-sm mt-1">{t('comp.users.provisionGroupHint')}</p>
                                            </div>
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-users-provision-comment-label" className="form-label">{t('comp.users.provisionCommentLabel')}</label>
                                                <input id="users-hub-users-provision-comment-label" name="usersHubUsersProvisionCommentLabel" type="text" className="form-input" value={editComment} onChange={(e) => setEditComment(e.target.value)} />
                                                <p className="text-muted text-sm mt-1">{t('comp.users.provisionCommentHint')}</p>
                                            </div>
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-edit-reset-cycle" className="form-label">{locale === 'en-US' ? 'Traffic Reset Cycle' : '自动流量重置周期'}</label>
                                                <select id="users-hub-edit-reset-cycle" name="usersHubEditResetCycle" className="form-select" value={editTrafficResetCycle} onChange={(e) => setEditTrafficResetCycle(e.target.value)}>
                                                    <option value="none">{locale === 'en-US' ? 'None' : '不重置'}</option>
                                                    <option value="hourly">{locale === 'en-US' ? 'Hourly' : '每小时'}</option>
                                                    <option value="daily">{locale === 'en-US' ? 'Daily' : '每日'}</option>
                                                    <option value="weekly">{locale === 'en-US' ? 'Weekly' : '每周'}</option>
                                                    <option value="monthly">{locale === 'en-US' ? 'Monthly' : '每月'}</option>
                                                </select>
                                            </div>
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-edit-reset-anchor" className="form-label">{locale === 'en-US' ? 'Reset Anchor' : '重置基准'}</label>
                                                <select id="users-hub-edit-reset-anchor" name="usersHubEditResetAnchor" className="form-select" value={editTrafficResetAnchor} onChange={(e) => setEditTrafficResetAnchor(e.target.value)}>
                                                    <option value="calendar">{locale === 'en-US' ? 'Calendar (natural period)' : '自然周期（按系统时区）'}</option>
                                                    <option value="rolling">{locale === 'en-US' ? 'Rolling (from join/anchor)' : '滚动周期（按开通日锚点）'}</option>
                                                </select>
                                            </div>
                                            <div className="form-group mb-0">
                                                <label htmlFor="users-hub-edit-rule-template" className="form-label">{locale === 'en-US' ? 'Default Rule Template' : '默认订阅规则模板'}</label>
                                                <select id="users-hub-edit-rule-template" name="usersHubEditRuleTemplate" className="form-select" value={editRuleTemplateId} onChange={(e) => setEditRuleTemplateId(e.target.value)}>
                                                    <option value="">{locale === 'en-US' ? 'Follow group / system default' : '跟随分组 / 系统默认'}</option>
                                                    {ruleTemplateOptions.map((tpl) => (
                                                        <option key={tpl.id} value={tpl.id}>{formatRuleTemplateOptionLabel(tpl, locale)}</option>
                                                    ))}
                                                </select>
                                            </div>
                                        </div>
                                    </div>
                                </>
                            )}
                        </div>
                    </div>
                    <div className="modal-footer">
                        <button type="button" className="btn btn-secondary" onClick={() => (closeRef.current ? closeRef.current() : onClose())} disabled={saving}>{t('comp.users.cancel')}</button>
                        <button type="submit" className="btn btn-primary" disabled={saving || editPolicyLoading || Boolean(editPolicyError)}>
                            {saving ? <span className="spinner" /> : <><HiOutlineCheck /> {t('comp.users.save')}</>}
                        </button>
                    </div>
                </form>
            </div>
        </ModalShell>
    );
}
