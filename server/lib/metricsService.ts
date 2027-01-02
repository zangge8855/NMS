import crypto from 'crypto';
import type { Request } from 'express';
import systemSettingsStore from '../store/systemSettingsStore.js';
import serverStore from '../store/serverStore.js';
import userStore from '../store/userStore.js';
import trafficStatsStore from '../store/trafficStatsStore.js';
import { getCachedClusterStatusSnapshot } from './serverStatusService.js';
import inboundPortProbeService from './inboundPortProbeService.js';
import taskQueue, { TASK_STATUS } from './taskQueue.js';

function escapeLabelValue(value: unknown): string {
    return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/\n/g, '\\n')
        .replace(/"/g, '\\"');
}

function formatLabels(labels: Record<string, unknown>): string {
    const pairs = Object.entries(labels)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`);
    return pairs.length > 0 ? `{${pairs.join(',')}}` : '';
}

function timingSafeStringEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) {
        // Perform dummy comparison to keep timing behavior consistent
        crypto.timingSafeEqual(bufA, bufA);
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}

export function isLoopbackAddress(rawIp: unknown): boolean {
    const ip = String(rawIp || '').trim().toLowerCase();
    if (!ip) return false;
    return ip === '127.0.0.1'
        || ip === '::1'
        || ip === '::ffff:127.0.0.1'
        || ip.startsWith('127.');
}

export function authorizeMetricsRequest(req: Request): {
    allowed: boolean;
    status: number;
    reason?: string;
} {
    const cfg = systemSettingsStore.getMetrics();
    if (cfg?.enabled !== true) {
        return { allowed: false, status: 404, reason: 'Metrics endpoint is disabled' };
    }

    const expectedToken = String(cfg.bearerToken || '').trim();
    const authHeader = String(req.headers.authorization || '').trim();
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    const providedToken = bearerMatch ? bearerMatch[1].trim() : '';

    if (expectedToken && providedToken && timingSafeStringEqual(providedToken, expectedToken)) {
        return { allowed: true, status: 200 };
    }

    const remoteIp = req.socket?.remoteAddress || req.ip || '';
    if (!expectedToken && cfg.allowLoopbackWithoutToken === true && isLoopbackAddress(remoteIp)) {
        return { allowed: true, status: 200 };
    }
    if (expectedToken && !providedToken && cfg.allowLoopbackWithoutToken === true && isLoopbackAddress(remoteIp)) {
        return { allowed: true, status: 200 };
    }

    return {
        allowed: false,
        status: 401,
        reason: expectedToken
            ? 'Valid Bearer token is required for /metrics'
            : 'Metrics access requires configuring a Bearer token or allowing loopback access',
    };
}

export function renderPrometheusMetrics(): string {
    const lines: string[] = [];
    const mem = process.memoryUsage();
    const servers = serverStore.getAll();
    const users = userStore.getAll();
    const snapshot = getCachedClusterStatusSnapshot() as any;
    const snapshotById = new Map<string, any>();
    for (const item of Array.isArray(snapshot?.items) ? snapshot.items : []) {
        const sid = String(item?.serverId || item?.id || '').trim();
        if (sid) snapshotById.set(sid, item);
    }

    lines.push('# HELP nms_up Whether the NMS control plane process is up.');
    lines.push('# TYPE nms_up gauge');
    lines.push('nms_up 1');

    lines.push('# HELP nms_process_uptime_seconds Process uptime in seconds.');
    lines.push('# TYPE nms_process_uptime_seconds gauge');
    lines.push(`nms_process_uptime_seconds ${Math.floor(process.uptime())}`);

    lines.push('# HELP nms_process_resident_memory_bytes Process resident set size in bytes.');
    lines.push('# TYPE nms_process_resident_memory_bytes gauge');
    lines.push(`nms_process_resident_memory_bytes ${mem.rss}`);

    lines.push('# HELP nms_process_heap_used_bytes V8 heap used in bytes.');
    lines.push('# TYPE nms_process_heap_used_bytes gauge');
    lines.push(`nms_process_heap_used_bytes ${mem.heapUsed}`);

    // Nodes metrics
    let onlineCount = 0;
    let totalOnlineUsers = 0;
    const nodeStatusLines: string[] = [];
    const nodeLatencyLines: string[] = [];
    const nodeCpuLines: string[] = [];
    const nodeMemLines: string[] = [];

    for (const srv of servers) {
        const item = snapshotById.get(srv.id);
        const online = item?.online === true;
        if (online) onlineCount += 1;
        const health = String(item?.health || (srv.maintenanceMode ? 'maintenance' : 'unknown'));
        const env = String((srv as any).environment || 'production');
        const baseLabels = {
            server_id: srv.id,
            server_name: srv.name || srv.id,
        };
        nodeStatusLines.push(`nms_node_status${formatLabels({ ...baseLabels, health, environment: env })} ${online ? 1 : 0}`);

        const latency = Number(item?.latencyMs);
        if (Number.isFinite(latency) && latency >= 0) {
            nodeLatencyLines.push(`nms_node_latency_ms${formatLabels(baseLabels)} ${Math.round(latency)}`);
        }
        const cpu = Number(item?.status?.cpu);
        if (Number.isFinite(cpu) && cpu >= 0) {
            nodeCpuLines.push(`nms_node_cpu_percent${formatLabels(baseLabels)} ${Number(cpu.toFixed(2))}`);
        }
        const memTotal = Number(item?.status?.mem?.total || 0);
        const memCurrent = Number(item?.status?.mem?.current || 0);
        if (memTotal > 0 && memCurrent >= 0) {
            nodeMemLines.push(`nms_node_memory_percent${formatLabels(baseLabels)} ${Number(((memCurrent / memTotal) * 100).toFixed(2))}`);
        }
        const nodeOnlineUsers = Number(item?.onlineCount || 0);
        if (Number.isFinite(nodeOnlineUsers) && nodeOnlineUsers > 0) {
            totalOnlineUsers += nodeOnlineUsers;
        }
    }

    lines.push('# HELP nms_nodes_total Total configured nodes.');
    lines.push('# TYPE nms_nodes_total gauge');
    lines.push(`nms_nodes_total ${servers.length}`);

    lines.push('# HELP nms_nodes_online Number of currently reachable online nodes.');
    lines.push('# TYPE nms_nodes_online gauge');
    lines.push(`nms_nodes_online ${onlineCount}`);

    if (nodeStatusLines.length > 0) {
        lines.push('# HELP nms_node_status Online status of each node (1=online, 0=offline).');
        lines.push('# TYPE nms_node_status gauge');
        lines.push(...nodeStatusLines);
    }
    if (nodeLatencyLines.length > 0) {
        lines.push('# HELP nms_node_latency_ms Probe latency to node in milliseconds.');
        lines.push('# TYPE nms_node_latency_ms gauge');
        lines.push(...nodeLatencyLines);
    }
    if (nodeCpuLines.length > 0) {
        lines.push('# HELP nms_node_cpu_percent Reported CPU usage percentage of node.');
        lines.push('# TYPE nms_node_cpu_percent gauge');
        lines.push(...nodeCpuLines);
    }
    if (nodeMemLines.length > 0) {
        lines.push('# HELP nms_node_memory_percent Reported memory usage percentage of node.');
        lines.push('# TYPE nms_node_memory_percent gauge');
        lines.push(...nodeMemLines);
    }

    // Users & traffic metrics
    const enabledUsers = users.filter((u: any) => u?.enabled !== false).length;
    lines.push('# HELP nms_users_total Total user accounts.');
    lines.push('# TYPE nms_users_total gauge');
    lines.push(`nms_users_total ${users.length}`);

    lines.push('# HELP nms_users_enabled Total enabled user accounts.');
    lines.push('# TYPE nms_users_enabled gauge');
    lines.push(`nms_users_enabled ${enabledUsers}`);

    lines.push('# HELP nms_users_online Estimated active online client sessions across nodes.');
    lines.push('# TYPE nms_users_online gauge');
    lines.push(`nms_users_online ${totalOnlineUsers}`);

    const registeredTotals = (trafficStatsStore as any)?.meta?.registeredTotals || {};
    const totalTrafficBytes = Number(registeredTotals.totalBytes || 0);
    lines.push('# HELP nms_traffic_total_bytes Aggregate recorded traffic bytes across registered users.');
    lines.push('# TYPE nms_traffic_total_bytes gauge');
    lines.push(`nms_traffic_total_bytes ${Number.isFinite(totalTrafficBytes) && totalTrafficBytes >= 0 ? Math.floor(totalTrafficBytes) : 0}`);

    // Failover metrics
    const failoverStatus = inboundPortProbeService.getStatus();
    lines.push('# HELP nms_failover_excluded_inbounds Number of inbounds currently excluded from subscriptions by port failover.');
    lines.push('# TYPE nms_failover_excluded_inbounds gauge');
    lines.push(`nms_failover_excluded_inbounds ${Number(failoverStatus?.summary?.excludedInbounds || 0)}`);

    lines.push('# HELP nms_failover_circuit_breaker_open Whether global failover circuit breaker is currently open (1=open, 0=closed).');
    lines.push('# TYPE nms_failover_circuit_breaker_open gauge');
    lines.push(`nms_failover_circuit_breaker_open ${failoverStatus?.summary?.circuitBreakerOpen ? 1 : 0}`);

    // Task queue depth
    const allTasks = taskQueue.list({ limit: 1000 });
    const statusCounts: Record<string, number> = {
        [TASK_STATUS.PENDING]: 0,
        [TASK_STATUS.RUNNING]: 0,
        [TASK_STATUS.COMPLETED]: 0,
        [TASK_STATUS.FAILED]: 0,
        [TASK_STATUS.CANCELLED]: 0,
    };
    for (const task of allTasks) {
        const key = String(task?.status || 'unknown');
        statusCounts[key] = (statusCounts[key] || 0) + 1;
    }
    lines.push('# HELP nms_tasks_total Number of background tasks grouped by status.');
    lines.push('# TYPE nms_tasks_total gauge');
    for (const [status, count] of Object.entries(statusCounts)) {
        lines.push(`nms_tasks_total${formatLabels({ status })} ${count}`);
    }

    return `${lines.join('\n')}\n`;
}
