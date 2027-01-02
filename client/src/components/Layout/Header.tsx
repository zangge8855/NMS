import React, { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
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
    HiOutlineSun,
    HiOutlineMoon,
    HiOutlineComputerDesktop,
    HiOutlineCommandLine,
} from 'react-icons/hi2';
import NotificationBell from './NotificationBell';
import { getNavItemForPath, getSearchableNavItems } from './navConfig';
import useFloatingPanel, { type ComputePositionParams } from '../../hooks/useFloatingPanel';
import { getManagedUsersSnapshotMeta } from '../../utils/managedUsersCache';
import { SESSION_SNAPSHOT_EVENT } from '../../utils/sessionSnapshot';
import { canMutateOperations, isAdminRole, isStaffRole } from '../../utils/permissions';
import { resolveServerFlag } from '../../utils/accessGeo';
import CountryFlag from '../UI/CountryFlag';
import { hasOpenModal } from '../UI/ModalShell';

const MAX_SEARCH_RESULTS = 10;
const MANAGED_USERS_SNAPSHOT_KEY = 'managed_users_v1';

function normalizeKeyword(value: any): string {
    return String(value || '').trim().toLowerCase();
}

function getShortcutLabel(): string {
    return '/';
}

function clamp(value: number, min: number, max: number): number {
    if (max <= min) return min;
    return Math.min(Math.max(value, min), max);
}

function isEditableShortcutTarget(target: any): boolean {
    if (!target || !(target instanceof Element)) return false;
    if (target.closest('[contenteditable="true"]')) return true;
    const tagName = String(target.tagName || '').toLowerCase();
    return tagName === 'input' || tagName === 'textarea' || tagName === 'select' || (target as any).isContentEditable === true;
}

function buildCommandCopy(locale = 'zh-CN') {
    if (locale === 'en-US') {
        return {
            actions: 'Actions',
            pages: 'Pages',
            users: 'Users',
            servers: 'Servers',
            refresh: 'Refresh current view',
            refreshMeta: 'Reload live data for this page',
            createUser: 'Create user',
            createUserMeta: 'Open the user creation form',
            createServer: 'Add server',
            createServerMeta: 'Register a new node',
            serverMeta: 'Node detail',
            userMeta: 'User detail',
        };
    }
    return {
        actions: '快捷操作',
        pages: '页面',
        users: '用户',
        servers: '服务器',
        refresh: '刷新当前页',
        refreshMeta: '重新拉取当前页面数据',
        createUser: '添加账号',
        createUserMeta: '打开用户创建表单',
        createServer: '添加服务器',
        createServerMeta: '接入新的 3x-ui / s-ui 节点',
        serverMeta: '节点详情',
        userMeta: '用户详情',
    };
}

function createRefreshCommand(copy: ReturnType<typeof buildCommandCopy>, pathname: string) {
    return {
        kind: 'command',
        id: 'refresh-current-view',
        label: copy.refresh,
        section: copy.actions,
        description: copy.refreshMeta,
        icon: HiOutlineArrowPath,
        keywords: ['refresh', 'reload', 'sync', '刷新', '重载', '同步'],
        action: () => {
            const event = new CustomEvent('nms:page-refresh', {
                cancelable: true,
                detail: { path: pathname },
            });
            const shouldFallback = window.dispatchEvent(event);
            if (shouldFallback) {
                window.location.reload();
            }
        },
    };
}

export interface HeaderProps {
    title: ReactNode;
    subtitle?: string;
    icon?: ReactNode;
    children?: ReactNode;
    showSubtitle?: boolean;
    allowTitleWrap?: boolean;
    eyebrow?: string;
}

export default function Header({
    title,
    subtitle = '',
    icon,
    children,
    showSubtitle = false,
    allowTitleWrap = false,
}: HeaderProps) {
    const { activeServerId, servers = [] } = useServer();
    const { user } = useAuth();
    const { locale, toggleLocale, t } = useI18n();
    const { mode, resolvedTheme, cycleTheme } = useTheme();
    const navigate = useNavigate();
    const location = useLocation();
    const [searchTerm, setSearchTerm] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);
    const [highlightedIndex, setHighlightedIndex] = useState(0);
    const searchRef = useRef<HTMLDivElement | null>(null);
    const inputRef = useRef<HTMLInputElement | null>(null);
    const searchResultsRef = useRef<HTMLDivElement | null>(null);
    const shouldScrollActiveRef = useRef(false);
    const searchResultsId = useId();
    const [managedUsers, setManagedUsers] = useState<any[]>(() => getManagedUsersSnapshotMeta().users);

    const role = user?.role || 'user';
    const isAdmin = isAdminRole(role);
    const isStaff = isStaffRole(role);
    const canMutate = canMutateOperations(role);
    const isGlobalView = activeServerId === 'global';
    const shortcutLabel = useMemo(() => getShortcutLabel(), []);
    const matchedNavItem = useMemo(() => getNavItemForPath(location.pathname), [location.pathname]);
    const MatchedNavIcon = matchedNavItem?.icon || null;
    const resolvedHeaderIcon = MatchedNavIcon ? <MatchedNavIcon /> : icon;
    const searchableItems = useMemo(
        () => {
            const copy = buildCommandCopy(locale);
            const navItems = getSearchableNavItems({ isAdmin, role, isGlobalView, locale }).map((item) => ({
                ...item,
                kind: 'page',
                id: item.path,
                section: item.section || copy.pages,
                description: item.section || copy.pages,
            }));

            if (!isStaff) {
                return navItems;
            }

            const commandItems = [
                createRefreshCommand(copy, location.pathname),
                ...(canMutate ? [
                    {
                        kind: 'command',
                        id: 'create-user',
                        label: copy.createUser,
                        section: copy.actions,
                        description: copy.createUserMeta,
                        icon: HiOutlinePlusCircle,
                        path: '/clients?action=create',
                        keywords: ['create', 'add', 'user', 'client', '新增', '添加', '账号', '用户'],
                    },
                    {
                        kind: 'command',
                        id: 'create-server',
                        label: copy.createServer,
                        section: copy.actions,
                        description: copy.createServerMeta,
                        icon: HiOutlinePlusCircle,
                        path: '/servers?action=create',
                        keywords: ['create', 'add', 'server', 'node', '新增', '添加', '服务器', '节点'],
                    },
                ] : []),
            ];

            const serverItems = (Array.isArray(servers) ? servers : [])
                .map((server: any) => {
                    const serverId = String(server?.id || '').trim();
                    if (!serverId) return null;
                    const label = String(server?.name || server?.url || serverId).trim();
                    return {
                        kind: 'server',
                        id: serverId,
                        label,
                        flag: resolveServerFlag(server),
                        section: copy.servers,
                        description: String(server?.url || server?.group || copy.serverMeta).trim(),
                        icon: HiOutlineServerStack,
                        path: `/servers/${encodeURIComponent(serverId)}`,
                        keywords: [
                            serverId,
                            server?.name,
                            server?.url,
                            server?.group,
                            server?.countryCode,
                            ...(Array.isArray(server?.tags) ? server.tags : []),
                            'server',
                            'node',
                            '服务器',
                            '节点',
                        ],
                    };
                })
                .filter(Boolean);

            const userItems = (Array.isArray(managedUsers) ? managedUsers : [])
                .map((managedUser) => {
                    const userId = String(managedUser?.id || '').trim();
                    if (!userId) return null;
                    const label = String(managedUser?.username || managedUser?.email || managedUser?.subscriptionEmail || userId).trim();
                    return {
                        kind: 'user',
                        id: userId,
                        label,
                        section: copy.users,
                        description: String(managedUser?.email || managedUser?.subscriptionEmail || copy.userMeta).trim(),
                        icon: HiOutlineUsers,
                        path: `/clients/${encodeURIComponent(userId)}`,
                        keywords: [
                            userId,
                            managedUser?.username,
                            managedUser?.email,
                            managedUser?.subscriptionEmail,
                            managedUser?.enabled === false ? 'disabled 停用' : 'enabled 启用',
                            'user',
                            'client',
                            'account',
                            '用户',
                            '账号',
                            '客户端',
                        ],
                    };
                })
                .filter(Boolean);

            return [...commandItems, ...navItems, ...serverItems, ...userItems];
        },
        [canMutate, isAdmin, isStaff, role, isGlobalView, locale, location.pathname, managedUsers, servers]
    );

    const filteredItems = useMemo(() => {
        const query = normalizeKeyword(searchTerm);
        if (!query) return searchableItems.slice(0, MAX_SEARCH_RESULTS);

        return searchableItems
            .map((item: any) => {
                const label = normalizeKeyword(item.label);
                const section = normalizeKeyword(item.section);
                const description = normalizeKeyword(item.description);
                const keywords = Array.isArray(item.keywords) ? item.keywords.map(normalizeKeyword) : [];
                const haystack = [label, section, description, item.path, ...keywords].join(' ');
                if (!haystack.includes(query)) return null;

                let score = 0;
                if (label.startsWith(query)) score += 5;
                if (keywords.some((keyword: string) => keyword.startsWith(query))) score += 3;
                if (description.includes(query)) score += 2;
                if (section.includes(query)) score += 1;
                return { ...item, score };
            })
            .filter(Boolean)
            .sort((a: any, b: any) => (b.score - a.score) || a.label.localeCompare(b.label, locale))
            .slice(0, MAX_SEARCH_RESULTS);
    }, [searchTerm, searchableItems, locale]);

    useEffect(() => {
        setSearchOpen(false);
        setSearchTerm('');
        setHighlightedIndex(0);
    }, [location.pathname]);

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

    useEffect(() => {
        const closePopoverHandler = (event: Event) => {
            const source = (event as CustomEvent<{ source?: string }>).detail?.source;
            if (source === 'header-search') return;
            setSearchOpen(false);
        };
        window.addEventListener('nms:close-popovers', closePopoverHandler);
        return () => window.removeEventListener('nms:close-popovers', closePopoverHandler);
    }, []);

    useEffect(() => {
        if (!searchOpen) return;
        window.dispatchEvent(new CustomEvent('nms:close-popovers', {
            detail: { source: 'header-search' },
        }));
    }, [searchOpen]);

    useEffect(() => {
        if (!searchOpen) return undefined;
        const handleClickOutside = (event: Event) => {
            const clickedInsideSearch = searchRef.current?.contains(event.target as Node);
            const clickedInsideResults = searchResultsRef.current?.contains(event.target as Node);
            if (!clickedInsideSearch && !clickedInsideResults) {
                setSearchOpen(false);
            }
        };
        document.addEventListener('pointerdown', handleClickOutside);
        document.addEventListener('mousedown', handleClickOutside);
        return () => {
            document.removeEventListener('pointerdown', handleClickOutside);
            document.removeEventListener('mousedown', handleClickOutside);
        };
    }, [searchOpen]);

    useEffect(() => {
        const handleGlobalShortcut = (event: KeyboardEvent) => {
            const isShortcut = event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey;
            if (!isShortcut) return;
            if (isEditableShortcutTarget(event.target)) return;
            if (
                (typeof hasOpenModal === 'function' && hasOpenModal())
                || document.querySelector('.modal-overlay, .expandable-qr-overlay, .security-bootstrap-overlay, .command-palette-backdrop')
            ) {
                return;
            }
            event.preventDefault();
            setSearchOpen(true);
            requestAnimationFrame(() => inputRef.current?.focus());
        };
        document.addEventListener('keydown', handleGlobalShortcut);
        return () => document.removeEventListener('keydown', handleGlobalShortcut);
    }, []);

    useEffect(() => {
        setHighlightedIndex(0);
    }, [searchTerm, searchOpen]);

    useEffect(() => {
        if (!searchOpen || !shouldScrollActiveRef.current) return;
        shouldScrollActiveRef.current = false;
        const activeOption = document.getElementById(`${searchResultsId}-${highlightedIndex}`);
        activeOption?.scrollIntoView?.({ block: 'nearest' });
    }, [highlightedIndex, searchOpen, searchResultsId]);

    const openSearch = () => {
        setSearchOpen(true);
        requestAnimationFrame(() => inputRef.current?.focus());
    };

    const handleSelect = (item: any) => {
        setSearchOpen(false);
        setSearchTerm('');
        setHighlightedIndex(0);
        if (typeof item.action === 'function') {
            item.action();
            return;
        }
        if (item.path && `${location.pathname}${location.search}` !== item.path) {
            navigate(item.path);
        }
    };

    const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            shouldScrollActiveRef.current = true;
            setSearchOpen(true);
            setHighlightedIndex((prev) => (filteredItems.length === 0 ? 0 : (prev + 1) % filteredItems.length));
            return;
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault();
            shouldScrollActiveRef.current = true;
            setSearchOpen(true);
            setHighlightedIndex((prev) => (filteredItems.length === 0 ? 0 : (prev - 1 + filteredItems.length) % filteredItems.length));
            return;
        }
        if (event.key === 'Enter') {
            if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (filteredItems[highlightedIndex]) {
                handleSelect(filteredItems[highlightedIndex]);
            }
            return;
        }
        if (event.key === 'Escape') {
            setSearchOpen(false);
            setSearchTerm('');
            inputRef.current?.blur();
        }
    };

    const computeSearchResultsPosition = useCallback(({ anchorRect, panelRect, viewport }: ComputePositionParams) => {
        const viewportPadding = 12;
        const bottomReserve = viewport.width <= 768 ? 84 : viewportPadding;
        const gap = 10;
        const width = Math.min(
            Math.max(anchorRect.width + 48, 320),
            Math.min(420, viewport.width - (viewportPadding * 2))
        );
        const left = clamp(anchorRect.right - width, viewportPadding, viewport.width - width - viewportPadding);
        const spaceBelow = viewport.height - anchorRect.bottom - bottomReserve - gap;
        const spaceAbove = anchorRect.top - viewportPadding - gap;
        const measuredHeight = panelRect.height || 280;
        const openUpward = spaceBelow < Math.min(220, measuredHeight) && spaceAbove > spaceBelow;
        const maxHeight = Math.max(180, openUpward ? spaceAbove : spaceBelow);
        const renderedHeight = Math.min(measuredHeight, maxHeight);
        const top = openUpward
            ? clamp(anchorRect.top - renderedHeight - gap, viewportPadding, viewport.height - renderedHeight - bottomReserve)
            : clamp(anchorRect.bottom + gap, viewportPadding, viewport.height - renderedHeight - bottomReserve);
        const originX = clamp(anchorRect.right - left - 18, 24, width - 24);

        return {
            top: `${top}px`,
            left: `${left}px`,
            width: `${width}px`,
            maxHeight: `${maxHeight}px`,
            transformOrigin: `${originX}px ${openUpward ? '100%' : '0%'}`,
        };
    }, []);

    const { panelStyle: searchResultsStyle, isReady: isSearchResultsReady } = useFloatingPanel({
        open: searchOpen,
        anchorRef: searchRef,
        panelRef: searchResultsRef,
        computePosition: computeSearchResultsPosition,
        repositionKey: `${filteredItems.length}:${searchTerm}`,
    });

    const searchResults = searchOpen && typeof document !== 'undefined'
        ? createPortal(
            <div
                ref={searchResultsRef}
                className={`header-search-results${isSearchResultsReady ? ' is-ready' : ''}`}
                id={searchResultsId}
                role="listbox"
                aria-label={t('shell.searchAriaLabel')}
                style={searchResultsStyle}
            >
                {filteredItems.length === 0 ? (
                    <div className="header-search-empty">
                        {t('shell.searchEmpty')}
                    </div>
                ) : (
                    filteredItems.map((item: any, index: number) => {
                        const ItemIcon = item.icon;
                        const isHighlighted = index === highlightedIndex;
                        return (
                            <button
                                key={`${item.kind || 'item'}:${item.id || item.path || item.label}`}
                                id={`${searchResultsId}-${index}`}
                                type="button"
                                className={`header-search-item${isHighlighted ? ' active' : ''}`}
                                onMouseEnter={() => setHighlightedIndex(index)}
                                onClick={() => handleSelect(item)}
                                role="option"
                                aria-selected={isHighlighted}
                            >
                                <span className="header-search-item-icon">
                                    <ItemIcon />
                                </span>
                                <span className="header-search-item-copy">
                                    <span className="header-search-item-label">
                                        {item.flag ? <CountryFlag flag={item.flag} label={item.label} /> : null}
                                        {item.label}
                                    </span>
                                    {item.description && item.description !== item.section ? (
                                        <span className="header-search-item-meta">{item.description}</span>
                                    ) : null}
                                </span>
                                {item.section ? <span className="header-search-item-kind">{item.section}</span> : null}
                            </button>
                        );
                    })
                )}
            </div>,
            document.body
        )
        : null;

    return (
        <>
        <header className="header">
            <div className="header-shell">
                <div className="header-left">
                    {resolvedHeaderIcon && <span className="header-icon">{resolvedHeaderIcon}</span>}
                    <div className="header-title-group">
                        <h1 className={`header-title${allowTitleWrap ? ' header-title--wrap' : ''}`}>{title}</h1>
                        {showSubtitle && subtitle ? <p className="header-subtitle">{subtitle}</p> : null}
                    </div>
                </div>
                <div className="header-actions">
                    <div
                        className={`header-search${searchOpen ? ' is-open' : ''}`}
                        data-open={searchOpen ? 'true' : 'false'}
                        ref={searchRef}
                        onClick={openSearch}
                        onKeyDown={(event) => {
                            if (event.key === 'Enter' && event.target === event.currentTarget) {
                                openSearch();
                            }
                        }}
                        role="search"
                    >
                        <HiOutlineMagnifyingGlass className="header-search-icon" aria-hidden="true" />
                        <input name="headerSearchTerm"
                            ref={inputRef}
                            placeholder={t(isStaff ? 'shell.searchPlaceholder' : 'shell.userSearchPlaceholder')}
                            className="header-search-input"
                            value={searchTerm}
                            onChange={(event) => {
                                setSearchTerm(event.target.value);
                                setSearchOpen(true);
                            }}
                            onFocus={() => setSearchOpen(true)}
                            onKeyDown={handleSearchKeyDown}
                            role="combobox"
                            aria-expanded={searchOpen}
                            aria-haspopup="listbox"
                            aria-label={t('shell.searchAriaLabel')}
                            aria-autocomplete="list"
                            aria-controls={searchOpen ? searchResultsId : undefined}
                            aria-activedescendant={searchOpen && filteredItems[highlightedIndex] ? `${searchResultsId}-${highlightedIndex}` : undefined}
                        />
                        <kbd className="header-search-kbd">{shortcutLabel}</kbd>
                    </div>
                    <button
                        type="button"
                        className="btn btn-ghost btn-sm header-command-trigger"
                        onClick={() => window.dispatchEvent(new CustomEvent('nms:open-command-palette'))}
                        title={locale === 'en-US' ? 'Open Command Palette (Ctrl+K)' : '打开全局命令面板 (Ctrl+K)'}
                        aria-label={locale === 'en-US' ? 'Open Command Palette (Ctrl+K)' : '打开全局命令面板 (Ctrl+K)'}
                    >
                        <HiOutlineCommandLine aria-hidden="true" />
                        <kbd className="header-search-kbd">Ctrl+K</kbd>
                    </button>
                    {children ? <div className="header-primary-actions">{children}</div> : null}
                    <div className="header-controls">
                        <button
                            type="button"
                            className="theme-toggle-btn header-theme-toggle"
                            onClick={cycleTheme}
                            title={locale === 'en-US'
                                ? `Theme: ${mode === 'auto' ? `Auto (${resolvedTheme === 'dark' ? 'Dark' : 'Light'})` : mode === 'dark' ? 'Dark' : 'Light'} (click to switch)`
                                : `外观：${mode === 'auto' ? `跟随系统（当前${resolvedTheme === 'dark' ? '深色' : '浅色'}）` : mode === 'dark' ? '深色' : '浅色'}（点击切换）`}
                            aria-label={locale === 'en-US' ? 'Toggle theme' : '切换外观主题'}
                        >
                            {mode === 'auto' ? (
                                <HiOutlineComputerDesktop className="theme-toggle-icon" />
                            ) : resolvedTheme === 'dark' ? (
                                <HiOutlineSun className="theme-toggle-icon" />
                            ) : (
                                <HiOutlineMoon className="theme-toggle-icon" />
                            )}
                        </button>
                        <button
                            type="button"
                            className="language-toggle-btn"
                            onClick={toggleLocale}
                            title={t('shell.switchLanguage')}
                            aria-label={t('shell.switchLanguage')}
                        >
                            <span className="language-toggle-label">{t('shell.langLabel')}</span>
                        </button>
                        {isStaff ? <NotificationBell /> : null}
                    </div>
                </div>
            </div>
        </header>
        {searchResults}
        </>
    );
}
