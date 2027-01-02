import React from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithRouter } from '../../test/render';
import DownloadsCenter from './DownloadsCenter';

vi.mock('../Layout/Header', () => ({
    default: ({ title }) => <div>{title}</div>,
}));

describe('DownloadsCenter', () => {
    it('renders client downloads as a dedicated page without subscription import actions', async () => {
        const user = userEvent.setup();
        renderWithRouter(<DownloadsCenter />);

        expect(screen.getByText('软件下载')).toBeInTheDocument();
        expect(screen.getAllByText('客户端下载').length).toBeGreaterThan(0);
        expect(screen.getAllByText('推荐配置文件').length).toBeGreaterThan(0);
        expect(screen.getAllByRole('link', { name: 'FlClash' }).length).toBeGreaterThan(0);

        // Switch to All Platforms to verify cross-platform catalog including iOS clients
        await user.click(screen.getByRole('button', { name: '全部平台' }));
        expect(screen.getAllByRole('link', { name: 'Shadowrocket' }).length).toBeGreaterThan(0);
        expect(screen.queryByText('通用链接')).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: '导入到 Shadowrocket' })).not.toBeInTheDocument();
        expect(screen.queryByText('订阅地址与导入')).not.toBeInTheDocument();
    });

    it('filters client cards by platform tab and resets cleanly', async () => {
        const user = userEvent.setup();
        const { container } = renderWithRouter(<DownloadsCenter />);

        const macTab = screen.getByRole('button', { name: 'macOS' });
        await user.click(macTab);
        expect(macTab).toHaveAttribute('aria-pressed', 'true');
        expect(container.querySelectorAll('.subscription-device-card')).toHaveLength(1);
        expect(screen.queryByRole('link', { name: 'Shadowrocket' })).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: '清除筛选' }));
        expect(container.querySelectorAll('.subscription-device-card')).toHaveLength(6);
    });
});
