import React, { useCallback, useEffect, useState } from 'react';
import {
    HiOutlineArrowDownTray,
    HiOutlineArrowPath,
    HiOutlineCodeBracket,
    HiOutlineCpuChip,
    HiOutlineGlobeAlt,
    HiOutlinePaperAirplane,
    HiOutlinePlay,
    HiOutlineStop,
} from 'react-icons/hi2';
import toast from 'react-hot-toast';
import api from '../../api/client';
import { useI18n } from '../../contexts/LanguageContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import { getErrorMessage } from '../../utils/format';
import SectionHeader from '../UI/SectionHeader';

interface PanelCoreConsoleProps {
    serverId: string;
    serverName?: string;
    isSui: boolean;
    isAdmin: boolean;
    canMutate: boolean;
    onCoreMutated?: () => void;
}

export default function PanelCoreConsole({
    serverId,
    serverName = '',
    isSui,
    isAdmin,
    canMutate,
    onCoreMutated,
}: PanelCoreConsoleProps) {
    const { locale } = useI18n();
    const confirm = useConfirm();
    const isEn = locale === 'en-US';
    const L = (zh: string, en: string) => (isEn ? en : zh);
    const coreName = isSui ? 'sing-box' : 'Xray';

    const [busyAction, setBusyAction] = useState('');
    const [xrayVersions, setXrayVersions] = useState<string[]>([]);
    const [selectedVersion, setSelectedVersion] = useState('');
    const [versionsLoading, setVersionsLoading] = useState(false);
    const [configJson, setConfigJson] = useState<string>('');
    const [configLoading, setConfigLoading] = useState(false);
    const [configOpen, setConfigOpen] = useState(false);

    const loadXrayVersions = useCallback(async () => {
        if (isSui || !serverId) return;
        setVersionsLoading(true);
        try {
            const res = await api.get(`/panel/${serverId}/panel/api/server/getXrayVersion`);
            const raw = res.data?.obj;
            const list = Array.isArray(raw)
                ? raw.map((item) => String(item || '').trim()).filter(Boolean)
                : [];
            setXrayVersions(list);
            setSelectedVersion((prev) => (prev && list.includes(prev) ? prev : (list[0] || '')));
        } catch {
            setXrayVersions([]);
        } finally {
            setVersionsLoading(false);
        }
    }, [isSui, serverId]);

    useEffect(() => {
        loadXrayVersions();
    }, [loadXrayVersions]);

    const runCoreLifecycle = async (action: 'restart' | 'stop' | 'start') => {
        if (!canMutate) return;
        const labels = {
            restart: {
                title: L(`重启 ${coreName} 核心`, `Restart ${coreName} core`),
                message: L(`重启期间节点连接会短暂中断，确定重启 ${serverName || serverId} 上的 ${coreName} 吗？`, `Active connections will drop briefly while ${coreName} restarts on ${serverName || serverId}. Continue?`),
                path: '/panel/api/server/restartXrayService',
                ok: L(`${coreName} 核心已重启`, `${coreName} core restarted`),
            },
            stop: {
                title: L(`停止 ${coreName} 核心`, `Stop ${coreName} core`),
                message: L(`停止核心将中断当前节点的所有代理流量，确定继续吗？`, `Stopping ${coreName} will interrupt all proxy traffic on this node. Continue?`),
                path: '/panel/api/server/stopXrayService',
                ok: L(`${coreName} 核心已停止`, `${coreName} core stopped`),
            },
            start: {
                title: L(`启动 ${coreName} 核心`, `Start ${coreName} core`),
                message: L(`确定启动 ${serverName || serverId} 上的 ${coreName} 核心吗？`, `Start ${coreName} core on ${serverName || serverId}?`),
                path: '/panel/api/server/startXrayService',
                ok: L(`${coreName} 核心已启动`, `${coreName} core started`),
            },
        }[action];

        const ok = await confirm({
            title: labels.title,
            message: labels.message,
            confirmText: labels.title,
            tone: action === 'stop' ? 'danger' : 'warning',
        });
        if (!ok) return;

        setBusyAction(action);
        try {
            const res = await api.post(`/panel/${serverId}${labels.path}`);
            if (res.data?.success === false) {
                throw new Error(res.data?.msg || L('操作失败', 'Operation failed'));
            }
            toast.success(labels.ok);
            onCoreMutated?.();
        } catch (err) {
            toast.error(getErrorMessage(err, L('核心操作失败', 'Core operation failed')));
        } finally {
            setBusyAction('');
        }
    };

    const handleInstallXrayVersion = async () => {
        if (isSui || !canMutate || !selectedVersion) return;
        const ok = await confirm({
            title: L(`切换 Xray 版本至 ${selectedVersion}`, `Install Xray ${selectedVersion}`),
            message: L(`节点将下载并切换到 Xray ${selectedVersion} 并重启服务，确定继续吗？`, `The node will download and switch to Xray ${selectedVersion}, restarting the core. Continue?`),
            confirmText: L('确认安装', 'Install'),
            tone: 'warning',
        });
        if (!ok) return;

        setBusyAction('installXray');
        try {
            const res = await api.post(`/panel/${serverId}/panel/api/server/installXray/${encodeURIComponent(selectedVersion)}`);
            if (res.data?.success === false) {
                throw new Error(res.data?.msg || L('安装失败', 'Install failed'));
            }
            toast.success(L(`已切换至 Xray ${selectedVersion}`, `Installed Xray ${selectedVersion}`));
            onCoreMutated?.();
        } catch (err) {
            toast.error(getErrorMessage(err, L('切换 Xray 版本失败', 'Failed to install Xray version')));
        } finally {
            setBusyAction('');
        }
    };

    const handleUpdateGeofile = async () => {
        if (isSui || !canMutate) return;
        setBusyAction('geofile');
        try {
            const res = await api.post(`/panel/${serverId}/panel/api/server/updateGeofile`);
            if (res.data?.success === false) {
                throw new Error(res.data?.msg || L('更新失败', 'Update failed'));
            }
            toast.success(L('GeoIP / GeoSite 规则库已更新', 'GeoIP / GeoSite files updated'));
        } catch (err) {
            toast.error(getErrorMessage(err, L('更新 Geofile 失败', 'Failed to update geofiles')));
        } finally {
            setBusyAction('');
        }
    };

    const handleTelegramBackup = async () => {
        if (isSui || !canMutate) return;
        setBusyAction('tgbackup');
        try {
            const res = await api.get(`/panel/${serverId}/panel/api/inbounds/backuptotgbot`);
            if (res.data?.success === false) {
                throw new Error(res.data?.msg || L('触发备份失败', 'Backup failed'));
            }
            toast.success(L('已触发面板 Telegram 备份', 'Triggered Telegram backup'));
        } catch (err) {
            toast.error(getErrorMessage(err, L('触发 Telegram 备份失败', 'Failed to trigger Telegram backup')));
        } finally {
            setBusyAction('');
        }
    };

    const handleExportDb = async () => {
        if (!isAdmin) return;
        setBusyAction('exportDb');
        try {
            const res = await api.get(`/panel/${serverId}/panel/api/server/getDb`, { responseType: 'blob' });
            const blob = new Blob([res.data], { type: 'application/octet-stream' });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            const safeName = (serverName || serverId).replace(/[^a-zA-Z0-9._-]+/g, '_');
            anchor.download = `${safeName}-${isSui ? 's-ui' : 'x-ui'}.db`;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            URL.revokeObjectURL(url);
            toast.success(L('面板数据库已开始下载', 'Panel database download started'));
        } catch (err) {
            toast.error(getErrorMessage(err, L('导出面板数据库失败', 'Failed to export panel database')));
        } finally {
            setBusyAction('');
        }
    };

    const handleInspectConfig = async () => {
        setConfigLoading(true);
        setConfigOpen(true);
        try {
            const path = isSui ? `/panel/${serverId}/sui/singbox-config` : `/panel/${serverId}/panel/api/server/getConfigJson`;
            const res = await api.get(path);
            const payload = res.data?.obj ?? res.data;
            const formatted = typeof payload === 'string'
                ? payload
                : JSON.stringify(payload, null, 2);
            setConfigJson(formatted || '{}');
        } catch (err) {
            setConfigJson('');
            toast.error(getErrorMessage(err, L(`读取 ${coreName} 运行配置失败`, `Failed to load ${coreName} runtime config`)));
        } finally {
            setConfigLoading(false);
        }
    };

    return (
        <div className="panel-core-console">
            <div className="panel-core-console-section">
                <SectionHeader
                    compact
                    title={L(`${coreName} 核心运行控制`, `${coreName} Core Controls`)}
                    subtitle={L(
                        `直接向当前 ${isSui ? 's-ui' : '3x-ui'} 节点下发核心生命周期控制指令。`,
                        `Send lifecycle control commands directly to this ${isSui ? 's-ui' : '3x-ui'} node.`
                    )}
                />
                <div className="panel-core-console-actions">
                    <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={!canMutate || Boolean(busyAction)}
                        onClick={() => runCoreLifecycle('restart')}
                    >
                        <HiOutlineArrowPath className={busyAction === 'restart' ? 'spinning' : ''} />
                        {L(`重启 ${coreName}`, `Restart ${coreName}`)}
                    </button>
                    <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={!canMutate || Boolean(busyAction)}
                        onClick={() => runCoreLifecycle('start')}
                    >
                        <HiOutlinePlay />
                        {L(`启动 ${coreName}`, `Start ${coreName}`)}
                    </button>
                    <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={!canMutate || Boolean(busyAction)}
                        onClick={() => runCoreLifecycle('stop')}
                    >
                        <HiOutlineStop />
                        {L(`停止 ${coreName}`, `Stop ${coreName}`)}
                    </button>
                    <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={configLoading}
                        onClick={handleInspectConfig}
                    >
                        <HiOutlineCodeBracket />
                        {L(`查看 ${coreName} 运行配置`, `Inspect ${coreName} Config`)}
                    </button>
                </div>
            </div>

            {!isSui && (
                <div className="panel-core-console-section">
                    <SectionHeader
                        compact
                        title={L('Xray 版本与规则维护', 'Xray Version & Geofiles')}
                        subtitle={L('管理 3x-ui 节点上的 Xray 内核版本、GeoIP/GeoSite 规则文件与 Telegram 备份。', 'Manage Xray core versions, GeoIP/GeoSite rules, and Telegram backups on this 3x-ui node.')}
                    />
                    <div className="panel-core-console-row">
                        <div className="panel-core-console-version-group">
                            <select
                                className="form-select form-select-sm"
                                aria-label={L('选择 Xray 版本', 'Select Xray version')}
                                value={selectedVersion}
                                disabled={versionsLoading || xrayVersions.length === 0}
                                onChange={(e) => setSelectedVersion(e.target.value)}
                            >
                                {xrayVersions.length === 0 ? (
                                    <option value="">{versionsLoading ? L('正在加载版本列表…', 'Loading versions…') : L('暂无可用版本', 'No versions available')}</option>
                                ) : (
                                    xrayVersions.map((ver) => (
                                        <option key={ver} value={ver}>{ver}</option>
                                    ))
                                )}
                            </select>
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={!canMutate || !selectedVersion || Boolean(busyAction)}
                                onClick={handleInstallXrayVersion}
                            >
                                <HiOutlineCpuChip />
                                {busyAction === 'installXray' ? L('安装中…', 'Installing…') : L('切换版本', 'Install Version')}
                            </button>
                        </div>
                        <div className="panel-core-console-actions">
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={!canMutate || Boolean(busyAction)}
                                onClick={handleUpdateGeofile}
                            >
                                <HiOutlineGlobeAlt />
                                {busyAction === 'geofile' ? L('更新中…', 'Updating…') : L('更新 Geofile', 'Update Geofiles')}
                            </button>
                            <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={!canMutate || Boolean(busyAction)}
                                onClick={handleTelegramBackup}
                            >
                                <HiOutlinePaperAirplane />
                                {busyAction === 'tgbackup' ? L('发送中…', 'Sending…') : L('触发 Telegram 备份', 'Telegram Backup')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {isAdmin && (
                <div className="panel-core-console-section">
                    <SectionHeader
                        compact
                        title={L('节点面板数据库备份', 'Node Panel Database Backup')}
                        subtitle={L(
                            `从当前 ${isSui ? 's-ui' : '3x-ui'} 节点直接导出原始 SQLite 数据库文件（仅管理员可用）。`,
                            `Download the raw SQLite database directly from this ${isSui ? 's-ui' : '3x-ui'} node (admin only).`
                        )}
                    />
                    <div className="panel-core-console-actions">
                        <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={Boolean(busyAction)}
                            onClick={handleExportDb}
                        >
                            <HiOutlineArrowDownTray />
                            {busyAction === 'exportDb' ? L('导出中…', 'Exporting…') : L(`导出 ${isSui ? 's-ui' : '3x-ui'} 数据库`, `Export ${isSui ? 's-ui' : '3x-ui'} DB`)}
                        </button>
                    </div>
                </div>
            )}

            {configOpen && (
                <div className="panel-core-console-section">
                    <SectionHeader
                        compact
                        title={L(`${coreName} 当前运行配置 (只读)`, `${coreName} Runtime Config (Read-Only)`)}
                        actions={(
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfigOpen(false)}>
                                {L('收起', 'Hide')}
                            </button>
                        )}
                    />
                    <pre className="log-viewer panel-core-console-pre">
                        {configLoading ? L('正在读取配置…', 'Loading config…') : (configJson || '{}')}
                    </pre>
                </div>
            )}
        </div>
    );
}
