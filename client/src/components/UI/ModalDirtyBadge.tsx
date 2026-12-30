import React from 'react';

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
    if (!show) return null;
    const text = label || (isEnglishDocument() ? 'Unsaved changes' : '未保存更改');
    return (
        <span className={`modal-dirty-badge${className ? ` ${className}` : ''}`} role="status">
            {text}
        </span>
    );
}
