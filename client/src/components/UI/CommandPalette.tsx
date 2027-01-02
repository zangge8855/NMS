import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { useServer } from '../../contexts/ServerContext';
import { useAuth } from '../../contexts/AuthContext';
import { useI18n } from '../../contexts/LanguageContext';
import { useTheme } from '../../contexts/ThemeContext';
import {
    HiOutlineMagnifyingGlass,
    HiOutlineArrowPath,
    HiOutlinePlusCircle,
    HiOutlineServerStack,
    HiOutlineUsers,
    HiOutlineXMark,
    HiOutlineSun,
    HiOutlineMoon,
    HiOutlineLanguage,
    HiOutlineArrowRightOnRectangle,
    HiOutlineCommandLine,
    HiOutlineLink,
} from 'react-icons/hi2';
import { getSearchableNavItems } from '../Layout/navConfig';
import { getManagedUsersSnapshotMeta } from '../../utils/managedUsersCache';
import { SESSION_SNAPSHOT_EVENT } from '../../utils/sessionSnapshot';
import useMediaQuery from '../../hooks/useMediaQuery';
import { acquireModalStackSlot, hasOpenModal, isolateAppRoot, lockBodyScroll } from './ModalShell';
import {
    canMutateOperations,
    isAdminRole,
    isStaffRole,
} from '../../utils/permissions';

const MANAGED_USERS_SNAPSHOT_KEY = 'managed_users_v1';
const BLOCKING_OVERLAY_SELECTOR = '.modal-overlay, .expandable-qr-overlay, .security-bootstrap-overlay';

function hasBlockingOverlayOpen(): boolean {
    if (hasOpenModal()) return true;
    if (typeof document === 'undefined') return false;
    return Boolean(document.querySelector(BLOCKING_OVERLAY_SELECTOR));
}

export interface CommandItem {
    id: string;
    kind: 'page' | 'command' | 'server' | 'user';
    label: string;
    section: string;
    description?: string;
    icon?: React.ComponentType<{ className?: string }>;
    path?: string;
    action?: () => void;
    keywords?: (string | undefined)[];
    badge?: string;
}

function normalizeKeyword(value: any): string {
    return String(value || '').trim().toLowerCase();
}

function getCommandCopy(locale = 'zh-CN') {
    if (locale === 'en-US') {
        return {
            quickLaunchBadge: 'NMS Quick Launch',
            paletteTitle: 'Command Palette',
            searchPlaceholder: 'Type a command, page, node, or user...',
            searchPlaceholderCompact: 'Search command, node, user...',
            clearSearch: 'Clear search',
            actions: 'Quick Actions',
            pages: 'Navigation',
            users: 'Users',
            servers: 'Nodes & Servers',
            refresh: 'Refresh Current Page',
            refreshMeta: 'Reload live telemetry and lists',
            createUser: 'Add User Account',
            createUserMeta: 'Create new proxy credentials and client profile',
            createServer: 'Add 3x-ui / s-ui Node',
            createServerMeta: 'Connect and manage a new node server',
            toggleTheme: 'Cycle Appearance Mode',
            toggleThemeMeta: 'Cycle between Auto, Light, and Dark themes',
            toggleLanguage: 'Switch Language',
            toggleLanguageMeta: 'Toggle between 中文 and English',
            copySubscription: 'My Subscriptions',
            copySubscriptionMeta: 'Open subscription profiles and import links',
            logout: 'Sign Out',
            logoutMeta: 'Safely end active session',
            noResults: 'No matching commands or resources found',
            navigationHint: 'Navigate with ↑ ↓, press Enter to select, Esc to close',
        };
    }
    return {
        quickLaunchBadge: 'NMS 快捷启动',
        paletteTitle: '全局命令面板',
        searchPlaceholder: '输入命令、页面、节点或用户进行搜索...',
        searchPlaceholderCompact: '搜索命令、页面或节点...',
        clearSearch: '清空搜索',
        actions: '快捷操作',
        pages: '系统页面',
        users: '用户管理',
        servers: '服务器节点',
        refresh: '刷新当前页面',
        refreshMeta: '重新同步页面数据与运行状态',
        createUser: '新建用户账号',
        createUserMeta: '分配新的订阅配置与协议凭据',
        createServer: '添加 3x-ui / s-ui 节点',
        createServerMeta: '接入并纳管新的节点服务器',
        toggleTheme: '切换界面外观模式',
        toggleThemeMeta: '在自动、浅色与深色外观间切换',
        toggleLanguage: '切换系统语言',
        toggleLanguageMeta: '在中英文之间快速切换',
        copySubscription: '我的订阅中心',
        copySubscriptionMeta: '打开订阅配置与快速导入链接',
        logout: '退出登录',
        logoutMeta: '安全退出当前管理会话',
        noResults: '未找到匹配的命令、页面或资源',
        navigationHint: '使用 ↑ ↓ 键选择，回车执行，Esc 关闭',
    };
}

export default function CommandPalette() {
    const [isOpen, setIsOpen] = useState(false);
    const [searchTerm, setSearchTerm] = useState('');
    const [highlightedIndex, setHighlightedIndex] = useState(0);
    const inputRef = useRef<HTMLInputElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const modalRef = useRef<HTMLDivElement | null>(null);
    const previousFocusRef = useRef<HTMLElement | null>(null);
    const shouldRestoreFocusRef = useRef(true);
    const shouldScrollActiveRef = useRef(false);
    const modalSlotRef = useRef<{ isTopmost: () => boolean; release: () => void } | null>(null);
    const isCompactViewport = useMediaQuery('(max-width: 480px)');

    const { servers = [], activeServerId } = useServer();
    const { user, logout } = useAuth();
    const { locale, toggleLocale } = useI18n();
    const { resolvedTheme, cycleTheme } = useTheme();
    const navigate = useNavigate();
    const location = useLocation();

    const role = user?.role || 'user';
    const isAdmin = isAdminRole(role);
    const isStaff = isStaffRole(role);
    const canMutate = canMutateOperations(role);
    const isGlobalView = activeServerId === 'global';
    const copy = useMemo(() => getCommandCopy(locale), [locale]);
    const [managedUsers, setManagedUsers] = useState<any[]>(() => getManagedUsersSnapshotMeta().users);

    useEffect(() => {
        const syncManagedUsers = () => {
            setManagedUsers(getManagedUsersSnapshotMeta().users);
        };
        const handleSnapshotUpdate = (event: any) => {
            if (event?.detail?.key === MANAGED_USERS_SNAPSHOT_KEY) {
                syncManagedUsers();
            }
        };
        window.addEventListener(SESSION_SNAPSHOT_EVENT, handleSnapshotUpdate);
        window.addEventListener('focus', syncManagedUsers);
        return () => {
            window.removeEventListener(SESSION_SNAPSHOT_EVENT, handleSnapshotUpdate);
            window.removeEventListener('focus', syncManagedUsers);
        };
    }, []);

    // Open/close listeners
    useEffect(() => {
        const isEditableTarget = (target: EventTarget | null) => {
            if (!target || !(target instanceof Element)) return false;
            if (target.closest('[contenteditable="true"]')) return true;
            const tagName = String(target.tagName || '').toLowerCase();
            return tagName === 'input' || tagName === 'textarea' || tagName === 'select' || (target as HTMLElement).isContentEditable === true;
        };

        const handleKeyDown = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'k' || e.key === 'K')) {
                if (!isOpen && hasBlockingOverlayOpen()) return;
                if (e.defaultPrevented && !e.shiftKey) return;
                if (isEditableTarget(e.target) && !isOpen) return;
                e.preventDefault();
                setIsOpen((prev) => !prev);
                return;
            }
            if (e.key === 'Escape' && isOpen) {
                if (modalSlotRef.current && !modalSlotRef.current.isTopmost()) return;
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation?.();
                setIsOpen(false);
            }
        };

        const handleCustomOpen = () => {
            if (hasBlockingOverlayOpen()) return;
            setIsOpen(true);
        };

        window.addEventListener('keydown', handleKeyDown);
        window.addEventListener('nms:open-command-palette', handleCustomOpen);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('nms:open-command-palette', handleCustomOpen);
        };
    }, [isOpen]);

    // Manage focus, focus trap, and modal stack slot when opened/closed
    useEffect(() => {
        if (!isOpen) return undefined;

        window.dispatchEvent(new CustomEvent('nms:close-popovers', {
            detail: { source: 'command-palette' },
        }));

        previousFocusRef.current = document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        shouldRestoreFocusRef.current = true;

        const slot = typeof acquireModalStackSlot === 'function'
            ? acquireModalStackSlot()
            : { isTopmost: () => true, release: () => {} };
        const unlockScroll = typeof lockBodyScroll === 'function' ? lockBodyScroll() : () => {};
        const restoreAppRootIsolation = typeof isolateAppRoot === 'function' ? isolateAppRoot() : () => {};
        modalSlotRef.current = slot;

        setSearchTerm('');
        setHighlightedIndex(0);
        const focusTimer = window.setTimeout(() => {
            inputRef.current?.focus();
        }, 50);

        const handleFocusIn = (event: FocusEvent) => {
            if (!slot.isTopmost()) return;
            const container = modalRef.current;
            if (!container || container.contains(event.target as Node)) return;
            inputRef.current?.focus();
        };
        document.addEventListener('focusin', handleFocusIn);

        return () => {
            window.clearTimeout(focusTimer);
            document.removeEventListener('focusin', handleFocusIn);
            unlockScroll();
            restoreAppRootIsolation();
            slot.release();
            if (modalSlotRef.current === slot) {
                modalSlotRef.current = null;
            }
            const restoreTarget = previousFocusRef.current;
            previousFocusRef.current = null;
            if (shouldRestoreFocusRef.current && restoreTarget && restoreTarget.isConnected) {
                restoreTarget.focus?.({ preventScroll: true });
            }
        };
    }, [isOpen]);

    // Build all available command items
    const allItems = useMemo<CommandItem[]>(() => {
        const items: CommandItem[] = [];

        // 1. Navigation Pages
        const navPages = getSearchableNavItems({ isAdmin, role, isGlobalView, locale }).map((nav) => ({
            id: `page-${nav.path}`,
            kind: 'page' as const,
            label: nav.label,
            section: copy.pages,
            description: nav.section || copy.pages,
            icon: nav.icon,
            path: nav.path,
            keywords: [
                nav.label,
                nav.path,
                nav.section,
                ...(Array.isArray(nav.keywords) ? nav.keywords : []),
            ].filter(Boolean),
        }));
        items.push(...navPages);

        // 2. Quick Actions
        const actions: CommandItem[] = [
            {
                id: 'action-refresh',
                kind: 'command',
                label: copy.refresh,
                section: copy.actions,
                description: copy.refreshMeta,
                icon: HiOutlineArrowPath,
                action: () => {
                    const event = new CustomEvent('nms:page-refresh', { cancelable: true, detail: { path: location.pathname } });
                    const shouldFallback = window.dispatchEvent(event);
                    if (shouldFallback) {
                        window.location.reload();
                    }
                },
                keywords: ['refresh', 'reload', 'sync', '刷新', '重载'],
            },
            {
                id: 'action-toggle-theme',
                kind: 'command',
                label: copy.toggleTheme,
                section: copy.actions,
                description: copy.toggleThemeMeta,
                icon: resolvedTheme === 'dark' ? HiOutlineSun : HiOutlineMoon,
                action: () => {
                    cycleTheme();
                },
                keywords: ['theme', 'dark', 'light', 'auto', 'mode', '主题', '外观', '自动', '深色', '浅色'],
            },
            {
                id: 'action-toggle-language',
                kind: 'command',
                label: copy.toggleLanguage,
                section: copy.actions,
                description: copy.toggleLanguageMeta,
                icon: HiOutlineLanguage,
                action: () => {
                    toggleLocale();
                },
                keywords: ['language', 'locale', 'chinese', 'english', '语言', '中英文'],
            },
        ];

        if (!navPages.some((item) => item.path === '/subscriptions')) {
            actions.push({
                id: 'action-my-subscription',
                kind: 'command',
                label: isStaff
                    ? (locale === 'en-US' ? 'Subscriptions Workspace' : '订阅管理中心')
                    : copy.copySubscription,
                section: copy.actions,
                description: copy.copySubscriptionMeta,
                icon: HiOutlineLink,
                path: '/subscriptions',
                keywords: ['subscription', 'clash', 'singbox', 'v2ray', 'failover', 'template', '订阅', '容灾', '模板', '复制'],
            });
        }

        if (canMutate) {
            actions.push(
                {
                    id: 'action-create-user',
                    kind: 'command',
                    label: copy.createUser,
                    section: copy.actions,
                    description: copy.createUserMeta,
                    icon: HiOutlinePlusCircle,
                    path: '/clients?action=create',
                    keywords: ['create', 'add', 'user', 'client', '新增', '添加', '用户', '账号'],
                },
                {
                    id: 'action-create-server',
                    kind: 'command',
                    label: copy.createServer,
                    section: copy.actions,
                    description: copy.createServerMeta,
                    icon: HiOutlinePlusCircle,
                    path: '/servers?action=create',
                    keywords: ['create', 'add', 'server', 'node', '新增', '添加', '服务器', '节点'],
                }
            );
        }

        actions.push({
            id: 'action-logout',
            kind: 'command',
            label: copy.logout,
            section: copy.actions,
            description: copy.logoutMeta,
            icon: HiOutlineArrowRightOnRectangle,
            action: () => {
                logout();
            },
            keywords: ['logout', 'signout', 'exit', '退出', '注销'],
        });

        items.push(...actions);

        // 3. Servers & Nodes
        if (isStaff && Array.isArray(servers)) {
            const serverItems: CommandItem[] = servers
                .map((srv: any) => {
                    const id = String(srv?.id || '').trim();
                    if (!id) return null;
                    const label = String(srv?.name || srv?.url || id).trim();
                    return {
                        id: `server-${id}`,
                        kind: 'server' as const,
                        label,
                        section: copy.servers,
                        description: String(srv?.url || srv?.group || '').trim(),
                        icon: HiOutlineServerStack,
                        path: `/servers/${encodeURIComponent(id)}`,
                        keywords: [id, srv?.name, srv?.url, srv?.group, 'node', 'server', '节点', '服务器'],
                    };
                })
                .filter(Boolean) as CommandItem[];
            items.push(...serverItems);
        }

        // 4. Managed Users
        if (isStaff) {
            const cachedUsers = managedUsers;
            if (Array.isArray(cachedUsers)) {
                const userItems: CommandItem[] = cachedUsers
                    .map((usr: any) => {
                        const id = String(usr?.id || '').trim();
                        if (!id) return null;
                        const label = String(usr?.username || usr?.email || usr?.subscriptionEmail || id).trim();
                        return {
                            id: `user-${id}`,
                            kind: 'user' as const,
                            label,
                            section: copy.users,
                            description: String(usr?.email || usr?.subscriptionEmail || usr?.username || '').trim(),
                            icon: HiOutlineUsers,
                            path: `/clients/${encodeURIComponent(id)}`,
                            keywords: [id, usr?.username, usr?.email, usr?.subscriptionEmail, 'user', 'client', '用户', '账号'],
                        };
                    })
                    .filter(Boolean) as CommandItem[];
                items.push(...userItems);
            }
        }

        return items;
    }, [canMutate, copy, cycleTheme, isAdmin, isStaff, isGlobalView, locale, location.pathname, logout, managedUsers, resolvedTheme, role, servers, toggleLocale]);

    // Filter items according to search input
    const filteredItems = useMemo(() => {
        const query = normalizeKeyword(searchTerm);
        if (!query) return allItems.slice(0, 24);

        return allItems
            .filter((item) => {
                if (normalizeKeyword(item.label).includes(query)) return true;
                if (item.description && normalizeKeyword(item.description).includes(query)) return true;
                if (Array.isArray(item.keywords)) {
                    return item.keywords.some((kw) => kw && normalizeKeyword(kw).includes(query));
                }
                return false;
            })
            .slice(0, 20);
    }, [allItems, searchTerm]);

    // Group filtered items by section
    const groupedItems = useMemo(() => {
        const groups: { section: string; items: CommandItem[] }[] = [];
        const seen = new Set<string>();

        for (const item of filteredItems) {
            if (!seen.has(item.section)) {
                seen.add(item.section);
                groups.push({
                    section: item.section,
                    items: filteredItems.filter((i) => i.section === item.section),
                });
            }
        }
        return groups;
    }, [filteredItems]);

    // Execute item
    const executeItem = useCallback((item: CommandItem) => {
        shouldRestoreFocusRef.current = false;
        setIsOpen(false);
        if (item.action) {
            try { item.action(); } catch { /* swallow action errors */ }
        } else if (item.path) {
            navigate(item.path);
        }
    }, [navigate]);

    useEffect(() => {
        if (!isOpen || !shouldScrollActiveRef.current) return;
        shouldScrollActiveRef.current = false;
        const activeOption = filteredItems[highlightedIndex]
            ? document.getElementById(`command-palette-option-${filteredItems[highlightedIndex].id}`)
            : null;
        const target = activeOption || listRef.current?.querySelector<HTMLElement>('.command-palette-item.is-highlighted');
        target?.scrollIntoView?.({ block: 'nearest' });
    }, [filteredItems, highlightedIndex, isOpen]);

    // Keyboard navigation
    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'ArrowDown') {
            if (filteredItems.length === 0) return;
            e.preventDefault();
            shouldScrollActiveRef.current = true;
            setHighlightedIndex((prev) => (prev + 1) % filteredItems.length);
        } else if (e.key === 'ArrowUp') {
            if (filteredItems.length === 0) return;
            e.preventDefault();
            shouldScrollActiveRef.current = true;
            setHighlightedIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length);
        } else if (e.key === 'Enter') {
            if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            const selected = filteredItems[highlightedIndex];
            if (selected) {
                executeItem(selected);
            }
        }
    };

    const handleModalKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key !== 'Tab' || !modalRef.current) return;
        const focusable = Array.from(
            modalRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
        }
    };

    if (!isOpen) return null;

    let globalItemIndex = 0;
    const activeOptionId = filteredItems[highlightedIndex]
        ? `command-palette-option-${filteredItems[highlightedIndex].id}`
        : undefined;

    return createPortal(
        <div
            className="command-palette-backdrop"
            onClick={(e) => {
                if (e.target === e.currentTarget) setIsOpen(false);
            }}
            onKeyDown={(e) => {
                if (e.key === 'Escape') setIsOpen(false);
            }}
            aria-modal="true"
            role="dialog"
            aria-label={copy.paletteTitle}
        >
            <div
                ref={modalRef}
                role="document"
                className="command-palette-modal"
                onKeyDown={handleModalKeyDown}
            >
                <div className="command-palette-search-box">
                    <HiOutlineMagnifyingGlass className="command-palette-search-icon" />
                    <input name="commandPaletteSearchPlaceholderCompact"
                        ref={inputRef}
                        type="text"
                        className="command-palette-input"
                        placeholder={isCompactViewport ? copy.searchPlaceholderCompact : copy.searchPlaceholder}
                        value={searchTerm}
                        onChange={(e) => {
                            setSearchTerm(e.target.value);
                            setHighlightedIndex(0);
                        }}
                        onKeyDown={handleKeyDown}
                        role="combobox"
                        aria-autocomplete="list"
                        aria-expanded={filteredItems.length > 0}
                        aria-controls={filteredItems.length > 0 ? 'command-palette-listbox' : undefined}
                        aria-activedescendant={activeOptionId}
                        aria-label={copy.paletteTitle}
                        autoComplete="off"
                        spellCheck={false}
                    />
                    {searchTerm && (
                        <button
                            type="button"
                            aria-label={copy.clearSearch}
                            className="command-palette-clear-btn"
                            onClick={() => {
                                setSearchTerm('');
                                inputRef.current?.focus();
                            }}
                        >
                            <HiOutlineXMark />
                        </button>
                    )}
                    <kbd className="command-palette-kbd">ESC</kbd>
                </div>

                <div
                    className="command-palette-results"
                    ref={listRef}
                    id={filteredItems.length > 0 ? 'command-palette-listbox' : undefined}
                    role={filteredItems.length > 0 ? 'listbox' : undefined}
                    aria-label={filteredItems.length > 0 ? copy.paletteTitle : undefined}
                >
                    {filteredItems.length === 0 ? (
                        <div className="command-palette-empty">
                            <HiOutlineCommandLine className="command-palette-empty-icon" />
                            <p>{copy.noResults}</p>
                        </div>
                    ) : (
                        groupedItems.map((group, groupIndex) => {
                            const groupLabelId = `command-palette-group-${groupIndex}`;
                            return (
                                <div key={group.section} className="command-palette-group" role="group" aria-labelledby={groupLabelId}>
                                    <div id={groupLabelId} className="command-palette-group-title">{group.section}</div>
                                    <div className="command-palette-group-items" role="none">
                                        {group.items.map((item) => {
                                            const currentIndex = globalItemIndex++;
                                            const isHighlighted = currentIndex === highlightedIndex;
                                            const IconComponent = item.icon || HiOutlineCommandLine;

                                            return (
                                                <div
                                                    key={item.id}
                                                    id={`command-palette-option-${item.id}`}
                                                    className={`command-palette-item ${isHighlighted ? 'is-highlighted' : ''}`}
                                                    onClick={() => executeItem(item)}
                                                    onKeyDown={(e) => {
                                                        if (e.key === 'Enter' || e.key === ' ') {
                                                            e.preventDefault();
                                                            executeItem(item);
                                                        }
                                                    }}
                                                    onMouseEnter={() => setHighlightedIndex(currentIndex)}
                                                    role="option"
                                                    tabIndex={-1}
                                                    aria-selected={isHighlighted}
                                                >
                                                    <div className="command-palette-item-icon">
                                                        <IconComponent />
                                                    </div>
                                                    <div className="command-palette-item-content">
                                                        <div className="command-palette-item-label">{item.label}</div>
                                                        {item.description && (
                                                            <div className="command-palette-item-desc">{item.description}</div>
                                                        )}
                                                    </div>
                                                    {isHighlighted && (
                                                        <div className="command-palette-item-enter">
                                                            <span>↵</span>
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            );
                        })
                    )}
                </div>

                <div className="command-palette-footer">
                    <span className="command-palette-hint">{copy.navigationHint}</span>
                    <span className="command-palette-badge">{copy.quickLaunchBadge}</span>
                </div>
            </div>
        </div>,
        document.body
    );
}
