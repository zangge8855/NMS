import userStore from '../store/userStore.js';
import type { User, SanitizedUser } from '../types/index.js';

const userRepository = {
    list(): SanitizedUser[] {
        return userStore.getAll();
    },

    add(payload: any): SanitizedUser {
        return userStore.add(payload);
    },

    getById(id: string): SanitizedUser | undefined {
        return userStore.getById(id);
    },

    getByUsername(username: string): User | undefined {
        return userStore.getByUsername(username);
    },

    getByEmail(email: string): User | undefined {
        return userStore.getByEmail(email);
    },

    getByLoginIdentifier(identifier: string): User | undefined {
        return userStore.getByLoginIdentifier(identifier);
    },

    getBySubscriptionEmail(email: string): User | undefined {
        return userStore.getBySubscriptionEmail(email);
    },

    getBySubscriptionAliasPath(path: string): User | undefined {
        return userStore.getBySubscriptionAliasPath(path);
    },

    getByTgId(tgId: string | number): User | undefined {
        return userStore.getByTgId(tgId);
    },

    setTelegramBinding(userId: string, tgId: string | number | null): any {
        return userStore.setTelegramBinding(userId, tgId);
    },

    issueTelegramBindCode(userId: string, ttlMs?: number): { code: string; expiresAt: string } {
        return userStore.issueTelegramBindCode(userId, ttlMs);
    },

    consumeTelegramBindCode(code: unknown): { userId: string } | null {
        return userStore.consumeTelegramBindCode(code);
    },

    authenticate(identifier: string, password: string): any {
        return userStore.authenticate(identifier, password);
    },

    setSubscriptionEmail(id: string, email: string): SanitizedUser {
        return userStore.setSubscriptionEmail(id, email);
    },

    setEnabled(id: string, enabled: boolean): SanitizedUser {
        return userStore.setEnabled(id, enabled);
    },

    update(id: string, data: any): SanitizedUser {
        return userStore.update(id, data);
    },

    remove(id: string): boolean {
        return userStore.remove(id);
    },

    clearPasswordResetCode(id: string): boolean {
        return userStore.clearPasswordResetCode(id);
    },

    setVerifyCode(id: string, code: string, expiresAt: number): boolean {
        return userStore.setVerifyCode(id, code, expiresAt);
    },

    setEmailVerified(id: string): boolean {
        return userStore.setEmailVerified(id);
    },

    setProfileUpdateVerification(id: string, payload: any): boolean {
        return userStore.setProfileUpdateVerification(id, payload);
    },

    clearProfileUpdateVerification(id: string): boolean {
        return userStore.clearProfileUpdateVerification(id);
    },

    setPasswordResetCode(id: string, code: string, expiresAt: number): boolean {
        return userStore.setPasswordResetCode(id, code, expiresAt);
    },

    recordVerifyCodeFailure(id: string, maxAttempts?: number) {
        return userStore.recordVerifyCodeFailure(id, maxAttempts);
    },

    recordResetCodeFailure(id: string, maxAttempts?: number) {
        return userStore.recordResetCodeFailure(id, maxAttempts);
    },

    recordProfileVerifyFailure(id: string, maxAttempts?: number) {
        return userStore.recordProfileVerifyFailure(id, maxAttempts);
    },

    setTwoFactor(id: string, payload: any): boolean {
        return userStore.setTwoFactor(id, payload);
    },

    setTwoFactorBackupCodes(id: string, backupCodeHashes: string[]): boolean {
        return userStore.setTwoFactorBackupCodes(id, backupCodeHashes);
    },

    clearTwoFactor(id: string): boolean {
        return userStore.clearTwoFactor(id);
    },

    getTwoFactor(id: string): any {
        return userStore.getTwoFactor(id);
    },

    consumeTwoFactorBackupCode(id: string, remainingHashes: string[]): boolean {
        return userStore.consumeTwoFactorBackupCode(id, remainingHashes);
    },

    recordTwoFactorStep(id: string, step: number): boolean {
        return userStore.recordTwoFactorStep(id, step);
    },

    listExtraClients(userId: string) {
        return userStore.listExtraClients(userId);
    },

    addExtraClient(userId: string, binding: any) {
        return userStore.addExtraClient(userId, binding);
    },

    updateExtraClient(userId: string, bindingId: string, patch: any) {
        return userStore.updateExtraClient(userId, bindingId, patch);
    },

    removeExtraClient(userId: string, bindingId: string) {
        return userStore.removeExtraClient(userId, bindingId);
    },

    removeExtraClientsByServerId(serverId: string) {
        return userStore.removeExtraClientsByServerId(serverId);
    },

    findByExtraClientEmail(serverId: string, clientEmail: string) {
        return userStore.findByExtraClientEmail(serverId, clientEmail);
    },
};

export default userRepository;
