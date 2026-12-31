import React from 'react';
import { useOptionalI18n } from '../../contexts/LanguageContext';

function isEnglishDocument(): boolean {
    if (typeof document === 'undefined') return false;
    return String(document.documentElement?.lang || '').toLowerCase().startsWith('en');
}

export interface ModalDirtyBadgeProps {
    show?: boolean;
    label?: string;
    className?: string;
}

export default function ModalDirtyBadge({ show = true, label, className = '' }: ModalDirtyBadgeProps) {
    const i18n = useOptionalI18n();
    if (!show) return null;
    const isEn = i18n ? i18n.locale === 'en-US' : isEnglishDocument();
    const text = label || (isEn ? 'Unsaved changes' : '未保存更改');
    return (
        <span className={`modal-dirty-badge${className ? ` ${className}` : ''}`} role="status">
            {text}
        </span>
    );
}
