import React from 'react';
import toast from 'react-hot-toast';
import { HiOutlineCheck, HiOutlineClipboard, HiOutlineXMark } from 'react-icons/hi2';
import ModalShell from '../../UI/ModalShell';
import EmptyState from '../../UI/EmptyState';
import CountryFlag from '../../UI/CountryFlag';
import SubscriptionClientLinks from '../../Subscriptions/SubscriptionClientLinks';
import { resolveServerFlag } from '../../../utils/accessGeo';
import { copyToClipboard, formatDateOnly } from '../../../utils/format';

export interface UserProvisionModalProps {
    isOpen: boolean;
    targetUser: any;
    onClose: () => void;
    onSubmit: (e: React.FormEvent) => void;
    initLoading: boolean;
    saving: boolean;
    locale: string;
    t: (key: string, params?: Record<string, any>) => string;
    email: string;
    setEmail: (v: string) => void;
    expiryDate: string;
    setExpiryDate: (v: string) => void;
    expiryPresetDays: readonly number[];
    formatExpiryPresetLabel: (days: number, locale: string) => string;
    toLocalDateTimeString: (ts: number) => string;
    inboundExpiries: any[];
    limitIp: string | number;
    setLimitIp: (v: any) => void;
    trafficLimitGb: string | number;
    setTrafficLimitGb: (v: any) => void;
    speedLimitUp: string | number;
    setSpeedLimitUp: (v: any) => void;
    speedLimitDown: string | number;
    setSpeedLimitDown: (v: any) => void;
    tgId: string | number;
    setTgId: (v: any) => void;
    reset: string | number;
    setReset: (v: any) => void;
    group: string;
    setGroup: (v: string) => void;
    comment: string;
    setComment: (v: string) => void;
    allInbounds: any[];
    serverById: Map<string, any>;
    selectedInboundKeys: Set<string>;
    setSelectedInboundKeys: React.Dispatch<React.SetStateAction<Set<string>>>;
    provisionResult: any;
    provisionLinks: Array<{ key: string; label: string; url: string }>;
}

export default function UserProvisionModal(props: UserProvisionModalProps) {
    const {
        isOpen, targetUser, onClose, onSubmit, initLoading, saving, locale, t,
        email, setEmail, expiryDate, setExpiryDate, expiryPresetDays, formatExpiryPresetLabel, toLocalDateTimeString,
        inboundExpiries, limitIp, setLimitIp, trafficLimitGb, setTrafficLimitGb,
        speedLimitUp, setSpeedLimitUp, speedLimitDown, setSpeedLimitDown,
        tgId, setTgId, reset, setReset, group, setGroup, comment, setComment,
        allInbounds, serverById, selectedInboundKeys, setSelectedInboundKeys,
        provisionResult, provisionLinks,
    } = props;

    return (
        <ModalShell isOpen={isOpen} onClose={onClose}>
            <div className="modal modal-lg">
                <div className="modal-header">
                    <h3 className="modal-title">{t('comp.users.provisionModalTitle')} - {targetUser.username}</h3>
                    <button type="button" className="modal-close" onClick={onClose} aria-label={t('comp.users.close')} title={t('comp.users.close')}><HiOutlineXMark /></button>
                </div>
                <form onSubmit={onSubmit}>
                    <div className="modal-body">
                        {initLoading ? (
                            <div className="text-center p-6"><span className="spinner" /></div>
                        ) : (
                            <>
                                <div className="form-group">
                                    <label htmlFor="users-hub-users-provision-email-label-2" className="form-label">{t('comp.users.provisionEmailLabel')}</label>
                                    <input
                                        id="users-hub-users-provision-email-label-2"
                                        name="usersHubUsersProvisionEmailLabel2"
                                        type="email"
                                        className="form-input"
                                        value={email}
                                        onChange={(e) => setEmail(e.target.value)}
                                        placeholder={t('comp.users.provisionEmailPlaceholder')}
                                    />
                                </div>

                                <div className="card mb-4">
                                    <div className="text-sm font-medium mb-2">{t('comp.users.provisionLimitTitle')}</div>
                                    <div className="text-xs text-muted mb-3">{t('comp.users.provisionLimitDesc')}</div>
                                    <div className="grid-auto-280-tight">
                                        <div className="form-group mb-0">
                                            <div className="flex items-center justify-between mb-1">
                                                <label htmlFor="users-hub-users-provision-expiry-label-2" className="form-label mb-0">{t('comp.users.provisionExpiryLabel')}</label>
                                                <div className="flex items-center gap-1 flex-wrap">
                                                    {expiryPresetDays.map((days) => (
                                                        <button
                                                            key={days}
                                                            type="button"
                                                            className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5"
                                                            onClick={() => {
                                                                const base = expiryDate ? new Date(expiryDate).getTime() : Date.now();
                                                                const start = base > Date.now() ? base : Date.now();
                                                                setExpiryDate(toLocalDateTimeString(start + days * 86400000));
                                                            }}
                                                        >
                                                            {formatExpiryPresetLabel(days, locale)}
                                                        </button>
                                                    ))}
                                                    <button
                                                        type="button"
                                                        className="btn btn-ghost btn-xs text-xs px-1.5 py-0.5 text-danger"
                                                        onClick={() => setExpiryDate('')}
                                                        title={locale === 'en-US' ? 'Clear (Permanent)' : '清除到期时间（设为永久）'}
                                                    >
                                                        {locale === 'en-US' ? 'Clear' : '永久'}
                                                    </button>
                                                </div>
                                            </div>
                                            <input
                                                id="users-hub-users-provision-expiry-label-2"
                                                name="usersHubUsersProvisionExpiryLabel2"
                                                type="datetime-local"
                                                className="form-input"
                                                value={expiryDate}
                                                onChange={(e) => setExpiryDate(e.target.value)}
                                            />
                                            <p className="text-muted text-sm mt-1">{t('comp.users.provisionExpiryHint')}</p>
                                            {inboundExpiries.length > 0 && (
                                                <div className="mt-2">
                                                    <div className="text-xs text-muted mb-1">{t('comp.users.provisionExpiryRef')}</div>
                                                    <div className="flex flex-wrap gap-2">
                                                        {inboundExpiries
                                                            .filter((e) => e.expiryTime > Date.now())
                                                            .slice(0, 6)
                                                            .map((e, i) => {
                                                                const dateStr = formatDateOnly(e.expiryTime, locale);
                                                                return (
                                                                    <button
                                                                        key={i}
                                                                        type="button"
                                                                        className="badge badge-neutral cursor-pointer"
                                                                        title={`${e.serverName} / ${e.inboundRemark}（${e.clientCount} clients）`}
                                                                        onClick={() => setExpiryDate(toLocalDateTimeString(e.expiryTime))}
                                                                    >
                                                                        {e.serverName}/{e.inboundRemark}: {dateStr}
                                                                    </button>
                                                                );
                                                            })}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-users-provision-ip-limit-label-2" className="form-label">{t('comp.users.provisionIpLimitLabel')}</label>
                                            <input id="users-hub-users-provision-ip-limit-label-2" name="usersHubUsersProvisionIpLimitLabel2" type="number" className="form-input" min={0} value={limitIp} onChange={(e) => setLimitIp(e.target.value)} />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionIpLimitHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-users-provision-traffic-limit-label-2" className="form-label">{t('comp.users.provisionTrafficLimitLabel')}</label>
                                            <div className="flex items-center gap-2">
                                                <input id="users-hub-users-provision-traffic-limit-label-2" name="usersHubUsersProvisionTrafficLimitLabel2" type="number" className="form-input" min={0} step="0.5" value={trafficLimitGb} onChange={(e) => setTrafficLimitGb(e.target.value)} />
                                                <span className="text-sm text-muted">GB</span>
                                            </div>
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionTrafficLimitHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-users-provision-speed-limit-up-label-2" className="form-label">{t('comp.users.provisionSpeedLimitUpLabel')}</label>
                                            <input id="users-hub-users-provision-speed-limit-up-label-2" name="usersHubUsersProvisionSpeedLimitUpLabel2" type="number" className="form-input" min={0} value={speedLimitUp} onChange={(e) => setSpeedLimitUp(e.target.value)} />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionSpeedLimitUpHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-users-provision-speed-limit-down-label-2" className="form-label">{t('comp.users.provisionSpeedLimitDownLabel')}</label>
                                            <input id="users-hub-users-provision-speed-limit-down-label-2" name="usersHubUsersProvisionSpeedLimitDownLabel2" type="number" className="form-input" min={0} value={speedLimitDown} onChange={(e) => setSpeedLimitDown(e.target.value)} />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionSpeedLimitDownHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-users-provision-tg-id-label-2" className="form-label">{t('comp.users.provisionTgIdLabel')}</label>
                                            <input id="users-hub-users-provision-tg-id-label-2" name="usersHubUsersProvisionTgIdLabel2" type="number" className="form-input" min={0} value={tgId} onChange={(e) => setTgId(e.target.value)} />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionTgIdHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-users-provision-reset-label-2" className="form-label">{t('comp.users.provisionResetLabel')}</label>
                                            <input id="users-hub-users-provision-reset-label-2" name="usersHubUsersProvisionResetLabel2" type="number" className="form-input" min={0} value={reset} onChange={(e) => setReset(e.target.value)} />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionResetHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-users-provision-group-label-2" className="form-label">{t('comp.users.provisionGroupLabel')}</label>
                                            <input id="users-hub-users-provision-group-label-2" name="usersHubUsersProvisionGroupLabel2" type="text" className="form-input" value={group} onChange={(e) => setGroup(e.target.value)} />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionGroupHint')}</p>
                                        </div>
                                        <div className="form-group mb-0">
                                            <label htmlFor="users-hub-users-provision-comment-label-2" className="form-label">{t('comp.users.provisionCommentLabel')}</label>
                                            <input id="users-hub-users-provision-comment-label-2" name="usersHubUsersProvisionCommentLabel2" type="text" className="form-input" value={comment} onChange={(e) => setComment(e.target.value)} />
                                            <p className="text-xs text-muted mt-1">{t('comp.users.provisionCommentHint')}</p>
                                        </div>
                                    </div>
                                </div>

                                <div className="form-group">
                                    <div id="users-hub-users-provision-inbound-label" className="form-label">
                                        {t('comp.users.provisionInboundLabel')}
                                        <span className="text-muted text-xs ml-2">
                                            {t('comp.users.provisionInboundSelected', { count: selectedInboundKeys.size, total: allInbounds.length })}
                                        </span>
                                    </div>
                                    <div className="flex gap-2 mb-2">
                                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedInboundKeys(new Set(allInbounds.map((ib) => ib.key)))}>
                                            {t('comp.users.selectAll')}
                                        </button>
                                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedInboundKeys(new Set())}>
                                            {t('comp.users.selectNone')}
                                        </button>
                                    </div>
                                    <div className="list-selection-container" role="group" aria-labelledby="users-hub-users-provision-inbound-label" style={{ maxHeight: '240px' }}>
                                        {allInbounds.length === 0 ? (
                                            <EmptyState title={t('comp.users.provisionNoInbounds')} size="compact" />
                                        ) : allInbounds.map((ib) => {
                                            const checked = selectedInboundKeys.has(ib.key);
                                            const inboundCheckboxId = `users-hub-users-provision-inbound-${ib.key}`;
                                            const expiryLabel = ib.expiryTime > 0 ? formatDateOnly(ib.expiryTime, locale) : t('comp.users.permanent');
                                            return (
                                                <label key={ib.key} htmlFor={inboundCheckboxId} className={`list-selection-item ${checked ? 'is-selected' : ''}`}>
                                                    <input
                                                        id={inboundCheckboxId}
                                                        name={inboundCheckboxId}
                                                        type="checkbox"
                                                        checked={checked}
                                                        onChange={(e) => {
                                                            setSelectedInboundKeys((prev) => {
                                                                const next = new Set(prev);
                                                                if (e.target.checked) next.add(ib.key);
                                                                else next.delete(ib.key);
                                                                return next;
                                                            });
                                                        }}
                                                    />
                                                    <span className="font-medium">
                                                        <CountryFlag flag={resolveServerFlag(serverById.get(String(ib.serverId || '').trim()) || { name: ib.serverName, countryCode: ib.serverCountryCode })} label={ib.serverName} />
                                                        {ib.serverName}
                                                    </span>
                                                    <span className="text-muted">{ib.remark || ib.protocol}</span>
                                                    <span className="badge badge-neutral text-xs">{ib.protocol}:{ib.port}</span>
                                                    <span className="text-muted text-xs ml-auto">{t('comp.users.expiresAt')}{expiryLabel}</span>
                                                </label>
                                            );
                                        })}
                                    </div>
                                </div>
                            </>
                        )}

                        {provisionResult && (
                            <div className="card">
                                <div className="card-header">
                                    <span className="card-title">{t('comp.users.provisionResultTitle')}</span>
                                </div>
                                <div className="text-sm text-success mb-3">{provisionResult.successMessage || t('comp.users.provisionResultSuccess')}</div>
                                {provisionResult.deployment && provisionResult.deployment.total > 0 && (
                                    <div className="mb-3">
                                        <div className="text-sm mb-2">
                                            <span className="font-medium">{t('comp.users.provisionNodeDeploy')}</span>
                                            <span className="badge badge-success mr-1">{t('comp.users.provisionDeployCreated', { count: provisionResult.deployment.created })}</span>
                                            <span className="badge badge-info mr-1">{t('comp.users.provisionDeployUpdated', { count: provisionResult.deployment.updated || 0 })}</span>
                                            <span className="badge badge-neutral mr-1">{t('comp.users.provisionDeploySkipped', { count: provisionResult.deployment.skipped })}</span>
                                            {provisionResult.deployment.failed > 0 && (
                                                <span className="badge badge-danger">{t('comp.users.provisionDeployFailed', { count: provisionResult.deployment.failed })}</span>
                                            )}
                                        </div>
                                    </div>
                                )}
                                <div className="flex flex-col gap-2">
                                    {provisionLinks.map((item) => (
                                        <div key={item.key} className="flex gap-2">
                                            <input name="usersHubItemUrl" className="form-input font-mono text-xs" value={item.url} readOnly />
                                            <button
                                                type="button"
                                                className="btn btn-secondary btn-sm"
                                                onClick={async () => {
                                                    const ok = await copyToClipboard(item.url);
                                                    if (ok) {
                                                        toast.success(t('comp.users.linkCopied', { label: item.label }));
                                                    } else {
                                                        toast.error(t('comp.common.copyFailed'));
                                                    }
                                                }}
                                            >
                                                <HiOutlineClipboard /> {t('comp.users.copyLink', { label: item.label })}
                                            </button>
                                        </div>
                                    ))}
                                </div>
                                <SubscriptionClientLinks bundle={provisionResult.bundle} />
                            </div>
                        )}
                    </div>
                    <div className="modal-footer">
                        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>{t('comp.users.close')}</button>
                        <button type="submit" className="btn btn-primary" disabled={saving || initLoading}>
                            {saving ? <span className="spinner" /> : <><HiOutlineCheck /> {t('comp.users.confirmProvision')}</>}
                        </button>
                    </div>
                </form>
            </div>
        </ModalShell>
    );
}
