import React, { useEffect, useMemo, useRef, useState } from 'react';
import { HiOutlineXMark, HiOutlineCheckCircle, HiOutlineCloudArrowUp } from 'react-icons/hi2';

function tryFormat(value) {
    if (value === null || value === undefined) return '';
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

export interface XrayJsonEditorProps {
    locale?: string;
    label?: React.ReactNode;
    description?: string;
    initialValue?: any;
    expectArray?: boolean;
    allowNull?: boolean;
    onSave?: (parsed: any) => Promise<any> | void;
    saving?: boolean;
    hint?: string;
    onChangeText?: (text: string) => void;
    onDirtyChange?: (dirty: boolean) => void;
}

export default function XrayJsonEditor({
    locale = 'zh-CN',
    label,
    description = '',
    initialValue,
    expectArray = false,
    allowNull = false,
    onSave,
    saving = false,
    hint = '',
    onChangeText,
    onDirtyChange,
}: XrayJsonEditorProps) {
    const initialText = useMemo(() => tryFormat(initialValue), [initialValue]);
    const [text, setText] = useState(initialText);
    const [error, setError] = useState('');
    const onChangeTextRef = useRef(onChangeText);
    onChangeTextRef.current = onChangeText;

    useEffect(() => {
        setText(initialText);
        setError('');
        onChangeTextRef.current?.(initialText);
    }, [initialText]);

    const dirty = text !== initialText;
    const onDirtyChangeRef = useRef(onDirtyChange);
    onDirtyChangeRef.current = onDirtyChange;
    useEffect(() => {
        onDirtyChangeRef.current?.(dirty);
    }, [dirty]);
    useEffect(() => () => {
        onDirtyChangeRef.current?.(false);
    }, []);
    const hasLabel = typeof label === 'string' ? label.trim().length > 0 : Boolean(label);

    const handleSubmit = () => {
        let parsed;
        const trimmed = text.trim();
        if (trimmed === '' || trimmed === 'null') {
            if (!allowNull) {
                setError(locale === 'en-US' ? 'Empty value is not allowed.' : '此区段不允许为空。');
                return;
            }
            parsed = null;
        } else {
            try {
                parsed = JSON.parse(trimmed);
            } catch (err) {
                setError(locale === 'en-US' ? `Invalid JSON: ${err.message}` : `JSON 无效：${err.message}`);
                return;
            }
            if (expectArray && !Array.isArray(parsed)) {
                setError(locale === 'en-US' ? 'Expected a JSON array.' : '需要 JSON 数组。');
                return;
            }
            if (!expectArray && parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
                setError(locale === 'en-US' ? 'Expected a JSON object.' : '需要 JSON 对象。');
                return;
            }
        }
        setError('');
        onSave?.(parsed);
    };

    const handleReset = () => {
        setText(initialText);
        setError('');
        onChangeTextRef.current?.(initialText);
    };

    return (
        <div className="xray-json-editor">
            <div className="flex items-start justify-between flex-wrap gap-3">
                <div>
                    {hasLabel ? <h3 className="text-base font-bold text-primary">{label}</h3> : null}
                    {description ? (
                        <p className="text-sm text-secondary mt-1">{description}</p>
                    ) : null}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                    {dirty ? (
                        <button type="button" className="btn btn-secondary btn-sm flex items-center gap-1" onClick={handleReset}>
                            <HiOutlineXMark /> {locale === 'en-US' ? 'Reset' : '撤销'}
                        </button>
                    ) : null}
                    <button
                        type="button"
                        className="btn btn-primary btn-sm flex items-center gap-1"
                        onClick={handleSubmit}
                        disabled={saving || !dirty}
                    >
                        <HiOutlineCloudArrowUp /> {locale === 'en-US' ? 'Save' : '保存'}
                    </button>
                </div>
            </div>

            {hint ? (
                <div className="text-xs text-tertiary">{hint}</div>
            ) : null}

            <textarea name="xrayJsonEditorField"
                className="form-textarea font-mono text-sm w-full"
                rows={20}
                spellCheck={false}
                aria-label={typeof label === 'string' && label.trim()
                    ? label
                    : (locale === 'en-US' ? 'Xray JSON configuration' : 'Xray JSON 配置')}
                value={text}
                onChange={(e) => {
                    setText(e.target.value);
                    if (error) setError('');
                    onChangeTextRef.current?.(e.target.value);
                }}
            />

            {error ? (
                <div className="text-sm text-danger" role="alert">{error}</div>
            ) : (
                dirty ? (
                    <div className="text-xs text-warning">
                        {locale === 'en-US' ? 'Unsaved changes' : '存在未保存的修改'}
                    </div>
                ) : (
                    <div className="text-xs text-success flex items-center gap-1">
                        <HiOutlineCheckCircle /> {locale === 'en-US' ? 'In sync with the node' : '与节点一致'}
                    </div>
                )
            )}
        </div>
    );
}
