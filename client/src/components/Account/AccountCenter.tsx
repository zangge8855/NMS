import React, { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import Header from '../Layout/Header';
import SectionHeader from '../UI/SectionHeader';
import api from '../../api/client';
import { copyToClipboard, formatDateTime, getErrorMessage } from '../../utils/format';
import { useAuth } from '../../contexts/AuthContext';
import { useI18n } from '../../contexts/LanguageContext';
import { getPasswordPolicyError, getPasswordPolicyHint } from '../../utils/passwordPolicy';
import TwoFactorPanel from './TwoFactorPanel';
import PasskeyPanel from './PasskeyPanel';
import PasswordStrengthMeter from '../UI/PasswordStrengthMeter';
import { HiOutlineClipboard, HiOutlineEye, HiOutlineEyeSlash, HiOutlinePaperAirplane } from 'react-icons/hi2';

function getAccountCopy(locale = 'zh-CN') {
    if (locale === 'en-US') {
        return {
            title: 'Account',
            profileTitle: 'Account Info',
            profileSubtitle: 'Verify your current email before changing your username or email.',
            passwordTitle: 'Password',
            passwordSubtitle: 'Update your login password.',
            username: 'Username',
            role: 'Role',
            email: 'Login Email',
            verified: 'Verified',
            unverified: 'Unverified',
            userRole: 'User',
            operatorRole: 'Operator',
            auditorRole: 'Auditor',
            adminRole: 'Admin',
            saveProfile: 'Save Account',
            savingProfile: 'Saving',
            profileSaved: 'Account updated',
            profileSaveFailed: 'Failed to update account',
            profileVerifyCode: 'Verification Code',
            profileVerifyHint: 'Any username or email change must be confirmed through the current login email first.',
            profileVerifySent: 'The code was sent to {email}',
            profileVerifySend: 'Send Code',
            profileVerifyResend: 'Resend Code',
            profileVerifySending: 'Sending',
            profileVerifySendFailed: 'Failed to send verification code',
            profileVerifyRequired: 'Send the verification code to the current login email first',
            profileVerifyCodeRequired: 'Enter the verification code from the current login email',
            profileVerifyPlaceholder: 'Enter the 6-digit code',
            profileNoChanges: 'No account changes to save',
            usernameRequired: 'Username is required',
            emailInvalid: 'Invalid email address',
            currentPassword: 'Current Password',
            newPassword: 'New Password',
            confirmPassword: 'Confirm New Password',
            changePassword: 'Change Password',
            passwordChanged: 'Password updated',
            passwordChangeFailed: 'Failed to update password',
            passwordMismatch: 'The new passwords do not match',
            fillAllPasswordFields: 'Fill in all password fields',
            profileDraft: 'Profile draft',
            passwordDraft: 'Password draft',
        };
    }

    return {
        title: '账户',
        profileTitle: '账户信息',
        profileSubtitle: '修改用户名或邮箱前需验证当前邮箱',
        passwordTitle: '登录密码',
        passwordSubtitle: '更新当前账号的登录密码',
        username: '用户名',
        role: '角色',
        email: '登录邮箱',
        verified: '已验证',
        unverified: '未验证',
        userRole: '用户',
        operatorRole: '运维员',
        auditorRole: '审计员',
        adminRole: '管理员',
        saveProfile: '保存账户',
        savingProfile: '正在保存',
        profileSaved: '账户信息已更新',
        profileSaveFailed: '更新账户信息失败',
        profileVerifyCode: '邮箱验证码',
        profileVerifyHint: '修改用户名或登录邮箱前，必须先通过当前旧邮箱验证码确认。',
        profileVerifySent: '验证码已发送到 {email}',
        profileVerifySend: '发送验证码',
        profileVerifyResend: '重新发送',
        profileVerifySending: '发送中',
        profileVerifySendFailed: '发送验证码失败',
        profileVerifyRequired: '请先向当前旧邮箱发送验证码',
        profileVerifyCodeRequired: '请输入当前旧邮箱收到的 6 位验证码',
        profileVerifyPlaceholder: '输入 6 位验证码',
        profileNoChanges: '账户信息没有变化',
        usernameRequired: '用户名不能为空',
        emailInvalid: '邮箱格式不正确',
        currentPassword: '当前密码',
        newPassword: '新密码',
        confirmPassword: '确认新密码',
        changePassword: '修改密码',
        passwordChanged: '密码修改成功',
        passwordChangeFailed: '修改密码失败',
        passwordMismatch: '两次输入的新密码不一致',
        fillAllPasswordFields: '请填写完整的密码字段',
        profileDraft: '资料待保存',
        passwordDraft: '密码待提交',
    };
}

function normalizeEmail(value: any): string {
    return String(value || '').trim().toLowerCase();
}

function normalizeUsername(value: any): string {
    return String(value || '').trim();
}

export default function AccountCenter() {
    const { user, patchUser, updateToken } = useAuth();
    const { locale, t } = useI18n();
    const copy = useMemo(() => getAccountCopy(locale), [locale]);
    const [username, setUsername] = useState('');
    const [email, setEmail] = useState('');
    const [profileSaving, setProfileSaving] = useState(false);
    const [profileCode, setProfileCode] = useState('');
    const [profileCodeSending, setProfileCodeSending] = useState(false);
    const [profileCodeCooldown, setProfileCodeCooldown] = useState(0);
    const [profileCodeSentTo, setProfileCodeSentTo] = useState('');
    const [profileCodeSentDraftKey, setProfileCodeSentDraftKey] = useState('');
    const [oldPassword, setOldPassword] = useState('');
    const [newPassword, setNewPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [showOldPassword, setShowOldPassword] = useState(false);
    const [showNewPassword, setShowNewPassword] = useState(false);
    const [showConfirmPassword, setShowConfirmPassword] = useState(false);
    const [passwordSaving, setPasswordSaving] = useState(false);
    // Telegram self-service binding state
    const [tgStatus, setTgStatus] = useState<{ bound: boolean; tgId: string; botEnabled: boolean } | null>(null);
    const [tgLoading, setTgLoading] = useState(false);
    const [tgBindCode, setTgBindCode] = useState<{ code: string; expiresAt: string } | null>(null);
    const [tgBusy, setTgBusy] = useState(false);

    const loginEmail = normalizeEmail(user?.email);
    const loginUsername = normalizeUsername(user?.username);
    const roleLabel = user?.role === 'admin'
        ? copy.adminRole
        : user?.role === 'operator'
            ? copy.operatorRole
            : user?.role === 'auditor'
                ? copy.auditorRole
                : copy.userRole;
    const profileChanged = normalizeUsername(username) !== loginUsername || normalizeEmail(email) !== loginEmail;
    const profileDraftKey = `${normalizeUsername(username)}\n${normalizeEmail(email)}`;
    const accountInitial = String(loginUsername || loginEmail || copy.title || '?').trim().charAt(0).toUpperCase() || '?';
    const hasPendingPasswordDraft = Boolean(oldPassword || newPassword || confirmPassword);
    const profileDraftLabel = copy.profileDraft;
    const passwordDraftLabel = copy.passwordDraft;

    useEffect(() => {
        setUsername(loginUsername);
        setEmail(loginEmail);
        setProfileCode('');
        setProfileCodeSentTo('');
        setProfileCodeSentDraftKey('');
    }, [loginEmail, loginUsername]);

    useEffect(() => {
        if (profileCodeCooldown <= 0) return undefined;
        const timer = window.setInterval(() => {
            setProfileCodeCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
        }, 1000);
        return () => window.clearInterval(timer);
    }, [profileCodeCooldown]);

    useEffect(() => {
        let active = true;
        if (typeof api.get !== 'function') return undefined;
        setTgLoading(true);
        Promise.resolve(api.get('/auth/telegram/status'))
            .then((res) => {
                if (!active) return;
                setTgStatus(res?.data?.obj || { bound: false, tgId: '', botEnabled: false });
            })
            .catch(() => {
                if (active) setTgStatus({ bound: false, tgId: '', botEnabled: false });
            })
            .finally(() => {
                if (active) setTgLoading(false);
            });
        return () => { active = false; };
    }, []);

    const handleIssueTgBindCode = async () => {
        if (tgBusy) return;
        setTgBusy(true);
        try {
            const res = await api.post('/auth/telegram/bind-code');
            if (res.data?.obj?.code) {
                setTgBindCode(res.data.obj);
                toast.success(res.data?.msg || (locale === 'en-US' ? 'Bind code generated' : '绑定码已生成'));
            }
        } catch (err: any) {
            toast.error(getErrorMessage(err, locale === 'en-US' ? 'Failed to generate bind code' : '生成绑定码失败', locale));
        } finally {
            setTgBusy(false);
        }
    };

    const handleUnbindTg = async () => {
        if (tgBusy) return;
        setTgBusy(true);
        try {
            await api.delete('/auth/telegram/bind');
            setTgBindCode(null);
            setTgStatus((prev) => ({ ...(prev || { botEnabled: false }), bound: false, tgId: '' }));
            toast.success(locale === 'en-US' ? 'Telegram unlinked' : '已解绑 Telegram');
        } catch (err: any) {
            toast.error(getErrorMessage(err, locale === 'en-US' ? 'Failed to unlink Telegram' : '解绑 Telegram 失败', locale));
        } finally {
            setTgBusy(false);
        }
    };

    useEffect(() => {
        if (!profileCodeSentDraftKey) return;
        if (profileCodeSentDraftKey === profileDraftKey) return;
        setProfileCode('');
        setProfileCodeSentTo('');
        setProfileCodeSentDraftKey('');
    }, [profileCodeSentDraftKey, profileDraftKey]);

    const validateProfileDraft = () => {
        const nextUsername = normalizeUsername(username);
        const nextEmail = normalizeEmail(email);
        if (!nextUsername) {
            toast.error(copy.usernameRequired);
            return null;
        }
        if (!nextEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
            toast.error(copy.emailInvalid);
            return null;
        }
        if (nextUsername === loginUsername && nextEmail === loginEmail) {
            toast.error(copy.profileNoChanges);
            return null;
        }
        return {
            nextUsername,
            nextEmail,
            draftKey: `${nextUsername}\n${nextEmail}`,
        };
    };

    const handleSendProfileCode = async () => {
        const draft = validateProfileDraft();
        if (!draft) return;

        setProfileCodeSending(true);
        try {
            const res = await api.post('/auth/profile/send-code', {
                username: draft.nextUsername,
                email: draft.nextEmail,
            });
            const sentTo = String(res.data?.obj?.verificationEmail || res.data?.obj?.email || loginEmail || draft.nextEmail || '').trim();
            setProfileCode('');
            setProfileCodeSentTo(sentTo);
            setProfileCodeSentDraftKey(draft.draftKey);
            setProfileCodeCooldown(60);
            toast.success(res.data?.msg || copy.profileVerifySent.replace('{email}', sentTo));
        } catch (error: any) {
            toast.error(getErrorMessage(error, copy.profileVerifySendFailed, locale));
        }
        setProfileCodeSending(false);
    };

    const handleSaveProfile = async () => {
        const draft = validateProfileDraft();
        if (!draft) return;
        const code = String(profileCode || '').trim();
        if (!profileCodeSentTo || profileCodeSentDraftKey !== draft.draftKey) {
            toast.error(copy.profileVerifyRequired);
            return;
        }
        if (!/^\d{6}$/.test(code)) {
            toast.error(copy.profileVerifyCodeRequired);
            return;
        }

        setProfileSaving(true);
        try {
            const res = await api.put('/auth/profile', {
                username: draft.nextUsername,
                email: draft.nextEmail,
                code,
            });
            patchUser?.(res.data?.obj || { username: draft.nextUsername, email: draft.nextEmail });
            setProfileCode('');
            setProfileCodeSentTo('');
            setProfileCodeSentDraftKey('');
            toast.success(res.data?.msg || copy.profileSaved);
        } catch (error: any) {
            toast.error(getErrorMessage(error, copy.profileSaveFailed, locale));
        }
        setProfileSaving(false);
    };

    const handleChangePassword = async () => {
        const currentPassword = String(oldPassword || '');
        const nextPassword = String(newPassword || '');
        const repeatedPassword = String(confirmPassword || '');

        if (!currentPassword || !nextPassword || !repeatedPassword) {
            toast.error(copy.fillAllPasswordFields);
            return;
        }
        if (nextPassword !== repeatedPassword) {
            toast.error(copy.passwordMismatch);
            return;
        }

        const passwordError = getPasswordPolicyError(nextPassword, locale);
        if (passwordError) {
            toast.error(passwordError);
            return;
        }

        setPasswordSaving(true);
        try {
            const res = await api.put('/auth/change-password', {
                oldPassword: currentPassword,
                newPassword: nextPassword,
            });
            if (res.data?.token) {
                updateToken(String(res.data.token), { persistent: res.data?.persistent });
            }
            if (res.data?.user) {
                patchUser(res.data.user);
            }
            setOldPassword('');
            setNewPassword('');
            setConfirmPassword('');
            toast.success(copy.passwordChanged);
        } catch (error: any) {
            toast.error(getErrorMessage(error, copy.passwordChangeFailed, locale));
        }
        setPasswordSaving(false);
    };

    return (
        <>
            <Header title={copy.title} />
            <div className="page-content page-content--wide page-enter account-page">
                <div className="account-shell">
                    <div className="card account-identity-card">
                        <div className="account-identity-hero">
                            <div className="user-avatar user-avatar-lg account-identity-avatar">{accountInitial}</div>
                            <div className="account-identity-copy">
                                <div className="account-identity-head">
                                    <div className="account-identity-name">{loginUsername || copy.title}</div>
                                    <div className="account-role-row">
                                        <span className="badge badge-neutral">{roleLabel}</span>
                                        <span className={`badge ${user?.emailVerified ? 'badge-success' : 'badge-neutral'}`}>
                                            {user?.emailVerified ? copy.verified : copy.unverified}
                                        </span>
                                        {profileChanged ? <span className="badge badge-info">{profileDraftLabel}</span> : null}
                                        {hasPendingPasswordDraft ? <span className="badge badge-warning">{passwordDraftLabel}</span> : null}
                                    </div>
                                </div>
                                <div className="account-identity-email">{loginEmail || '—'}</div>
                            </div>
                        </div>
                    </div>

                    <div className="card account-profile-card">
                        <SectionHeader
                            compact divider
                            title={copy.profileTitle}
                        />
                        <div className="account-profile-grid">
                            <div className="form-group mb-0">
                                <label className="form-label" htmlFor="account-username">{copy.username}</label>
                                <input
                                    id="account-username"
                                    className="form-input"
                                    aria-label={copy.username}
                                    value={username}
                                    onChange={(event) => setUsername(event.target.value)}
                                    autoComplete="username"
                                />
                            </div>
                            <div className="form-group mb-0">
                                <label className="form-label" htmlFor="account-email">{copy.email}</label>
                                <input
                                    id="account-email"
                                    type="email"
                                    className="form-input"
                                    aria-label={copy.email}
                                    value={email}
                                    onChange={(event) => setEmail(event.target.value)}
                                    autoComplete="email"
                                    placeholder="user@example.com"
                                />
                            </div>
                            {(profileChanged || Boolean(profileCodeSentTo)) && (
                                <div className="form-group mb-0 account-profile-verify">
                                    <label className="form-label" htmlFor="account-profile-code">{copy.profileVerifyCode}</label>
                                    <div className="account-profile-verify-row">
                                        <input
                                            id="account-profile-code"
                                            className="form-input"
                                            aria-label={copy.profileVerifyCode}
                                            inputMode="numeric"
                                            autoComplete="one-time-code"
                                            value={profileCode}
                                            onChange={(event) => setProfileCode(event.target.value.replace(/\D+/g, '').slice(0, 6))}
                                            placeholder={copy.profileVerifyPlaceholder}
                                        />
                                        <button
                                            type="button"
                                            className="btn btn-secondary btn-sm"
                                            onClick={handleSendProfileCode}
                                            disabled={profileCodeSending || !profileChanged || profileCodeCooldown > 0}
                                        >
                                            {profileCodeSending
                                                ? <span className="spinner" />
                                                : profileCodeCooldown > 0
                                                    ? `${profileCodeCooldown}s`
                                                    : (profileCodeSentTo ? copy.profileVerifyResend : copy.profileVerifySend)}
                                        </button>
                                    </div>
                                    <div className="account-profile-verify-note">
                                        {profileCodeSentTo
                                            ? copy.profileVerifySent.replace('{email}', profileCodeSentTo)
                                            : copy.profileVerifyHint}
                                    </div>
                                </div>
                            )}
                        </div>
                        <div className="account-actions">
                            <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                onClick={handleSaveProfile}
                                disabled={profileSaving || !profileChanged || !/^\d{6}$/.test(String(profileCode || '').trim())}
                            >
                                {profileSaving ? <span className="spinner" /> : copy.saveProfile}
                            </button>
                        </div>
                    </div>

                    <div className="card account-password-card">
                        <SectionHeader
                            compact divider
                            title={copy.passwordTitle}
                        />
                        <form
                            className="account-password-grid"
                            onSubmit={(event) => {
                                event.preventDefault();
                                handleChangePassword();
                            }}
                        >
                            {/* Lets password managers attach the new password to the right account. */}
                            <input
                                type="text"
                                name="username"
                                autoComplete="username"
                                value={loginUsername}
                                readOnly
                                hidden
                                aria-hidden="true"
                                tabIndex={-1}
                            />
                            <div className="form-group mb-0">
                                <label className="form-label" htmlFor="account-current-password">{copy.currentPassword}</label>
                                <div className="input-icon-wrapper">
                                    <input
                                        id="account-current-password"
                                        type={showOldPassword ? 'text' : 'password'}
                                        className="form-input input-with-trailing-action"
                                        aria-label={copy.currentPassword}
                                        value={oldPassword}
                                        onChange={(event) => setOldPassword(event.target.value)}
                                        autoComplete="current-password"
                                    />
                                    <button
                                        type="button"
                                        className="input-trailing-action-btn"
                                        onClick={() => setShowOldPassword((prev) => !prev)}
                                        aria-pressed={showOldPassword}
                                        aria-label={showOldPassword ? t('comp.common.hidePassword') : t('comp.common.showPassword')}
                                    >
                                        {showOldPassword ? <HiOutlineEyeSlash aria-hidden="true" /> : <HiOutlineEye aria-hidden="true" />}
                                    </button>
                                </div>
                            </div>
                            <div className="form-group mb-0">
                                <label className="form-label" htmlFor="account-new-password">{copy.newPassword}</label>
                                <div className="input-icon-wrapper">
                                    <input
                                        id="account-new-password"
                                        type={showNewPassword ? 'text' : 'password'}
                                        className="form-input input-with-trailing-action"
                                        aria-label={copy.newPassword}
                                        value={newPassword}
                                        onChange={(event) => setNewPassword(event.target.value)}
                                        autoComplete="new-password"
                                    />
                                    <button
                                        type="button"
                                        className="input-trailing-action-btn"
                                        onClick={() => setShowNewPassword((prev) => !prev)}
                                        aria-pressed={showNewPassword}
                                        aria-label={showNewPassword ? t('comp.common.hidePassword') : t('comp.common.showPassword')}
                                    >
                                        {showNewPassword ? <HiOutlineEyeSlash aria-hidden="true" /> : <HiOutlineEye aria-hidden="true" />}
                                    </button>
                                </div>
                                <PasswordStrengthMeter password={newPassword} locale={locale} />
                            </div>
                            <div className="form-group mb-0">
                                <label className="form-label" htmlFor="account-confirm-password">{copy.confirmPassword}</label>
                                <div className="input-icon-wrapper">
                                    <input
                                        id="account-confirm-password"
                                        type={showConfirmPassword ? 'text' : 'password'}
                                        className="form-input input-with-trailing-action"
                                        aria-label={copy.confirmPassword}
                                        value={confirmPassword}
                                        onChange={(event) => setConfirmPassword(event.target.value)}
                                        autoComplete="new-password"
                                    />
                                    <button
                                        type="button"
                                        className="input-trailing-action-btn"
                                        onClick={() => setShowConfirmPassword((prev) => !prev)}
                                        aria-pressed={showConfirmPassword}
                                        aria-label={showConfirmPassword ? t('comp.common.hidePassword') : t('comp.common.showPassword')}
                                    >
                                        {showConfirmPassword ? <HiOutlineEyeSlash aria-hidden="true" /> : <HiOutlineEye aria-hidden="true" />}
                                    </button>
                                </div>
                                {confirmPassword && newPassword !== confirmPassword && (
                                    <div className="text-xs text-danger mt-1" role="alert">{copy.passwordMismatch}</div>
                                )}
                            </div>
                            <div className="account-password-submit">
                                <p className="account-card-note">{getPasswordPolicyHint(locale)}</p>
                                <button
                                    type="submit"
                                    className="btn btn-primary btn-sm"
                                    disabled={passwordSaving || !oldPassword || !newPassword || !confirmPassword || newPassword !== confirmPassword}
                                >
                                    {passwordSaving ? <span className="spinner" /> : copy.changePassword}
                                </button>
                            </div>
                        </form>
                    </div>

                    <div className="card account-twofactor-card">
                        <div className="account-twofactor-head">
                            <div className="account-twofactor-copy">
                                <h2 className="account-twofactor-title">
                                    <HiOutlinePaperAirplane /> {locale === 'en-US' ? 'Telegram Self-Service' : '绑定 Telegram 助手'}
                                </h2>
                                <p className="account-twofactor-subtitle">
                                    {locale === 'en-US'
                                        ? 'Link your Telegram account to query usage (/myinfo) and fetch subscription links (/sub) in a private DM with the bot.'
                                        : '绑定个人 Telegram 后，可私聊机器人发送 /myinfo 查询流量到期、发送 /sub 获取最新订阅链接。'}
                                </p>
                            </div>
                            <span className={`badge ${tgStatus?.bound ? 'badge-success' : 'badge-neutral'}`}>
                                {tgLoading
                                    ? <span className="spinner spinner-xs" />
                                    : tgStatus?.bound
                                        ? (locale === 'en-US' ? 'Linked' : '已绑定')
                                        : (locale === 'en-US' ? 'Not Linked' : '未绑定')}
                            </span>
                        </div>
                        <div className="account-twofactor-section">
                            {tgStatus?.bound ? (
                                <div className="flex items-center justify-between flex-wrap gap-3">
                                    <div className="text-sm text-muted">
                                        Telegram ID: <code className="font-mono">{tgStatus.tgId}</code>
                                    </div>
                                    <button
                                        type="button"
                                        className="btn btn-secondary btn-sm"
                                        onClick={handleUnbindTg}
                                        disabled={tgBusy}
                                    >
                                        {tgBusy ? <span className="spinner" /> : (locale === 'en-US' ? 'Unlink Telegram' : '解除绑定')}
                                    </button>
                                </div>
                            ) : (
                                <div className="flex flex-col gap-3">
                                    <div>
                                        <button
                                            type="button"
                                            className="btn btn-primary btn-sm"
                                            onClick={handleIssueTgBindCode}
                                            disabled={tgBusy || tgLoading}
                                        >
                                            {tgBusy ? <span className="spinner" /> : (locale === 'en-US' ? 'Generate One-Time Bind Code' : '生成一次性绑定码')}
                                        </button>
                                    </div>
                                    {tgBindCode && (
                                        <div className="p-3 rounded border border-stroke-soft bg-surface-soft flex flex-col gap-2">
                                            <div className="text-xs text-muted">
                                                {locale === 'en-US'
                                                    ? `DM the bot with the command below (valid until ${formatDateTime(tgBindCode.expiresAt, locale)}):`
                                                    : `请私聊机器人发送以下指令（有效期至 ${formatDateTime(tgBindCode.expiresAt, locale)}）：`}
                                            </div>
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <code className="font-mono text-sm font-semibold">{`/bind ${tgBindCode.code}`}</code>
                                                <button
                                                    type="button"
                                                    className="btn btn-secondary btn-xs"
                                                    onClick={async () => {
                                                        const ok = await copyToClipboard(`/bind ${tgBindCode.code}`);
                                                        if (ok) toast.success(locale === 'en-US' ? 'Bind command copied' : '绑定指令已复制');
                                                    }}
                                                >
                                                    <HiOutlineClipboard /> {locale === 'en-US' ? 'Copy' : '复制'}
                                                </button>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>

                    <TwoFactorPanel locale={locale} />
                    <PasskeyPanel locale={locale} />
                </div>
            </div>
        </>
    );
}
