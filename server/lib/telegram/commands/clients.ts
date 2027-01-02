import { findUserByIdOrEmail, paginate, missingArgs, notFound, compactDate, inlineCode } from '../commandHelpers.js';
import { buildPaginationKeyboard } from '../inlineKeyboards.js';
import { resolveEffectivePolicy } from '../../userPolicyResolver.js';
import type { CommandRegistry } from '../commandRegistry.js';

const PAGE_SIZE = 8;

async function loadOptionalService(services: any, key: string, loader: () => Promise<any>): Promise<any> {
    try {
        if (typeof services?.[key] === 'function') {
            return await services[key]();
        }
        return await loader();
    } catch {
        return null;
    }
}

async function hydrateClientUser(services: any, user: any, deps?: { policyStore?: any; groupStore?: any; tokenStore?: any; includeTokens?: boolean }): Promise<any> {
    if (!user) return user;
    const policyStore = deps?.policyStore !== undefined
        ? deps.policyStore
        : await loadOptionalService(services, 'userPolicy', async () => (await import('../../../store/userPolicyStore.js')).default);
    const groupStore = deps?.groupStore !== undefined
        ? deps.groupStore
        : await loadOptionalService(services, 'userGroup', async () => (await import('../../../store/userGroupStore.js')).default);
    const tokenStore = deps?.includeTokens
        ? (deps.tokenStore !== undefined
            ? deps.tokenStore
            : await loadOptionalService(services, 'subscriptionTokens', async () => (await import('../../../store/subscriptionTokenStore.js')).default))
        : null;

    const subEmail = String(user.subscriptionEmail || user.email || '').trim().toLowerCase();
    const rawPolicy = subEmail && typeof policyStore?.get === 'function' ? policyStore.get(subEmail) : {};
    const groupId = String(user.groupId || '').trim();
    const group = groupId && typeof groupStore?.getById === 'function' ? groupStore.getById(groupId) : null;
    const effective = resolveEffectivePolicy(user, rawPolicy, group);

    const expiryTime = effective.expiryTime > 0 ? effective.expiryTime : (user.expiryTime || 0);
    const trafficLimitBytes = effective.trafficLimitBytes > 0
        ? effective.trafficLimitBytes
        : (user.trafficLimitBytes ?? user.totalBytes ?? 0);
    const limitIp = effective.limitIp > 0 ? effective.limitIp : (user.limitIp ?? 0);

    let subscriptionTokens = Array.isArray(user.subscriptionTokens) ? user.subscriptionTokens : [];
    if (deps?.includeTokens && subEmail && typeof tokenStore?.listByEmail === 'function') {
        const listed = tokenStore.listByEmail(subEmail, { includeRevoked: false, includeExpired: false });
        if (Array.isArray(listed) && listed.length > 0) {
            subscriptionTokens = listed;
        }
    }

    return {
        ...user,
        expiryTime,
        trafficLimitBytes,
        limitIp,
        subscriptionTokens,
        effectivePolicy: effective,
    };
}

function formatTrafficUsage(helpers: any, user: any): string {
    const used = Number(user.trafficUsedBytes || user.usedBytes || 0);
    const limit = Number(user.trafficLimitBytes || user.totalBytes || 0);
    if (limit > 0) {
        const percent = Math.min(100, Math.round((used / limit) * 100));
        return `${helpers.formatBytesHuman(used)} / ${helpers.formatBytesHuman(limit)} (${percent}%)`;
    }
    return `${helpers.formatBytesHuman(used)} / 不限`;
}

function summarizeUserLine(helpers: any, user: any): string {
    const ident = user.email || user.username || user.id;
    const status = user.enabled === false ? '🚫 停用' : '✅ 启用';
    const expiry = user.expiryTime ? compactDate(user.expiryTime) : '永久';
    return `• <b>${helpers.escapeTelegramHtml(ident)}</b> · ${status} · 到期 ${helpers.escapeTelegramHtml(expiry)}`;
}

export function registerClientCommands(registry: CommandRegistry, ctx: any): void {
    const { helpers, services, listSessions } = ctx;

    registry.register({
        name: '/clients',
        level: 'query',
        summary: '列出客户（可加搜索关键词）',
        handler: async ({ args }: { args: any }) => {
            const keyword = String(args?.positional?.[0] || '').trim().toLowerCase();
            const userAdmin = await services.userAdmin();
            const users = userAdmin.listUsers().filter((u: any) =>
                u.role !== 'admin'
                && (!keyword
                    || String(u.email || '').toLowerCase().includes(keyword)
                    || String(u.username || '').toLowerCase().includes(keyword)
                    || String(u.id || '').toLowerCase().includes(keyword))
            );
            if (users.length === 0) {
                return {
                    text: notFound(helpers, '客户'),
                    kind: 'clients_empty',
                };
            }
            const { items, page, totalPages, total } = paginate({
                items: users,
                page: Number(args?.page || 1),
                pageSize: PAGE_SIZE,
            });
            const [policyStore, groupStore] = await Promise.all([
                loadOptionalService(services, 'userPolicy', async () => (await import('../../../store/userPolicyStore.js')).default),
                loadOptionalService(services, 'userGroup', async () => (await import('../../../store/userGroupStore.js')).default),
            ]);
            const hydratedItems = await Promise.all(
                items.map((u: any) => hydrateClientUser(services, u, { policyStore, groupStore }))
            );
            const lines = hydratedItems.map((u: any) => summarizeUserLine(helpers, u));
            const text = helpers.joinHtmlMessage('NMS 客户列表', [
                `${helpers.sectionHeader('结果')}\n${lines.join('\n')}`,
                `${helpers.sectionHeader('提示')}\n• 共 <b>${total}</b> 位\n• 使用 <code>/client &lt;email&gt;</code> 查看详情`,
            ], { subtitle: keyword ? `关键词: ${keyword}` : '全部客户' });

            let replyMarkup: any;
            if (totalPages > 1) {
                const session = listSessions.create({
                    command: '/clients',
                    positional: keyword ? [keyword] : [],
                });
                replyMarkup = buildPaginationKeyboard({
                    listKey: session.id,
                    page,
                    totalPages,
                });
            }
            return {
                text,
                kind: 'clients_list',
                extras: replyMarkup ? { replyMarkup } : undefined,
            };
        },
    });

    registry.register({
        name: '/client',
        level: 'query',
        summary: '查看客户详情',
        handler: async ({ args }: { args: any }) => {
            const target = args?.positional?.[0];
            if (!target) {
                return { text: missingArgs(helpers, '/client <id 或 email>'), kind: 'client_missing_args' };
            }
            const userAdmin = await services.userAdmin();
            const users = userAdmin.listUsers();
            const rawUser = findUserByIdOrEmail(users, target);
            if (!rawUser) {
                return { text: notFound(helpers, '客户'), kind: 'client_not_found' };
            }
            const user = await hydrateClientUser(services, rawUser);

            const rows = [
                helpers.formatHtmlKeyValueRow('ID', user.id),
                helpers.formatHtmlKeyValueRow('用户名', user.username || '-'),
                helpers.formatHtmlKeyValueRow('邮箱', user.email || '-'),
                helpers.formatHtmlKeyValueRow('订阅邮箱', user.subscriptionEmail || '-'),
                helpers.formatHtmlKeyValueRow('状态', user.enabled === false ? '🚫 停用' : '✅ 启用'),
                helpers.formatHtmlKeyValueRow('到期', user.expiryTime ? compactDate(user.expiryTime) : '永久'),
                helpers.formatHtmlKeyValueRow('流量', formatTrafficUsage(helpers, user)),
                helpers.formatHtmlKeyValueRow('IP 限', user.limitIp ?? '-'),
            ];

            return {
                text: helpers.joinHtmlMessage('NMS 客户详情', [
                    `${helpers.sectionHeader('关键信息')}\n${helpers.trimLines(rows)}`,
                    `${helpers.sectionHeader('快捷操作')}\n• ${inlineCode(helpers, `/sub ${user.email || user.id}`)} 取订阅 URL`,
                ], { subtitle: user.email || user.id }),
                kind: 'client_detail',
            };
        },
    });

    registry.register({
        name: '/bind',
        level: 'query',
        summary: '使用一次性绑定码绑定个人账号',
        handler: async ({ args, ctx: invokeCtx }: { args: any; ctx: any }) => {
            const isEn = invokeCtx?.locale === 'en-US';
            const fromId = String(invokeCtx?.from?.id ?? '').trim();
            const chatType = String(invokeCtx?.chatType || '').trim().toLowerCase();
            if (invokeCtx?.isAdminChat === false && chatType && chatType !== 'private') {
                return {
                    text: helpers.joinHtmlMessage(isEn ? 'Private Chat Required' : '请私聊绑定', [
                        `${helpers.sectionHeader(isEn ? 'Notice' : '提示')}\n• ${isEn ? 'For security, /bind can only be used in a private DM with this bot.' : '出于安全考虑，请私聊机器人发送 /bind 绑定码。'}`,
                    ]),
                    kind: 'bind_private_required',
                };
            }
            const code = String(args?.positional?.[0] || '').trim();
            if (!code) {
                return {
                    text: missingArgs(helpers, isEn ? '/bind <8-char code from Account page>' : '/bind <账户页生成的 8 位绑定码>'),
                    kind: 'bind_missing_args',
                };
            }
            if (!fromId) {
                return {
                    text: helpers.joinHtmlMessage(isEn ? 'Bind Failed' : '绑定失败', [
                        `${helpers.sectionHeader(isEn ? 'Error' : '原因')}\n• ${isEn ? 'Unable to read your Telegram user ID.' : '无法获取当前 Telegram 用户 ID。'}`,
                    ]),
                    kind: 'bind_no_from_id',
                };
            }
            const userStoreSvc = await loadOptionalService(services, 'userStore', async () => (await import('../../../store/userStore.js')).default);
            const consumed = typeof userStoreSvc?.consumeTelegramBindCode === 'function'
                ? userStoreSvc.consumeTelegramBindCode(code)
                : null;
            if (!consumed?.userId) {
                return {
                    text: helpers.joinHtmlMessage(isEn ? 'Invalid or Expired Code' : '绑定码无效或已过期', [
                        `${helpers.sectionHeader(isEn ? 'Tip' : '提示')}\n• ${isEn ? 'Generate a fresh one-time bind code on the NMS Account page and try again.' : '请前往 NMS「账户」页面重新生成一次性绑定码后再试。'}`,
                    ]),
                    kind: 'bind_invalid_code',
                };
            }
            try {
                const updated = userStoreSvc.setTelegramBinding(consumed.userId, fromId);
                return {
                    text: helpers.joinHtmlMessage(isEn ? 'Telegram Linked' : 'Telegram 绑定成功', [
                        `${helpers.sectionHeader(isEn ? 'Account' : '已绑定账号')}\n${helpers.trimLines([
                            helpers.formatHtmlKeyValueRow(isEn ? 'Username' : '用户名', updated?.username || consumed.userId),
                            helpers.formatHtmlKeyValueRow('Telegram ID', fromId),
                        ])}`,
                        `${helpers.sectionHeader(isEn ? 'Next Steps' : '常用命令')}\n• <code>/myinfo</code> ${isEn ? 'View quota & expiry' : '查询流量与到期'}\n• <code>/sub</code> ${isEn ? 'Get subscription URL' : '提取个人订阅链接'}`,
                    ], { subtitle: isEn ? 'User Self-Service' : '用户自助服务' }),
                    kind: 'bind_success',
                };
            } catch (err: any) {
                return {
                    text: helpers.joinHtmlMessage(isEn ? 'Bind Failed' : '绑定失败', [
                        `${helpers.sectionHeader(isEn ? 'Reason' : '原因')}\n• ${helpers.escapeTelegramHtml(err?.message || (isEn ? 'Binding conflict' : '绑定冲突'))}`,
                    ]),
                    kind: 'bind_failed',
                };
            }
        },
    });

    registry.register({
        name: '/myinfo',
        level: 'query',
        summary: '查询个人账户与订阅信息',
        handler: async ({ args, ctx: invokeCtx }: { args: any; ctx: any }) => {
            const isEn = invokeCtx?.locale === 'en-US';
            const isAdminChat = invokeCtx?.isAdminChat !== false;
            const fromId = invokeCtx?.from?.id;
            const target = args?.positional?.[0];
            if (!isAdminChat && target) {
                return {
                    text: helpers.joinHtmlMessage(isEn ? 'Access Denied' : '权限限制', [
                        `${helpers.sectionHeader(isEn ? 'Notice' : '说明')}\n• ${isEn ? 'In self-service mode, /myinfo only queries your own bound account and cannot accept another email/username.' : '自助查询模式下仅允许查询本人绑定账号，禁止指定其他邮箱或用户名参数。'}`,
                    ], { subtitle: isEn ? 'User Self-Service' : '用户自助服务' }),
                    kind: 'myinfo_forbidden_arg',
                };
            }
            const userAdmin = await services.userAdmin();
            const users = userAdmin.listUsers();

            const rawUser = isAdminChat && target
                ? findUserByIdOrEmail(users, target)
                : (fromId ? users.find((u: any) => String(u.tgId || u.telegramId || '').trim() === String(fromId)) : null);

            if (!rawUser) {
                if (isAdminChat && !target && !fromId) {
                    return { text: missingArgs(helpers, '/myinfo <邮箱或用户名>'), kind: 'myinfo_missing_args' };
                }
                return {
                    text: helpers.joinHtmlMessage(isEn ? 'Account Not Linked' : '账户未绑定', [
                        `${helpers.sectionHeader(isEn ? 'How to Link' : '绑定引导')}\n• ${isEn ? 'No NMS account is linked to this Telegram ID yet.' : '未找到绑定到此 Telegram 账号的用户记录。'}\n• ${isEn ? 'Open NMS → Account → Link Telegram to generate a one-time code, then DM <code>/bind &lt;code&gt;</code>.' : '请登录 NMS「账户」页生成一次性绑定码，然后私聊发送 <code>/bind &lt;绑定码&gt;</code>。'}`,
                    ], { subtitle: isEn ? 'User Self-Service' : '用户自助服务' }),
                    kind: 'myinfo_not_found',
                };
            }
            const user = await hydrateClientUser(services, rawUser);

            const rows = [
                helpers.formatHtmlKeyValueRow(isEn ? 'Username' : '用户名', user.username || '-'),
                helpers.formatHtmlKeyValueRow(isEn ? 'Email' : '邮箱', user.email || user.subscriptionEmail || '-'),
                helpers.formatHtmlKeyValueRow(isEn ? 'Status' : '状态', user.enabled === false ? (isEn ? '🚫 Disabled' : '🚫 停用') : (isEn ? '✅ Active' : '✅ 正常')),
                helpers.formatHtmlKeyValueRow(isEn ? 'Expiry' : '套餐到期', user.expiryTime ? compactDate(user.expiryTime) : (isEn ? 'Permanent' : '永久有效')),
                helpers.formatHtmlKeyValueRow(isEn ? 'Traffic' : '流量用量', formatTrafficUsage(helpers, user)),
                helpers.formatHtmlKeyValueRow(isEn ? 'IP Limit' : 'IP 限制', user.limitIp ? (isEn ? `${user.limitIp} devices` : `${user.limitIp} 台设备`) : (isEn ? 'Unlimited' : '不限并发')),
            ];

            return {
                text: helpers.joinHtmlMessage(isEn ? 'My Account Info' : '个人账户信息', [
                    `${helpers.sectionHeader(isEn ? 'Subscription Status' : '订阅状态')}\n${helpers.trimLines(rows)}`,
                    `${helpers.sectionHeader(isEn ? 'Quick Action' : '快捷操作')}\n• ${isEn ? 'Send <code>/sub</code> to fetch your latest subscription link' : '发送 <code>/sub</code> 提取最新订阅配置'}`,
                ], { subtitle: user.email || user.username }),
                kind: 'myinfo_detail',
            };
        },
    });

    registry.register({
        name: '/sub',
        level: 'query',
        summary: '取订阅链接',
        handler: async ({ args, ctx: invokeCtx }: { args: any; ctx: any }) => {
            const isEn = invokeCtx?.locale === 'en-US';
            const isAdminChat = invokeCtx?.isAdminChat !== false;
            const fromId = invokeCtx?.from?.id;
            const target = args?.positional?.[0];
            if (!isAdminChat && target) {
                return {
                    text: helpers.joinHtmlMessage(isEn ? 'Access Denied' : '权限限制', [
                        `${helpers.sectionHeader(isEn ? 'Notice' : '说明')}\n• ${isEn ? 'In self-service mode, /sub only returns your own subscription link and cannot accept another email/username.' : '自助查询模式下仅允许提取本人订阅链接，禁止传入其他邮箱或用户名参数。'}`,
                    ], { subtitle: isEn ? 'User Self-Service' : '用户自助服务' }),
                    kind: 'sub_forbidden_arg',
                };
            }
            const userAdmin = await services.userAdmin();
            const users = userAdmin.listUsers();
            const rawUser = isAdminChat && target
                ? findUserByIdOrEmail(users, target)
                : (fromId ? users.find((u: any) => String(u.tgId || u.telegramId || '').trim() === String(fromId)) : null);

            if (!rawUser) {
                return {
                    text: isAdminChat && target
                        ? notFound(helpers, isEn ? 'User' : '客户')
                        : helpers.joinHtmlMessage(isEn ? 'Account Not Linked' : '账户未绑定', [
                            `${helpers.sectionHeader(isEn ? 'How to Link' : '绑定引导')}\n• ${isEn ? 'Link your account via <code>/bind &lt;code&gt;</code> in private chat first.' : '请先在账户页生成绑定码并私聊发送 <code>/bind &lt;绑定码&gt;</code>。'}`,
                        ]),
                    kind: 'sub_not_found',
                };
            }
            const user = await hydrateClientUser(services, rawUser, { includeTokens: true });
            const subEmail = String(user.subscriptionEmail || user.email || '').trim().toLowerCase();
            const tokenStore = await loadOptionalService(services, 'subscriptionTokens', async () => (await import('../../../store/subscriptionTokenStore.js')).default);
            const settingsSvc = await loadOptionalService(services, 'systemSettings', async () => (await import('../../../store/systemSettingsStore.js')).default);
            const auditSvc = await loadOptionalService(services, 'auditRepository', async () => (await import('../../../store/auditStore.js')).default);

            let tokens = Array.isArray(user.subscriptionTokens) ? user.subscriptionTokens : [];
            let activeToken = tokens.find((t: any) => t?.status === 'active' || (!t?.revokedAt && (!t?.expiresAt || Date.parse(t.expiresAt) > Date.now()))) || null;
            let rawTokenValue = '';
            let autoIssued = false;

            if (subEmail && tokenStore) {
                if (activeToken?.id && typeof tokenStore.getRawTokenById === 'function') {
                    const existingRaw = tokenStore.getRawTokenById(subEmail, activeToken.id);
                    if (existingRaw) rawTokenValue = existingRaw;
                }
                if (!rawTokenValue && typeof tokenStore.getFirstActiveToken === 'function') {
                    const firstActive = tokenStore.getFirstActiveToken(subEmail);
                    if (firstActive?.token) {
                        rawTokenValue = firstActive.token;
                        if (!activeToken && firstActive.metadata) {
                            activeToken = firstActive.metadata;
                        }
                    }
                }
            }

            // Auto-issue a default-TTL token ONLY when the user currently has NO active subscription token
            if (!activeToken && !rawTokenValue && subEmail && tokenStore && typeof tokenStore.issue === 'function') {
                try {
                    const issued = tokenStore.issue(subEmail, {
                        name: 'telegram-self-service',
                        createdBy: `telegram:${fromId || invokeCtx?.actor || 'user'}`,
                    });
                    if (issued?.token) {
                        rawTokenValue = issued.token;
                        autoIssued = true;
                        activeToken = issued.metadata || { id: issued.tokenId, name: 'telegram-self-service' };
                        tokens = [...tokens, activeToken];
                        if (typeof auditSvc?.appendEvent === 'function') {
                            auditSvc.appendEvent({
                                eventType: 'subscription_token_issued_via_telegram',
                                actor: String(invokeCtx?.actor || `tg:${fromId || 'unknown'}`),
                                actorRole: isAdminChat ? 'admin' : 'user',
                                outcome: 'success',
                                details: { email: subEmail, tokenId: issued.tokenId, autoIssued: true },
                            });
                        }
                    }
                } catch {
                    // Best-effort auto-issue
                }
            }

            const rawPublicBase = String(
                (typeof settingsSvc?.getSubscription === 'function' ? settingsSvc.getSubscription()?.publicBaseUrl : '')
                || process.env.SUB_PUBLIC_BASE_URL
                || ''
            ).trim().replace(/\/+$/, '');

            let baseSubUrl = '';
            if (rawTokenValue && rawPublicBase && typeof tokenStore?.parseToken === 'function') {
                const parsed = tokenStore.parseToken(rawTokenValue);
                if (parsed?.tokenId && parsed?.tokenSecret) {
                    baseSubUrl = `${rawPublicBase}/api/subscriptions/public/t/${encodeURIComponent(parsed.tokenId)}/${encodeURIComponent(parsed.tokenSecret)}`;
                }
            }

            const rows = [
                helpers.formatHtmlKeyValueRow(isEn ? 'User' : '客户', user.email || user.username || user.id),
                helpers.formatHtmlKeyValueRow(isEn ? 'Subscription Email' : '订阅邮箱', subEmail || '-'),
                helpers.formatHtmlKeyValueRow(isEn ? 'Active Tokens' : '有效 Token 数', tokens.length || 0),
            ];
            const blocks = [`${helpers.sectionHeader(isEn ? 'Account' : '关键信息')}\n${helpers.trimLines(rows)}`];

            if (baseSubUrl) {
                const urlLines = [
                    `• <b>Universal / Base64</b>:\n<code>${helpers.escapeTelegramHtml(baseSubUrl)}</code>`,
                    `• <b>Mihomo / Clash</b>:\n<code>${helpers.escapeTelegramHtml(`${baseSubUrl}?format=clash`)}</code>`,
                    `• <b>sing-box 1.12+</b>:\n<code>${helpers.escapeTelegramHtml(`${baseSubUrl}?format=singbox`)}</code>`,
                    `• <b>Surge</b>:\n<code>${helpers.escapeTelegramHtml(`${baseSubUrl}?format=surge`)}</code>`,
                ];
                if (autoIssued) {
                    urlLines.push(isEn ? '• <i>A new subscription token was automatically issued for your account.</i>' : '• <i>已自动为你签发新的订阅令牌。</i>');
                }
                blocks.push(`${helpers.sectionHeader(isEn ? 'Subscription Links' : '可用订阅链接')}\n${urlLines.join('\n')}`);
            } else if (tokens.length > 0) {
                const tokenLines = tokens.slice(0, 3).map((t: any) => {
                    const id = String(t.id || t.publicTokenId || '').slice(0, 8);
                    const profile = String(t.profile || t.name || 'default');
                    return `• ${inlineCode(helpers, profile)} · token ${inlineCode(helpers, id || '-')}`;
                });
                blocks.push(`${helpers.sectionHeader(isEn ? 'Active Tokens' : 'Token 列表')}\n${tokenLines.join('\n')}`);
                if (!rawPublicBase) {
                    blocks.push(`${helpers.sectionHeader(isEn ? 'Tip' : '提示')}\n• ${isEn ? 'Configure Subscription Public Base URL in Settings to output direct clickable URLs here.' : '请在系统设置中配置「公开订阅基础地址（publicBaseUrl）」以在此直接返回完整订阅链接。'}`);
                }
            } else {
                blocks.push(`${helpers.sectionHeader(isEn ? 'Tip' : '提示')}\n• ${isEn ? 'No active subscription token found. Visit the web portal to generate one.' : '暂无有效订阅 Token，请登录网页端订阅中心生成。'}`);
            }

            return {
                text: helpers.joinHtmlMessage(isEn ? 'NMS Subscription' : 'NMS 订阅信息', blocks, { subtitle: user.email || user.id }),
                kind: 'sub_detail',
            };
        },
    });
}
