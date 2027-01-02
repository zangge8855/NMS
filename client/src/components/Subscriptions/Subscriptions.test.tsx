import React from 'react';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import api from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useServer } from '../../contexts/ServerContext';
import { renderWithRouter } from '../../test/render';
import Subscriptions from './Subscriptions';

vi.mock('../../api/client', () => ({
    default: {
        get: vi.fn(),
        post: vi.fn(),
        put: vi.fn(),
    },
}));

vi.mock('../../contexts/AuthContext', () => ({
    useAuth: vi.fn(),
}));

vi.mock('../../contexts/ConfirmContext', () => ({
    useConfirm: vi.fn(),
}));

vi.mock('../../contexts/ServerContext', () => ({
    useServer: vi.fn(),
}));

vi.mock('../Layout/Header', () => ({
    default: ({ title }) => <div>{title}</div>,
}));

vi.mock('react-hot-toast', () => ({
    default: {
        error: vi.fn(),
        success: vi.fn(),
    },
}));

function buildExternalUrl(baseUrl, format, sourceUrl, configUrl) {
    const params = new URLSearchParams({
        target: format,
        url: sourceUrl,
        config: configUrl,
    });
    return `${baseUrl}/sub?${params.toString()}`;
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('Subscriptions', () => {
    const confirmMock = vi.fn();

    beforeEach(() => {
        window.sessionStorage.clear();
        api.get.mockReset();
        api.post.mockReset();
        api.put.mockReset();
        useAuth.mockReset();
        useConfirm.mockReset();
        useServer.mockReset();
        confirmMock.mockReset();
        useServer.mockReturnValue({
            servers: [{ id: 'server-a', name: 'Node A' }],
        });
        useConfirm.mockReturnValue(confirmMock);
        confirmMock.mockResolvedValue(true);
    });

    it('renders the cached admin subscription snapshot before live requests finish', async () => {
        useAuth.mockReturnValue({
            user: {
                role: 'admin',
                subscriptionEmail: '',
            },
        });
        window.sessionStorage.setItem('nms_session_snapshot:subscriptions_center_bootstrap_v1', JSON.stringify({
            savedAt: Date.now(),
            value: {
                users: ['admin@example.com'],
                usersAccessDenied: false,
                selectedEmail: 'admin@example.com',
                selectedServerId: 'all',
                profileKey: 'v2rayn',
                subscriptionEmail: 'admin@example.com',
                subscriptionServerId: '',
                subscriptionPayload: {
                    email: 'admin@example.com',
                    total: 1,
                    subscriptionActive: true,
                    subscriptionUrl: 'https://sub.example.com/base',
                },
            },
        }));

        api.get.mockImplementation(() => new Promise(() => {}));

        renderWithRouter(<Subscriptions />);

        expect(await screen.findByDisplayValue('https://sub.example.com/base')).toBeInTheDocument();
        expect(screen.getByDisplayValue('admin@example.com')).toBeInTheDocument();
        // The toolbar no longer repeats the selected email, scope or user count.
        expect(screen.queryByText('用户列表 1')).not.toBeInTheDocument();
    });

    it('auto-loads the current user subscription without exposing admin controls', async () => {
        useAuth.mockReturnValue({
            user: {
                role: 'user',
                subscriptionEmail: 'user@example.com',
            },
        });
        api.get.mockImplementation((url) => {
            if (url === '/subscriptions/user%40example.com') {
                return Promise.resolve({
                    data: {
                        obj: {
                            email: 'user@example.com',
                            total: 1,
                            subscriptionActive: true,
                            subscriptionUrl: 'https://sub.example.com/base',
                            usedTrafficBytes: 1024,
                            trafficLimitBytes: 4096,
                            remainingTrafficBytes: 3072,
                            expiryTime: new Date('2030-01-02T00:00:00Z').getTime(),
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        const { container } = renderWithRouter(<Subscriptions />);

        expect(await screen.findByDisplayValue('https://sub.example.com/base')).toBeInTheDocument();
        const mainColumn = container.querySelector('.subscriptions-main-column');
        const sideColumn = container.querySelector('.subscriptions-side-column');
        const userWorkbench = container.querySelector('.subscription-user-workbench');
        expect(mainColumn).not.toBeNull();
        expect(sideColumn).toBeNull();
        expect(userWorkbench).not.toBeNull();
        if (!mainColumn || !userWorkbench) throw new Error('Subscription user workbench not rendered');
        expect(container.querySelector('.subscription-user-address-kicker')).toBeNull();
        expect(container.querySelector('.subscription-current-profile-card')).toBeNull();
        expect(container.querySelector('.subscription-link-card-meta')).not.toBeNull();
        expect(within(mainColumn).getByText('导入你的订阅')).toBeInTheDocument();
        expect(userWorkbench.querySelector('.subscription-user-meter-strip')).not.toBeNull();
        expect(screen.queryByText('客户端下载')).not.toBeInTheDocument();
        expect(container.querySelector('.subscription-downloads-page-card--user')).toBeNull();
        expect(screen.getByText('复制或导入')).toBeInTheDocument();
        expect(screen.queryByText('导入工作台')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('订阅导入步骤')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'v2rayN / Shadowrocket' })).toBeInTheDocument();
        expect(screen.queryByText('通用链接')).not.toBeInTheDocument();
        expect(screen.getByText('适用软件')).toBeInTheDocument();
        expect(screen.getAllByText('v2rayN').length).toBeGreaterThan(0);
        expect(screen.queryByText('给 v2rayN / v2rayNG / Shadowrocket')).not.toBeInTheDocument();
        expect(screen.getByText('已用流量')).toBeInTheDocument();
        expect(screen.getByText('可用流量')).toBeInTheDocument();
        expect(screen.getByText('到期时间')).toBeInTheDocument();
        expect(screen.queryByLabelText('当前密码')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '修改登录密码' })).not.toBeInTheDocument();
        expect(screen.queryByText('你的订阅地址')).not.toBeInTheDocument();
        expect(screen.queryByText('用户邮箱')).not.toBeInTheDocument();
        expect(screen.queryByText('节点合并订阅（自动生成并持久保留）')).not.toBeInTheDocument();
        expect(api.get).toHaveBeenCalledWith('/subscriptions/user%40example.com');
    });

    it('shows a dedicated QR placeholder when the user subscription is unavailable', async () => {
        useAuth.mockReturnValue({
            user: {
                role: 'user',
                subscriptionEmail: 'user@example.com',
            },
        });
        api.get.mockImplementation((url) => {
            if (url === '/subscriptions/user%40example.com') {
                return Promise.resolve({
                    data: {
                        obj: {
                            email: 'user@example.com',
                            total: 1,
                            subscriptionActive: false,
                            subscriptionUrl: 'https://sub.example.com/base',
                            usedTrafficBytes: 0,
                            trafficLimitBytes: 3221225472,
                            remainingTrafficBytes: 3221225472,
                            expiryTime: new Date('2026-01-01T00:00:00Z').getTime(),
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        const { container } = renderWithRouter(<Subscriptions />);

        expect(await screen.findByDisplayValue('https://sub.example.com/base')).toBeInTheDocument();
        expect(screen.getByRole('note', { name: '当前格式暂无二维码' })).toBeInTheDocument();
        expect(container.querySelector('.subscription-inline-qr-empty')).not.toBeNull();
        expect(screen.queryByRole('link', { name: '导入到 Shadowrocket' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: '复制地址' })).toBeDisabled();
        // Reset link remains enabled when unavailable so users can still rotate leaked tokens
        expect(screen.getByRole('button', { name: '重置订阅链接' })).not.toBeDisabled();
    });

    it('shows the shared empty state when a user has no assigned subscription identity yet', async () => {
        useAuth.mockReturnValue({
            user: {
                role: 'user',
                subscriptionEmail: '',
            },
        });

        renderWithRouter(<Subscriptions />);

        expect(await screen.findByText('管理员尚未为当前账号分配订阅链接')).toBeInTheDocument();
        expect(api.get).not.toHaveBeenCalled();
    });

    it('hides redundant compatibility hint copy in the user current-profile card for every profile', async () => {
        const user = userEvent.setup();

        useAuth.mockReturnValue({
            user: {
                role: 'user',
                subscriptionEmail: 'user@example.com',
            },
        });
        api.get.mockImplementation((url) => {
            if (url === '/subscriptions/user%40example.com') {
                return Promise.resolve({
                    data: {
                        obj: {
                            email: 'user@example.com',
                            total: 2,
                            subscriptionActive: true,
                            subscriptionUrl: 'https://sub.example.com/base',
                            subscriptionUrlClash: buildExternalUrl('https://converter.example.com', 'clash', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=balanced'),
                            subscriptionUrlSingbox: buildExternalUrl('https://converter.example.com', 'singbox', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=comprehensive'),
                            subscriptionUrlSurge: buildExternalUrl('https://converter.example.com', 'surge', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=minimal'),
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        renderWithRouter(<Subscriptions />);

        await screen.findByDisplayValue('https://sub.example.com/base');
        expect(screen.queryByText('给 v2rayN / v2rayNG / Shadowrocket')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: '复制地址' })).toHaveClass('btn-primary');
        expect(screen.getByRole('link', { name: '导入到 Shadowrocket' })).toHaveClass('btn-secondary');

        await user.click(screen.getByRole('button', { name: 'Clash / Mihomo' }));
        expect(await screen.findByDisplayValue(buildExternalUrl('https://converter.example.com', 'clash', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=balanced'))).toBeInTheDocument();
        expect(screen.queryByText('给 Clash / Mihomo / Stash')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: '复制地址' })).toHaveClass('btn-primary');
        expect(screen.getByRole('link', { name: '导入到 Clash / Mihomo' })).toHaveClass('btn-secondary');

        await user.click(screen.getByRole('button', { name: 'sing-box' }));
        expect(await screen.findByDisplayValue(buildExternalUrl('https://converter.example.com', 'singbox', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=comprehensive'))).toBeInTheDocument();
        expect(screen.queryByText('给 sing-box')).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Surge' }));
        expect(await screen.findByDisplayValue(buildExternalUrl('https://converter.example.com', 'surge', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=minimal'))).toBeInTheDocument();
        expect(screen.queryByText('给 Surge')).not.toBeInTheDocument();
    });

    it('shows a manual-input hint when the admin cannot access the global user list', async () => {
        useAuth.mockReturnValue({
            user: {
                role: 'admin',
                subscriptionEmail: '',
            },
        });
        api.get.mockRejectedValueOnce({
            response: {
                status: 403,
            },
        });

        renderWithRouter(<Subscriptions />);

        expect(await screen.findByText('仅支持手动输入')).toBeInTheDocument();
    });

    it('switches between client-specific subscription profiles', async () => {
        const user = userEvent.setup();

        useAuth.mockReturnValue({
            user: {
                role: 'admin',
                subscriptionEmail: '',
            },
        });
        api.get.mockImplementation((url) => {
            if (url === '/subscriptions/users') {
                return Promise.resolve({
                    data: {
                        obj: {
                            users: ['admin@example.com'],
                            warnings: [],
                        },
                    },
                });
            }
            if (url === '/subscriptions/admin%40example.com') {
                return Promise.resolve({
                    data: {
                        obj: {
                            email: 'admin@example.com',
                            total: 2,
                            subscriptionActive: true,
                            subscriptionUrl: 'https://sub.example.com/base',
                            subscriptionUrlClash: buildExternalUrl('https://converter.example.com', 'clash', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=balanced'),
                            subscriptionUrlSingbox: buildExternalUrl('https://converter.example.com', 'singbox', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=comprehensive'),
                            subscriptionUrlSurge: buildExternalUrl('https://converter.example.com', 'surge', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=minimal'),
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        const { container } = renderWithRouter(<Subscriptions />);

        expect(await screen.findByDisplayValue('https://sub.example.com/base')).toBeInTheDocument();
        const mainColumn = container.querySelector('.subscriptions-main-column');
        const sideColumn = container.querySelector('.subscriptions-side-column');
        expect(mainColumn).not.toBeNull();
        expect(sideColumn).not.toBeNull();
        if (!mainColumn || !sideColumn) throw new Error('Subscription columns not rendered');
        expect(container.querySelector('.subscription-user-address-kicker')).toBeNull();
        expect(container.querySelector('.subscription-current-profile-card')).toBeNull();
        expect(container.querySelector('.subscription-link-card-meta')).not.toBeNull();
        expect(within(mainColumn).queryByText('软件下载')).not.toBeInTheDocument();
        expect(within(sideColumn).queryByText('软件下载')).not.toBeInTheDocument();
        expect(screen.getByRole('link', { name: '导入到 Shadowrocket' })).toBeInTheDocument();
        expect(screen.getAllByText('当前用户').length).toBeGreaterThan(0);
        expect(screen.getAllByRole('link', { name: 'admin@example.com' }).length).toBeGreaterThan(0);
        // Scope is picked in the toolbar; the link card does not restate it.
        expect(screen.queryByText('查看范围: 全部节点 · 已匹配 0/0')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: '复制地址' })).toHaveClass('btn-primary');
        expect(screen.getByRole('link', { name: '导入到 Shadowrocket' })).toHaveClass('btn-secondary');
        expect(screen.getByRole('button', { name: '通用链接' })).toBeInTheDocument();
        expect(screen.queryByText('v2rayN / Shadowrocket')).not.toBeInTheDocument();
        expect(screen.queryByText('Verge Rev')).not.toBeInTheDocument();
        expect(screen.getByText('v2rayNG')).toBeInTheDocument();
        expect(screen.queryByText('Mihomo Party')).not.toBeInTheDocument();
        expect(await screen.findByText('converter.example.com')).toBeInTheDocument();
        expect(screen.queryByLabelText('当前密码')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '修改登录密码' })).not.toBeInTheDocument();
        expect(screen.queryByText('更多客户端下载')).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Clash / Mihomo' }));
        expect(await screen.findByDisplayValue(buildExternalUrl('https://converter.example.com', 'clash', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=balanced'))).toBeInTheDocument();
        expect(screen.getByRole('link', { name: '导入到 Clash / Mihomo' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: '导入到 Stash' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '复制地址' })).toHaveClass('btn-primary');
        expect(screen.getByText('适用软件')).toBeInTheDocument();
        expect(screen.getAllByText('FlClash').length).toBeGreaterThan(0);
        expect(screen.getAllByText('Sparkle').length).toBeGreaterThan(0);
        expect(screen.getAllByText('CMFA').length).toBeGreaterThan(0);
        expect(screen.getAllByText('Stash').length).toBeGreaterThan(0);

        await user.click(screen.getByRole('button', { name: 'Surge' }));
        expect(await screen.findByDisplayValue(buildExternalUrl('https://converter.example.com', 'surge', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=minimal'))).toBeInTheDocument();
        expect(screen.getByRole('link', { name: '导入到 Surge' })).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'sing-box' }));
        expect(await screen.findByDisplayValue(buildExternalUrl('https://converter.example.com', 'singbox', 'https://sub.example.com/base?format=raw', 'https://worker.example.com/subconverter?selectedRules=comprehensive'))).toBeInTheDocument();
        expect(screen.getByRole('link', { name: '导入到 sing-box' })).toBeInTheDocument();

        await waitFor(() => {
            expect(api.get).toHaveBeenCalledWith('/subscriptions/users');
            expect(api.get).toHaveBeenCalledWith('/subscriptions/admin%40example.com');
        });
    }, 30_000);

    it('hides token lifecycle controls in the admin subscription center', async () => {
        useAuth.mockReturnValue({
            user: {
                role: 'admin',
                subscriptionEmail: '',
            },
        });

        api.get.mockImplementation((url) => {
            if (url === '/subscriptions/users') {
                return Promise.resolve({
                    data: {
                        obj: {
                            users: ['admin@example.com'],
                            warnings: [],
                        },
                    },
                });
            }
            if (url === '/subscriptions/admin%40example.com') {
                return Promise.resolve({
                    data: {
                        obj: {
                            email: 'admin@example.com',
                            total: 1,
                            subscriptionActive: true,
                            subscriptionUrl: 'https://sub.example.com/base',
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        renderWithRouter(<Subscriptions />);

        await screen.findByDisplayValue('https://sub.example.com/base');

        expect(screen.queryByText('Token 生命周期管理')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '签发 token' })).not.toBeInTheDocument();
    }, 10000);

    it('allows users to reset their own persistent subscription link', async () => {
        const user = userEvent.setup();

        useAuth.mockReturnValue({
            user: {
                role: 'user',
                subscriptionEmail: 'user@example.com',
            },
        });

        api.get.mockImplementation((url) => {
            if (url === '/subscriptions/user%40example.com') {
                return Promise.resolve({
                    data: {
                        obj: {
                            email: 'user@example.com',
                            total: 1,
                            subscriptionActive: true,
                            subscriptionUrl: 'https://sub.example.com/base',
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        api.post.mockResolvedValue({
            data: {
                obj: {
                    subscriptionUrl: 'https://sub.example.com/new',
                },
            },
        });

        renderWithRouter(<Subscriptions />);

        await screen.findByDisplayValue('https://sub.example.com/base');
        await user.click(screen.getByRole('button', { name: '重置订阅链接' }));

        await waitFor(() => {
            expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
                title: '重置订阅链接',
                message: '重置后旧地址会立即失效，你需要在自己的客户端里更新为新地址。',
                confirmText: '确认重置',
                tone: 'danger',
            }));
            expect(api.post).toHaveBeenCalledWith('/subscriptions/user%40example.com/reset-link', {});
        });
    });

    it('does not reset the link when confirmation is canceled', async () => {
        const user = userEvent.setup();
        confirmMock.mockResolvedValueOnce(false);

        useAuth.mockReturnValue({
            user: {
                role: 'user',
                subscriptionEmail: 'user@example.com',
            },
        });

        api.get.mockImplementation((url) => {
            if (url === '/subscriptions/user%40example.com') {
                return Promise.resolve({
                    data: {
                        obj: {
                            email: 'user@example.com',
                            total: 1,
                            subscriptionActive: true,
                            subscriptionUrl: 'https://sub.example.com/base',
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        renderWithRouter(<Subscriptions />);

        await screen.findByDisplayValue('https://sub.example.com/base');
        await user.click(screen.getByRole('button', { name: '重置订阅链接' }));

        await waitFor(() => {
            expect(confirmMock).toHaveBeenCalledTimes(1);
        });
        expect(api.post).not.toHaveBeenCalled();
    });

    it('keeps account password controls out of the user subscription center', async () => {
        useAuth.mockReturnValue({
            user: {
                role: 'user',
                username: 'review-user',
                subscriptionEmail: 'user@example.com',
            },
        });

        api.get.mockImplementation((url) => {
            if (url === '/subscriptions/user%40example.com') {
                return Promise.resolve({
                    data: {
                        obj: {
                            email: 'user@example.com',
                            total: 1,
                            subscriptionActive: true,
                            subscriptionUrl: 'https://sub.example.com/base',
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        renderWithRouter(<Subscriptions />);

        await screen.findByDisplayValue('https://sub.example.com/base');
        expect(screen.queryByLabelText('当前密码')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('新密码')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('确认新密码')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '修改登录密码' })).not.toBeInTheDocument();
        expect(api.put).not.toHaveBeenCalled();
    });

    it('keeps account password controls out of the admin subscription center', async () => {
        useAuth.mockReturnValue({
            user: {
                role: 'admin',
                username: 'review-admin',
                subscriptionEmail: '',
            },
        });

        api.get.mockImplementation((url) => {
            if (url === '/subscriptions/users') {
                return Promise.resolve({
                    data: {
                        obj: {
                            users: ['managed@example.com'],
                            warnings: [],
                        },
                    },
                });
            }
            if (url === '/subscriptions/managed%40example.com') {
                return Promise.resolve({
                    data: {
                        obj: {
                            email: 'managed@example.com',
                            total: 1,
                            subscriptionActive: true,
                            subscriptionUrl: 'https://sub.example.com/base',
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        renderWithRouter(<Subscriptions />);

        await screen.findByDisplayValue('https://sub.example.com/base');
        expect(screen.queryByText('review-admin · 管理员')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('当前密码')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('新密码')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('确认新密码')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '修改登录密码' })).not.toBeInTheDocument();
        expect(api.put).not.toHaveBeenCalled();
    });

    it('ignores a stale all-nodes subscription response after the admin switches scope', async () => {
        const user = userEvent.setup();
        const allNodesDeferred = deferred();

        window.sessionStorage.setItem('nms_session_snapshot:subscriptions_center_bootstrap_v1', JSON.stringify({
            savedAt: Date.now(),
            value: {
                users: ['admin@example.com'],
                usersAccessDenied: false,
                selectedEmail: 'admin@example.com',
                selectedServerId: 'all',
                profileKey: 'v2rayn',
                subscriptionEmail: 'admin@example.com',
                subscriptionServerId: '',
                subscriptionPayload: null,
            },
        }));

        useAuth.mockReturnValue({
            user: {
                role: 'admin',
                subscriptionEmail: '',
            },
        });
        useServer.mockReturnValue({
            servers: [
                { id: 'server-a', name: 'Node A' },
                { id: 'server-b', name: 'Node B' },
            ],
        });

        api.get.mockImplementation((url) => {
            if (url === '/subscriptions/users') {
                return Promise.resolve({
                    data: {
                        obj: {
                            users: ['admin@example.com'],
                            warnings: [],
                        },
                    },
                });
            }
            if (url === '/subscriptions/admin%40example.com') {
                return allNodesDeferred.promise;
            }
            if (url === '/subscriptions/admin%40example.com?serverId=server-b') {
                return Promise.resolve({
                    data: {
                        obj: {
                            email: 'admin@example.com',
                            total: 1,
                            subscriptionActive: true,
                            subscriptionUrl: 'https://sub.example.com/server-b',
                        },
                    },
                });
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        renderWithRouter(<Subscriptions />);

        await waitFor(() => {
            expect(api.get).toHaveBeenCalledWith('/subscriptions/admin%40example.com');
        });

        await user.selectOptions(screen.getAllByRole('combobox')[1], 'server-b');

        expect(await screen.findByDisplayValue('https://sub.example.com/server-b')).toBeInTheDocument();

        allNodesDeferred.resolve({
            data: {
                obj: {
                    email: 'admin@example.com',
                    total: 2,
                    subscriptionActive: true,
                    subscriptionUrl: 'https://sub.example.com/all',
                },
            },
        });

        await waitFor(() => {
            expect(screen.getByDisplayValue('https://sub.example.com/server-b')).toBeInTheDocument();
            expect(screen.queryByDisplayValue('https://sub.example.com/all')).not.toBeInTheDocument();
        });
    });
});
