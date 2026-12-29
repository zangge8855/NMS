import React from 'react';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithRouter } from '../../test/render';
import NodeHealthGrid from './NodeHealthGrid';

function buildNodes(count: number) {
    const servers = Array.from({ length: count }, (_, idx) => ({
        id: `srv-${idx + 1}`,
        name: `node-${String(idx + 1).padStart(2, '0')}`,
    }));
    const serverStatuses = servers.reduce<Record<string, any>>((acc, server) => {
        acc[server.id] = {
            serverId: server.id,
            name: server.name,
            online: true,
            managedOnlineCount: 1,
            managedTrafficTotal: 1024,
            managedTrafficReady: true,
            status: {
                cpu: 10,
                mem: { current: 512, total: 1024 },
            },
        };
        return acc;
    }, {});
    return { servers, serverStatuses };
}

describe('NodeHealthGrid', () => {
    it('separates authentication failures from unreachable nodes', () => {
        renderWithRouter(
            <NodeHealthGrid
                servers={[{ id: 'server-auth', name: 'Auth Node' }]}
                serverStatuses={{
                    'server-auth': {
                        online: false,
                        reasonCode: 'auth_failed',
                        error: 'invalid username or password',
                    },
                }}
            />
        );

        expect(screen.getByText('认证失败')).toBeInTheDocument();
        expect(screen.getByText('凭据无效')).toBeInTheDocument();
        expect(screen.getByText('打开节点详情检查配置并重试。')).toBeInTheDocument();
        expect(screen.queryByText('invalid username or password')).not.toBeInTheDocument();
    });

    it('shows 6 tiles by default in dense/priority mode so 3-col desktop and 2-col tablet rows have no trailing gap', async () => {
        const user = userEvent.setup();
        const { servers, serverStatuses } = buildNodes(19);

        const { container } = renderWithRouter(
            <NodeHealthGrid servers={servers} serverStatuses={serverStatuses} />
        );

        expect(container.querySelectorAll('.node-health-tile')).toHaveLength(6);
        expect(screen.getByText('显示 6/19')).toBeInTheDocument();
        expect(screen.getByText('重点视图')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: '展开全部' }));
        expect(container.querySelectorAll('.node-health-tile')).toHaveLength(19);
        expect(screen.getByText('显示 19/19')).toBeInTheDocument();
    });

    it('omits the CPU sparkline when fewer than two samples exist and renders it once >= 2 samples exist', async () => {
        const user = userEvent.setup();
        const { servers, serverStatuses } = buildNodes(7);
        const { container } = renderWithRouter(
            <NodeHealthGrid
                servers={servers}
                serverStatuses={serverStatuses}
                trendHistory={{
                    'srv-1': [{ cpu: 25 }],
                    'srv-2': [{ cpu: 25 }, { cpu: 42 }],
                }}
            />
        );
        await user.click(screen.getByRole('button', { name: '展开全部' }));
        expect(container.querySelectorAll('.node-health-sparkline')).toHaveLength(1);
    });

    it('filters nodes interactively via status summary toggles and supports sorting by CPU', async () => {
        const user = userEvent.setup();
        sessionStorage.clear();
        const servers = [
            { id: 'srv-low', name: 'Node Low' },
            { id: 'srv-high', name: 'Node High' },
            { id: 'srv-off', name: 'Node Off' },
        ];
        const serverStatuses = {
            'srv-low': { online: true, status: { cpu: 12, mem: { current: 100, total: 1000 } } },
            'srv-high': { online: true, status: { cpu: 64, mem: { current: 500, total: 1000 } } },
            'srv-off': { online: false, reasonCode: 'connection_refused' },
        };

        const { container } = renderWithRouter(
            <NodeHealthGrid servers={servers} serverStatuses={serverStatuses} />
        );

        expect(container.querySelectorAll('.node-health-tile')).toHaveLength(3);

        // Filter to offline nodes
        const filterStrip = screen.getByRole('group', { name: '按节点状态筛选' });
        const offlineBtn = within(filterStrip).getByRole('button', { name: /离线/ });
        await user.click(offlineBtn);
        expect(offlineBtn).toHaveAttribute('aria-pressed', 'true');
        expect(container.querySelectorAll('.node-health-tile')).toHaveLength(1);
        expect(screen.getByText('Node Off')).toBeInTheDocument();
        expect(screen.queryByText('Node High')).not.toBeInTheDocument();

        // Toggle off to restore all nodes
        await user.click(offlineBtn);
        expect(offlineBtn).toHaveAttribute('aria-pressed', 'false');
        expect(container.querySelectorAll('.node-health-tile')).toHaveLength(3);

        // Sort by CPU descending
        await user.selectOptions(screen.getByRole('combobox', { name: '节点排序' }), 'cpu');
        const names = Array.from(container.querySelectorAll('.node-health-tile-name')).map((el) => el.textContent?.trim());
        expect(names[0]).toContain('Node High');
        expect(names[1]).toContain('Node Low');
    });
});
