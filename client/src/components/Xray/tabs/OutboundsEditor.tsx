import React from 'react';
import XrayJsonEditor from '../XrayJsonEditor';

export default function OutboundsEditor({ locale = 'zh-CN', value, onSave, saving = false, onDirtyChange }: { locale?: string; value?: any; onSave?: (parsed: any) => void; saving?: boolean; onDirtyChange?: (dirty: boolean) => void }) {
    return (
        <XrayJsonEditor
            locale={locale}
            label={locale === 'en-US' ? 'Outbounds' : '出站'}
            description={
                locale === 'en-US'
                    ? 'Submit the full outbounds array (Xray-core v26.12+). Supports flat trojan/shadowsocks server settings, settings.multiplex, openvpn, freedom (finalRules delay/logLevel, ipsBlocked), blackhole, wireguard (WARP), vless, vmess, hysteria2, masque, dns, and finalmask (turn / proxy-protocol / xmc).'
                    : '提交完整的 outbounds 数组（适配 Xray-core v26.12+）。支持扁平化 trojan / shadowsocks 出站、settings.multiplex、openvpn、freedom（含 finalRules delay / logLevel、ipsBlocked）、blackhole、wireguard (WARP)、vless、vmess、hysteria2、masque、dns 与 finalmask（turn / proxy-protocol / xmc）。'
            }
            initialValue={value}
            expectArray
            onSave={onSave}
            onDirtyChange={onDirtyChange}
            saving={saving}
            hint={
                locale === 'en-US'
                    ? 'Each entry must have a unique tag and a protocol field.'
                    : '每条 outbound 必须有唯一的 tag 和 protocol 字段。'
            }
        />
    );
}
