import React from 'react';
import { HiOutlineXMark } from 'react-icons/hi2';
import ModalShell from '../../UI/ModalShell';

export interface BulkUpdateUsersModalProps {
    isOpen: boolean;
    onClose: () => void;
    saving: boolean;
    selectedCount: number;
    locale: string;
    t: (key: string, params?: Record<string, any>) => string;
    userGroups: any[];
    groupId: string;
    setGroupId: (value: string) => void;
    expiryDays: string;
    setExpiryDays: (value: string) => void;
    trafficGb: string;
    setTrafficGb: (value: string) => void;
    onSubmit: (e: React.FormEvent) => void;
}

export default function BulkUpdateUsersModal({
    isOpen,
    onClose,
    saving,
    selectedCount,
    locale,
    t,
    userGroups,
    groupId,
    setGroupId,
    expiryDays,
    setExpiryDays,
    trafficGb,
    setTrafficGb,
    onSubmit,
}: BulkUpdateUsersModalProps) {
    return (
        <ModalShell isOpen={isOpen} onClose={() => { if (!saving) onClose(); }}>
            <div className="modal modal-md">
                <div className="modal-header">
                    <h3 className="modal-title">
                        {locale === 'en-US'
                            ? `Bulk Update (${selectedCount} Users)`
                            : `批量调整用户配置（已选 ${selectedCount} 人）`}
                    </h3>
                    <button
                        type="button"
                        className="modal-close"
                        onClick={onClose}
                        disabled={saving}
                        aria-label={t('comp.common.close')}
                        title={t('comp.common.close')}
                    >
                        <HiOutlineXMark />
                    </button>
                </div>
                <form onSubmit={onSubmit}>
                    <div className="modal-body">
                        <p className="text-xs text-muted mb-4">
                            {locale === 'en-US'
                                ? 'Leave any field unchanged/blank to skip modifying it. Updated entitlements automatically sync to nodes.'
                                : '留空或保持“不修改”的项将被跳过；已设置的项将同步更新至各面板节点。'}
                        </p>
                        <div className="form-group">
                            <label htmlFor="users-bulk-group" className="form-label">{locale === 'en-US' ? 'Assign User Group' : '批量设置用户分组'}</label>
                            <select
                                id="users-bulk-group"
                                className="form-select"
                                value={groupId}
                                onChange={(e) => setGroupId(e.target.value)}
                            >
                                <option value="__unchanged__">{locale === 'en-US' ? '— Keep Unchanged —' : '— 保持不变 —'}</option>
                                <option value="">{locale === 'en-US' ? 'Clear Group (Individual Policy)' : '移出分组（改回个人策略）'}</option>
                                {userGroups.map((g: any) => (
                                    <option key={g.id} value={g.id}>{g.name}</option>
                                ))}
                            </select>
                        </div>
                        <div className="form-group">
                            <label htmlFor="users-bulk-expiry" className="form-label">{locale === 'en-US' ? 'Set Expiry From Today (Days, 0 = Permanent)' : '批量设置有效期（自今天起天数，0 表示永久）'}</label>
                            <input
                                id="users-bulk-expiry"
                                type="number"
                                min="0"
                                step="1"
                                className="form-input"
                                value={expiryDays}
                                onChange={(e) => setExpiryDays(e.target.value)}
                                placeholder={locale === 'en-US' ? 'Leave blank to skip (e.g. 30)' : '留空不修改（例如 30）'}
                            />
                        </div>
                        <div className="form-group mb-0">
                            <label htmlFor="users-bulk-traffic" className="form-label">{locale === 'en-US' ? 'Set Traffic Limit (GB, 0 = Unlimited)' : '批量设置流量上限（GB，0 表示不限）'}</label>
                            <input
                                id="users-bulk-traffic"
                                type="number"
                                min="0"
                                step="1"
                                className="form-input"
                                value={trafficGb}
                                onChange={(e) => setTrafficGb(e.target.value)}
                                placeholder={locale === 'en-US' ? 'Leave blank to skip (e.g. 100)' : '留空不修改（例如 100）'}
                            />
                        </div>
                    </div>
                    <div className="modal-footer">
                        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>
                            {t('comp.common.cancel')}
                        </button>
                        <button type="submit" className="btn btn-primary" disabled={saving}>
                            {saving ? <span className="spinner" /> : (locale === 'en-US' ? 'Apply Bulk Update' : '确认批量更新')}
                        </button>
                    </div>
                </form>
            </div>
        </ModalShell>
    );
}
