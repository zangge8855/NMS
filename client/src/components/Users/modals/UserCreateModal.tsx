import React from 'react';
import toast from 'react-hot-toast';
import {
    HiOutlineArrowPath,
    HiOutlineCheck,
    HiOutlineClipboard,
    HiOutlineEye,
    HiOutlineEyeSlash,
    HiOutlineXMark,
} from 'react-icons/hi2';
import ModalShell from '../../UI/ModalShell';
import ModalDirtyBadge from '../../UI/ModalDirtyBadge';
import PasswordStrengthMeter from '../../UI/PasswordStrengthMeter';
import { copyToClipboard } from '../../../utils/format';
import { getPasswordPolicyHint } from '../../../utils/passwordPolicy';
import { generateSecurePassword } from '../../../utils/crypto';

export interface UserCreateModalProps {
    isOpen: boolean;
    saving: boolean;
    dirty: boolean;
    setDirty: (v: boolean) => void;
    closeRef: React.MutableRefObject<(() => void) | null>;
    onClose: () => void;
    onSubmit: (e: React.FormEvent) => void;
    locale: string;
    t: (key: string, params?: Record<string, any>) => string;
    username: string;
    setUsername: (v: string) => void;
    email: string;
    setEmail: (v: string) => void;
    groupId: string;
    setGroupId: (v: string) => void;
    userGroups: any[];
    canManageStaff: boolean;
    role: string;
    setRole: (v: any) => void;
    password: string;
    setPassword: (v: string) => void;
    showPassword: boolean;
    setShowPassword: React.Dispatch<React.SetStateAction<boolean>>;
    provisionAfterCreate: boolean;
    setProvisionAfterCreate: (v: boolean) => void;
}

export default function UserCreateModal({
    isOpen,
    saving,
    dirty,
    setDirty,
    closeRef,
    onClose,
    onSubmit,
    locale,
    t,
    username,
    setUsername,
    email,
    setEmail,
    groupId,
    setGroupId,
    userGroups,
    canManageStaff,
    role,
    setRole,
    password,
    setPassword,
    showPassword,
    setShowPassword,
    provisionAfterCreate,
    setProvisionAfterCreate,
}: UserCreateModalProps) {
    return (
        <ModalShell isOpen={isOpen} onClose={saving ? () => {} : onClose} isDirty={dirty} closeRef={closeRef}>
            <div className="modal modal-lg">
                <div className="modal-header">
                    <div className="modal-title-group">
                        <h3 className="modal-title">{t('pages.usersHub.createModal.title')}</h3>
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
                <form onSubmit={onSubmit} onChange={() => setDirty(true)}>
                    <div className="modal-body">
                        <div className="page-field-grid">
                            <div className="form-group">
                                <label htmlFor="users-hub-create-modal-username" className="form-label">{t('pages.usersHub.createModal.username')}</label>
                                <input
                                    id="users-hub-create-modal-username"
                                    name="usersHubCreateModalUsername"
                                    className="form-input"
                                    value={username}
                                    onChange={(e) => setUsername(e.target.value)}
                                    placeholder={t('comp.users.usernamePlaceholder')}
                                    autoComplete="off"
                                />
                            </div>
                            <div className="form-group">
                                <label htmlFor="users-hub-create-modal-email" className="form-label">{t('pages.usersHub.createModal.email')}</label>
                                <input
                                    id="users-hub-create-modal-email"
                                    name="usersHubCreateModalEmail"
                                    type="email"
                                    className="form-input"
                                    value={email}
                                    onChange={(e) => setEmail(e.target.value)}
                                    placeholder={t('pages.usersHub.createModal.emailHint')}
                                />
                            </div>
                            <div className="form-group">
                                <label htmlFor="users-hub-create-modal-user-group" className="form-label">{t('pages.usersHub.createModal.userGroup')}</label>
                                <select
                                    id="users-hub-create-modal-user-group"
                                    name="usersHubCreateModalUserGroup"
                                    className="form-select"
                                    value={groupId}
                                    onChange={(e) => setGroupId(e.target.value)}
                                >
                                    <option value="">{t('pages.usersHub.createModal.noGroup')}</option>
                                    {userGroups.map((group) => (
                                        <option key={group.id} value={group.id}>{group.name}</option>
                                    ))}
                                </select>
                            </div>
                            <div className="form-group">
                                <label htmlFor="users-hub-shell-role-user" className="form-label">{locale === 'en-US' ? 'Account Role' : '账号角色'}</label>
                                <select
                                    id="users-hub-shell-role-user"
                                    name="usersHubShellRoleUser"
                                    className="form-select"
                                    value={canManageStaff ? role : 'user'}
                                    onChange={(e) => setRole(canManageStaff ? (e.target.value as any) : 'user')}
                                >
                                    <option value="user">{t('shell.roleUser')}</option>
                                    {canManageStaff && (
                                        <>
                                            <option value="operator">{t('shell.roleOperator')}</option>
                                            <option value="auditor">{t('shell.roleAuditor')}</option>
                                            <option value="admin">{t('shell.roleAdmin')}</option>
                                        </>
                                    )}
                                </select>
                            </div>
                            <div className="form-group page-field-wide">
                                <label htmlFor="users-hub-create-modal-initial-password" className="form-label">{t('pages.usersHub.createModal.initialPassword')}</label>
                                <div className="password-field">
                                    <input
                                        id="users-hub-create-modal-initial-password"
                                        name="usersHubCreateModalInitialPassword"
                                        type={showPassword ? 'text' : 'password'}
                                        autoComplete="new-password"
                                        className="form-input font-mono"
                                        value={password}
                                        onChange={(e) => setPassword(e.target.value)}
                                        placeholder={t('comp.users.passwordPlaceholder')}
                                    />
                                    <button
                                        type="button"
                                        className="btn btn-secondary btn-sm btn-icon"
                                        onClick={() => setShowPassword((v) => !v)}
                                        title={showPassword ? t('comp.users.hidePassword') : t('comp.users.showPassword')}
                                        aria-label={showPassword ? t('comp.users.hidePassword') : t('comp.users.showPassword')}
                                    >
                                        {showPassword ? <HiOutlineEyeSlash /> : <HiOutlineEye />}
                                    </button>
                                    <button
                                        type="button"
                                        className="btn btn-secondary btn-sm btn-icon"
                                        onClick={async () => {
                                            const ok = await copyToClipboard(password);
                                            if (ok) {
                                                toast.success(t('comp.users.passwordCopied'));
                                            } else {
                                                toast.error(t('comp.common.copyFailed'));
                                            }
                                        }}
                                        title={t('comp.users.copyPassword')}
                                        aria-label={t('comp.users.copyPassword')}
                                    >
                                        <HiOutlineClipboard />
                                    </button>
                                    <button
                                        type="button"
                                        className="btn btn-secondary btn-sm btn-icon"
                                        onClick={() => {
                                            setDirty(true);
                                            setPassword(generateSecurePassword());
                                        }}
                                        title={t('comp.users.genPassword')}
                                        aria-label={t('comp.users.genPassword')}
                                    >
                                        <HiOutlineArrowPath />
                                    </button>
                                </div>
                                <PasswordStrengthMeter password={password} locale={locale} />
                                <p className="text-muted text-sm mt-1">{getPasswordPolicyHint(locale)}</p>
                            </div>
                        </div>
                        <div className="form-group mt-4">
                            <label className="form-check-label">
                                <input
                                    name="usersHubField5"
                                    type="checkbox"
                                    checked={provisionAfterCreate}
                                    onChange={(e) => setProvisionAfterCreate(e.target.checked)}
                                />
                                {t('comp.users.createProvisionToggle')}
                            </label>
                        </div>
                    </div>
                    <div className="modal-footer">
                        <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => (closeRef.current ? closeRef.current() : onClose())}
                            disabled={saving}
                        >
                            {t('pages.usersHub.groups.modal.cancel')}
                        </button>
                        <button type="submit" className="btn btn-primary" disabled={saving}>
                            {saving ? <span className="spinner" /> : <><HiOutlineCheck /> {t('comp.users.createAccountBtn')}</>}
                        </button>
                    </div>
                </form>
            </div>
        </ModalShell>
    );
}
