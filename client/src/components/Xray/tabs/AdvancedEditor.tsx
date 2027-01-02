import React from 'react';
import XrayJsonEditor from '../XrayJsonEditor';

export default function AdvancedEditor({ locale = 'zh-CN', value, onSave, saving = false, onDirtyChange }: { locale?: string; value?: any; onSave?: (parsed: any) => void; saving?: boolean; onDirtyChange?: (dirty: boolean) => void }) {
    return (
        <XrayJsonEditor
            locale={locale}
            label={locale === 'en-US' ? 'Advanced Xray Template' : '高级 Xray 完整配置模板'}
            description={
                locale === 'en-US'
                    ? 'Edit the full Xray template JSON. Review carefully before saving.'
                    : '更新完整 Xray 配置模板 JSON，请谨慎保存。'
            }
            initialValue={value}
            onSave={onSave}
            onDirtyChange={onDirtyChange}
            saving={saving}
            hint={
                locale === 'en-US'
                    ? 'Schema: { log?, api?, dns?, routing?, policy?, outbounds: [...], inbounds: [...] }'
                    : '结构: { log?, api?, dns?, routing?, policy?, outbounds: [...], inbounds: [...] }'
            }
        />
    );
}
