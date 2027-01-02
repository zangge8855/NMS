import serverStore from '../../store/serverStore.js';
import { getCachedClusterStatusSnapshot, MAINTENANCE, UNREACHABLE } from '../serverStatusService.js';

export interface EndUserNodeHealthItem {
    label: string;
    countryCode: string;
    status: 'online' | 'maintenance' | 'offline';
}

/**
 * Builds a strictly sanitized, read-only node availability list for end users.
 * Never exposes raw IP, port, domain, URL, or panelType.
 */
export function buildSanitizedNodeHealthList(policy: any, serverId = ''): EndUserNodeHealthItem[] {
    const clusterStatusItems = getCachedClusterStatusSnapshot()?.items || [];
    const liveHealthById = new Map<string, string>(
        clusterStatusItems.map((item: any) => [String(item?.serverId || ''), String(item?.health || '').toLowerCase()])
    );
    const blockedServerIds = new Set<string>(Array.isArray(policy?.blockedServerIds) ? policy.blockedServerIds.map(String) : []);
    const allowedServerIds = new Set<string>(Array.isArray(policy?.allowedServerIds) ? policy.allowedServerIds.map(String) : []);
    return serverStore.getAll()
        .filter((srv: any) => {
            if (serverId && String(srv.id) !== serverId) return false;
            if (policy?.serverScopeMode === 'none') return false;
            if (blockedServerIds.has(String(srv.id))) return false;
            if (policy?.serverScopeMode === 'selected') return allowedServerIds.has(String(srv.id));
            return true;
        })
        .map((srv: any) => {
            const staticHealth = String(srv.health || '').toLowerCase();
            const liveHealth = liveHealthById.get(String(srv.id)) || staticHealth;
            const status: 'online' | 'maintenance' | 'offline' = staticHealth === MAINTENANCE
                ? 'maintenance'
                : (liveHealth === UNREACHABLE ? 'offline' : 'online');
            return {
                label: String(srv.name || 'Node').trim(),
                countryCode: String(srv.countryCode || '').trim().toUpperCase(),
                status,
            };
        });
}

export function computeNextTrafficResetAt(trafficResetCycle: string, now: Date = new Date()): string | null {
    if (!trafficResetCycle || trafficResetCycle === 'none') return null;
    if (trafficResetCycle === 'hourly') {
        return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours() + 1, 0, 0, 0)).toISOString();
    }
    if (trafficResetCycle === 'daily') {
        return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0)).toISOString();
    }
    if (trafficResetCycle === 'weekly') {
        const day = now.getUTCDay() || 7;
        const daysUntilMonday = 8 - day;
        return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysUntilMonday, 0, 0, 0, 0)).toISOString();
    }
    if (trafficResetCycle === 'monthly') {
        return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0)).toISOString();
    }
    return null;
}
