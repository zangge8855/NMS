import React from 'react';
import toast from 'react-hot-toast';
import { HiOutlineClipboard, HiOutlineTicket, HiOutlineXMark } from 'react-icons/hi2';
import ModalShell from '../../UI/ModalShell';
import { copyToClipboard, formatDateOnly } from '../../../utils/format';

export interface GuestPassModalProps {
    isOpen: boolean;
    onClose: () => void;
    locale: string;
    t: (key: string, params?: Record<string, any>) => string;
    guestDuration: number;
    setGuestDuration: (value: number) => void;
    guestTrafficGb: number;
    setGuestTrafficGb: (value: number) => void;
    guestNote: string;
    setGuestNote: (value: string) => void;
    guestCreating: boolean;
    guestResult: any;
    onSubmit: () => void;
}

export default function GuestPassModal({
    isOpen,
    onClose,
    locale,
    t,
    guestDuration,
    setGuestDuration,
    guestTrafficGb,
    setGuestTrafficGb,
    guestNote,
    setGuestNote,
    guestCreating,
    guestResult,
    onSubmit,
}: GuestPassModalProps) {
    return (
        <ModalShell isOpen={isOpen} onClose={onClose}>
            <div className="modal modal-lg">
                <div className="modal-header">
                    <h3 className="modal-title flex items-center gap-2">
                        <HiOutlineTicket className="w-5 h-5" />
                        {locale === 'en-US' ? 'Generate Guest Temporary Pass' : '生成访客临时试用订阅码'}
                    </h3>
                    <button
                        type="button"
                        className="modal-close"
                        onClick={onClose}
                        aria-label={t('pages.usersHub.groups.modal.close')}
                        title={t('pages.usersHub.groups.modal.close')}
                    >
                        <HiOutlineXMark />
                    </button>
                </div>
                {!guestResult ? (
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            onSubmit();
                        }}
                    >
                        <div className="modal-body space-y-4 pt-2">
                            <div className="text-xs text-muted leading-relaxed">
                                {locale === 'en-US'
                                    ? 'Generate a temporary trial account with limited duration and traffic limit. The account will automatically expire when duration ends.'
                                    : '生成一个具有限时时长与限额流量的临时体验账号，到期后系统将自动失效回收，无需手动清理。'}
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                <div className="form-group">
                                    <label htmlFor="users-hub-guest-duration" className="form-label">{locale === 'en-US' ? 'Valid Duration' : '有效时长'}</label>
                                    <select
                                        id="users-hub-guest-duration"
                                        name="usersHubGuestDuration"
                                        className="form-select"
                                        value={guestDuration}
                                        onChange={(e) => setGuestDuration(Number(e.target.value))}
                                    >
                                        <option value={6}>{locale === 'en-US' ? '6 Hours' : '6 小时'}</option>
                                        <option value={24}>{locale === 'en-US' ? '24 Hours (1 Day)' : '24 小时 (1 天)'}</option>
                                        <option value={72}>{locale === 'en-US' ? '72 Hours (3 Days)' : '72 小时 (3 天)'}</option>
                                        <option value={168}>{locale === 'en-US' ? '7 Days' : '7 天'}</option>
                                    </select>
                                </div>
                                <div className="form-group">
                                    <label htmlFor="users-hub-guest-traffic-gb" className="form-label">{locale === 'en-US' ? 'Traffic Quota (GB)' : '流量限额 (GB)'}</label>
                                    <select
                                        id="users-hub-guest-traffic-gb"
                                        name="usersHubGuestTrafficGb"
                                        className="form-select"
                                        value={guestTrafficGb}
                                        onChange={(e) => setGuestTrafficGb(Number(e.target.value))}
                                    >
                                        <option value={1}>1 GB</option>
                                        <option value={2}>2 GB</option>
                                        <option value={5}>5 GB</option>
                                        <option value={10}>10 GB</option>
                                        <option value={20}>20 GB</option>
                                    </select>
                                </div>
                            </div>

                            <div className="form-group">
                                <label htmlFor="users-hub-guest-note" className="form-label">{locale === 'en-US' ? 'Remarks / Note' : '备注说明'}</label>
                                <input
                                    id="users-hub-guest-note"
                                    name="usersHubGuestNote"
                                    type="text"
                                    className="form-input"
                                    value={guestNote}
                                    onChange={(e) => setGuestNote(e.target.value)}
                                    placeholder={locale === 'en-US' ? 'e.g. Trial for friend' : '例如: 朋友临时测速体验'}
                                />
                            </div>
                        </div>

                        <div className="modal-footer">
                            <button type="button" className="btn btn-secondary" onClick={onClose}>
                                {t('comp.common.cancel')}
                            </button>
                            <button type="submit" className="btn btn-primary" disabled={guestCreating}>
                                {guestCreating ? <span className="spinner" /> : <><HiOutlineTicket /> {locale === 'en-US' ? 'Generate Pass' : '生成试用码'}</>}
                            </button>
                        </div>
                    </form>
                ) : (
                    <>
                        <div className="modal-body space-y-4 pt-2 animate-fade-in">
                            <div className="p-4 rounded-xl bg-surface-panel border border-stroke-soft text-primary text-xs font-semibold flex items-center gap-2">
                                <span className="status-dot is-online shrink-0" aria-hidden="true" />
                                <span>{locale === 'en-US' ? 'Guest pass created' : '访客账号已生成'}</span>
                            </div>

                            <div className="p-4 rounded-xl bg-surface-panel border border-stroke-soft space-y-3 text-xs">
                                <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-500 text-[11px] font-medium leading-relaxed">
                                    {locale === 'en-US'
                                        ? 'Guest accounts are limited to subscription access and cannot sign in to the panel.'
                                        : '访客账号仅限订阅使用，无法登录管理后台。'}
                                </div>

                                {guestResult.subscriptionUrl && (
                                    <div className="space-y-1.5 pt-1">
                                        <div className="text-muted font-semibold">{locale === 'en-US' ? 'Subscription URL' : '订阅链接'}</div>
                                        <div className="flex gap-2">
                                            <input
                                                name="usersHubGuestResultSubscriptionUrl"
                                                aria-label={locale === 'en-US' ? 'Subscription URL' : '订阅链接'}
                                                className="form-input font-mono text-xs"
                                                value={guestResult.subscriptionUrl}
                                                readOnly
                                            />
                                            <button
                                                type="button"
                                                className="btn btn-secondary btn-sm shrink-0"
                                                onClick={async () => {
                                                    const ok = await copyToClipboard(guestResult.subscriptionUrl);
                                                    if (ok) {
                                                        toast.success(locale === 'en-US' ? 'Subscription URL copied' : '已复制订阅链接');
                                                    } else {
                                                        toast.error(t('comp.common.copyFailed'));
                                                    }
                                                }}
                                            >
                                                <HiOutlineClipboard /> {locale === 'en-US' ? 'Copy Link' : '复制链接'}
                                            </button>
                                        </div>
                                    </div>
                                )}

                                <div className="flex justify-between py-1.5 border-t border-b border-stroke-soft">
                                    <span className="text-muted">{locale === 'en-US' ? 'Username' : '临时用户识别码'}</span>
                                    <span className="font-mono font-bold text-primary">{guestResult.username}</span>
                                </div>
                                <div className="flex justify-between py-1 border-b border-stroke-soft">
                                    <span className="text-muted">{locale === 'en-US' ? 'Traffic Quota' : '流量限额'}</span>
                                    <span className="font-bold text-primary">{guestResult.trafficLimitGb} GB</span>
                                </div>
                                <div className="flex justify-between py-1">
                                    <span className="text-muted">{locale === 'en-US' ? 'Expires At' : '有效期至'}</span>
                                    <span className="font-mono text-warning font-semibold">{formatDateOnly(guestResult.expiresAt, locale)}</span>
                                </div>
                            </div>
                        </div>

                        <div className="modal-footer">
                            <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={async () => {
                                    const copyText = locale === 'en-US'
                                        ? `[NMS Guest Pass]\nSubscription URL: ${guestResult.subscriptionUrl || 'See panel'}\nID: ${guestResult.username}\nTraffic Limit: ${guestResult.trafficLimitGb} GB\nExpires At: ${guestResult.expiresAt}\n(Subscription access only; panel login is disabled.)`
                                        : `【NMS 临时访客节点】\n订阅链接：${guestResult.subscriptionUrl || '见管理面板'}\n识别码：${guestResult.username}\n流量上限：${guestResult.trafficLimitGb} GB\n有效期至：${guestResult.expiresAt}\n（仅限客户端导入订阅，无法登录后台）`;
                                    const ok = await copyToClipboard(copyText);
                                    if (ok) {
                                        toast.success(locale === 'en-US' ? 'Guest pass copied' : '已复制访客信息');
                                    } else {
                                        toast.error(t('comp.common.copyFailed'));
                                    }
                                }}
                            >
                                <HiOutlineClipboard /> {locale === 'en-US' ? 'Copy All Info' : '复制完整信息'}
                            </button>
                            <button type="button" className="btn btn-primary" onClick={onClose}>
                                {t('comp.users.close')}
                            </button>
                        </div>
                    </>
                )}
            </div>
        </ModalShell>
    );
}
