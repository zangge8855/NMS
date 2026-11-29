import React, { type ReactNode } from 'react';
import { HiOutlineArrowPath, HiOutlineTrash, HiOutlineXMark } from 'react-icons/hi2';
import ModalShell from './ModalShell';
import Table from './Table';
import { useI18n } from '../../contexts/LanguageContext';
import { formatDateTime } from '../../utils/format';
import { GEO_PLACEHOLDER, resolveAccessGeoDisplay } from '../../utils/accessGeo';

export interface ClientIpItem {
    ip: string;
    ipLocation?: string;
    ipCarrier?: string;
    count: number;
    lastSeen: number | string;
    source?: string;
    note?: string;
    [key: string]: any;
}

export interface ClientIpModalProps {
    isOpen: boolean;
    title?: string;
    subtitle?: string;
    loading?: boolean;
    clearing?: boolean;
    items?: ClientIpItem[];
    error?: string;
    onClose?: () => void;
    onRefresh?: () => void;
    onClear?: () => void;
    /** Panel-specific section shown under the IP table (e.g. 3x-ui device HWIDs). */
    extra?: ReactNode;
}

const CLIENT_IP_COPY = {
    'zh-CN': {
        title: '节点访问 IP',
        description: '此处显示节点面板（3x-ui / s-ui）记录的代理访问 IP，而非订阅链接访问 IP。',
        refresh: '刷新',
        clear: '清空记录',
        loadFailed: '加载失败',
        empty: '暂无节点访问 IP 记录',
        emptySubtitle: '当节点侧产生新的代理访问后，可刷新查看最新记录。',
        ip: 'IP',
        location: '归属地 / 运营商',
        unresolved: '未解析',
        count: '次数',
        lastSeen: '最近时间',
        note: '备注',
        close: '关闭',
    },
    'en-US': {
        title: 'Node Access IPs',
        description: 'Shows proxy access IPs recorded by the node panel (3x-ui / s-ui), not subscription-link access IPs.',
        refresh: 'Refresh',
        clear: 'Clear Records',
        loadFailed: 'Load Failed',
        empty: 'No node access IP records',
        emptySubtitle: 'Refresh after the node records new proxy traffic for this user.',
        ip: 'IP',
        location: 'Location / Carrier',
        unresolved: 'Unresolved',
        count: 'Count',
        lastSeen: 'Last Seen',
        note: 'Note',
        close: 'Close',
    },
};

function getClientIpCopy(locale: string = 'zh-CN') {
    return CLIENT_IP_COPY[locale === 'en-US' ? 'en-US' : 'zh-CN'];
}

export default function ClientIpModal({
    isOpen,
    title,
    subtitle = '',
    loading = false,
    clearing = false,
    items = [],
    error = '',
    onClose,
    onRefresh,
    onClear,
    extra = null,
}: ClientIpModalProps) {
    const { locale } = useI18n();
    const copy = getClientIpCopy(locale);
    if (!isOpen) return null;

    return (
        <ModalShell isOpen={isOpen} onClose={onClose}>
            <div className="modal modal-lg" onClick={(e) => e.stopPropagation()}>
                <div className="modal-header">
                    <div>
                        <h3 className="modal-title">{title || copy.title}</h3>
                        {subtitle && <div className="text-sm text-muted mt-1">{subtitle}</div>}
                    </div>
                    <button type="button" className="modal-close" onClick={onClose} aria-label={copy.close} title={copy.close}>
                        <HiOutlineXMark />
                    </button>
                </div>
                <div className="modal-body">
                    <div className="flex items-center justify-between gap-2 flex-wrap mb-4">
                        <div className="text-sm text-muted">{copy.description}</div>
                        <div className="flex gap-2">
                            <button type="button" className="btn btn-secondary btn-sm" onClick={onRefresh} disabled={loading || clearing}>
                                {loading ? <span className="spinner" /> : <><HiOutlineArrowPath /> {copy.refresh}</>}
                            </button>
                            <button type="button" className="btn btn-danger btn-sm" onClick={onClear} disabled={loading || clearing || typeof onClear !== 'function'}>
                                {clearing ? <span className="spinner" /> : <><HiOutlineTrash /> {copy.clear}</>}
                            </button>
                        </div>
                    </div>

                    {error && (
                        <div className="card p-3 mb-4 client-ip-error-card">
                            <div className="text-sm font-medium text-danger">{copy.loadFailed}</div>
                            <div className="text-sm text-muted mt-1">{error}</div>
                        </div>
                    )}

                    <Table
                        loading={loading}
                        rows={4}
                        cols={5}
                        empty={items.length === 0}
                        emptyStateProps={{
                            title: copy.empty,
                            subtitle: copy.emptySubtitle,
                            size: 'compact',
                            hideIcon: true,
                            action: onRefresh ? (
                                <button type="button" className="btn btn-secondary btn-sm" onClick={onRefresh}>
                                    <HiOutlineArrowPath /> {copy.refresh}
                                </button>
                            ) : null,
                        }}
                        tableClassName="client-ip-table"
                        headers={[
                            <th key="ip">{copy.ip}</th>,
                            <th key="location">{copy.location}</th>,
                            <th key="count" className="table-cell-center client-ip-count-column">{copy.count}</th>,
                            <th key="last" className="table-cell-center client-ip-last-seen-column">{copy.lastSeen}</th>,
                            <th key="note">{copy.note}</th>
                        ]}
                    >
                        {items.map((item) => {
                            const geo = resolveAccessGeoDisplay(item, locale);
                            return (
                                <tr key={item.ip}>
                                    <td data-label={copy.ip} className="font-mono client-ip-address-cell">{item.ip}</td>
                                    <td data-label={copy.location} className="text-xs client-ip-location-cell">
                                        <div>{geo.location && geo.location !== GEO_PLACEHOLDER ? geo.location : copy.unresolved}</div>
                                        {geo.carrier ? <div className="text-muted">{geo.carrier}</div> : null}
                                    </td>
                                    <td data-label={copy.count} className="table-cell-center client-ip-count-cell">{item.count > 0 ? item.count : '—'}</td>
                                    <td data-label={copy.lastSeen} className="table-cell-center client-ip-last-seen-cell">{formatDateTime(item.lastSeen, locale)}</td>
                                    <td data-label={copy.note} className="text-xs text-muted client-ip-note-cell">
                                        {[item.source, item.note].filter(Boolean).join(' / ') || '—'}
                                    </td>
                                </tr>
                            );
                        })}
                    </Table>
                    {extra}
                </div>
                <div className="modal-footer">
                    <button type="button" className="btn btn-secondary" onClick={onClose}>{copy.close}</button>
                </div>
            </div>
        </ModalShell>
    );
}
