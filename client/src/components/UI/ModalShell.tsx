import React, { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useOptionalI18n } from '../../contexts/LanguageContext';
import ModalDirtyBadge from './ModalDirtyBadge';

export { ModalDirtyBadge };

const BODY_MODAL_COUNT_KEY = 'nmsModalOpenCount';
const BODY_MODAL_OVERFLOW_KEY = 'nmsModalOverflow';
const BODY_MODAL_PADDING_KEY = 'nmsModalPaddingRight';
const APP_ROOT_MODAL_INERT_COUNT_KEY = 'nmsModalInertCount';
const MODAL_EXIT_DURATION_MS = 240;
// Stack of currently-open ModalShell instance ids. Only the topmost entry reacts to Escape
// and enforces the focus trap, so stacking a confirm/QR dialog over another modal doesn't
// close them both at once or make the two focus traps fight each other.
let modalInstanceSeq = 0;
const modalStack: number[] = [];

// Lets non-ModalShell overlays (e.g. the enlarged-QR portal) participate in the
// shared modal stack, so the ModalShell beneath them stops treating itself as
// topmost — otherwise one Escape would close both layers at once.
export function acquireModalStackSlot() {
    const id = ++modalInstanceSeq;
    modalStack.push(id);
    let released = false;
    return {
        isTopmost: () => modalStack.length > 0 && modalStack[modalStack.length - 1] === id,
        release: () => {
            if (released) return;
            released = true;
            const idx = modalStack.indexOf(id);
            if (idx !== -1) modalStack.splice(idx, 1);
        },
    };
}

export function hasOpenModal(): boolean {
    return modalStack.length > 0;
}
const FOCUSABLE_SELECTOR = [
    'a[href]',
    'area[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    'iframe',
    'object',
    'embed',
    '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
].join(', ');

function isVisible(element: Element | null): boolean {
    if (!element) return false;
    if (element.hasAttribute('hidden')) return false;
    if (element.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden';
}

function getDialogElement(overlay: HTMLElement | null): HTMLElement | null {
    if (!overlay) return null;
    return overlay.querySelector('[data-modal-root], .modal, [role="dialog"]') || overlay;
}

function getFocusableElements(root: HTMLElement | null): HTMLElement[] {
    if (!root) return [];
    return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
        .filter((element) => isVisible(element));
}

export function lockBodyScroll(): () => void {
    if (typeof document === 'undefined' || !document.body) return () => {};
    const { body } = document;
    const currentCount = Number(body.dataset[BODY_MODAL_COUNT_KEY] || '0');

    if (currentCount === 0) {
        body.dataset[BODY_MODAL_OVERFLOW_KEY] = body.style.overflow || '';
        body.dataset[BODY_MODAL_PADDING_KEY] = body.style.paddingRight || '';

        const scrollbarWidth = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
        const computedPaddingRight = Number.parseFloat(window.getComputedStyle(body).paddingRight || '0') || 0;
        if (scrollbarWidth > 0) {
            body.style.paddingRight = `${computedPaddingRight + scrollbarWidth}px`;
        }

        body.style.overflow = 'hidden';
    }

    body.dataset[BODY_MODAL_COUNT_KEY] = String(currentCount + 1);

    return () => {
        const nextCount = Math.max(0, Number(body.dataset[BODY_MODAL_COUNT_KEY] || '1') - 1);
        if (nextCount === 0) {
            body.style.overflow = body.dataset[BODY_MODAL_OVERFLOW_KEY] || '';
            body.style.paddingRight = body.dataset[BODY_MODAL_PADDING_KEY] || '';
            
            delete body.dataset[BODY_MODAL_COUNT_KEY];
            delete body.dataset[BODY_MODAL_OVERFLOW_KEY];
            delete body.dataset[BODY_MODAL_PADDING_KEY];
            return;
        }
        body.dataset[BODY_MODAL_COUNT_KEY] = String(nextCount);
    };
}

function getAppRoot(): HTMLElement | null {
    if (typeof document === 'undefined') return null;
    return document.getElementById('root') || document.querySelector('[data-app-root]') || null;
}

export function isolateAppRoot(): () => void {
    const appRoot = getAppRoot();
    if (!appRoot) return () => {};

    const currentCount = Number(appRoot.dataset[APP_ROOT_MODAL_INERT_COUNT_KEY] || '0');
    if (currentCount === 0) {
        appRoot.dataset.nmsModalAriaHidden = appRoot.getAttribute('aria-hidden') || '';
        if (typeof (appRoot as any).inert !== 'undefined' || !('inert' in appRoot)) {
            try {
                (appRoot as any).inert = true;
            } catch {
                // ignore read-only inert mocks
            }
        }
        appRoot.setAttribute('aria-hidden', 'true');
    }
    appRoot.dataset[APP_ROOT_MODAL_INERT_COUNT_KEY] = String(currentCount + 1);

    return () => {
        const nextCount = Math.max(0, Number(appRoot.dataset[APP_ROOT_MODAL_INERT_COUNT_KEY] || '1') - 1);
        if (nextCount === 0) {
            if (typeof (appRoot as any).inert !== 'undefined' || !('inert' in appRoot)) {
                try {
                    (appRoot as any).inert = false;
                } catch {
                    // ignore read-only inert mocks
                }
            }
            const previousAriaHidden = appRoot.dataset.nmsModalAriaHidden || '';
            if (previousAriaHidden) {
                appRoot.setAttribute('aria-hidden', previousAriaHidden);
            } else {
                appRoot.removeAttribute('aria-hidden');
            }
            delete appRoot.dataset[APP_ROOT_MODAL_INERT_COUNT_KEY];
            delete appRoot.dataset.nmsModalAriaHidden;
            return;
        }
        appRoot.dataset[APP_ROOT_MODAL_INERT_COUNT_KEY] = String(nextCount);
    };
}

export interface ModalCloseContextValue {
    isDirty: boolean;
    requestClose: () => void;
}

const ModalCloseContext = createContext<ModalCloseContextValue | null>(null);

export function useModalClose(): ModalCloseContextValue {
    const ctx = useContext(ModalCloseContext);
    return ctx || { isDirty: false, requestClose: () => {} };
}

function isEnglishDocument(): boolean {
    if (typeof document === 'undefined') return false;
    return String(document.documentElement?.lang || '').toLowerCase().startsWith('en');
}

export interface ModalShellProps {
    isOpen: boolean;
    onClose?: () => void;
    children?: ReactNode | ((ctx: ModalCloseContextValue) => ReactNode);
    closeOnOverlayClick?: boolean;
    isDirty?: boolean;
    closeRef?: MutableRefObject<(() => void) | null>;
    dirtyConfirmTitle?: string;
    dirtyConfirmMessage?: string;
    dirtyConfirmDiscardText?: string;
    dirtyConfirmKeepText?: string;
    ariaLabel?: string;
    ariaLabelledBy?: string;
}

export default function ModalShell({
    isOpen,
    onClose,
    children,
    closeOnOverlayClick = true,
    isDirty = false,
    closeRef,
    dirtyConfirmTitle,
    dirtyConfirmMessage,
    dirtyConfirmDiscardText,
    dirtyConfirmKeepText,
    ariaLabel,
    ariaLabelledBy,
}: ModalShellProps) {
    const overlayRef = useRef<HTMLDivElement | null>(null);
    const overlayPressedRef = useRef(false);
    const overlayInteractiveRef = useRef(false);
    const previousFocusRef = useRef<HTMLElement | null>(null);
    const focusRestoredRef = useRef(false);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    const isDirtyRef = useRef(isDirty);
    isDirtyRef.current = isDirty;
    const startSentinelRef = useRef<HTMLDivElement | null>(null);
    const endSentinelRef = useRef<HTMLDivElement | null>(null);
    const instanceIdRef = useRef(0);
    const generatedTitleId = useId();
    const [shouldRender, setShouldRender] = useState(isOpen);
    const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
    const [dirtyNudge, setDirtyNudge] = useState(false);
    const nudgeTimerRef = useRef<number | null>(null);

    const triggerDirtyNudge = useCallback(() => {
        setDirtyNudge(false);
        if (nudgeTimerRef.current !== null) {
            window.clearTimeout(nudgeTimerRef.current);
        }
        window.requestAnimationFrame(() => {
            setDirtyNudge(true);
            nudgeTimerRef.current = window.setTimeout(() => {
                setDirtyNudge(false);
                nudgeTimerRef.current = null;
            }, 380);
        });
    }, []);

    const requestClose = useCallback(() => {
        if (isDirtyRef.current) {
            setDiscardConfirmOpen(true);
            return;
        }
        onCloseRef.current?.();
    }, []);

    useEffect(() => {
        if (!closeRef) return undefined;
        closeRef.current = requestClose;
        return () => {
            if (closeRef.current === requestClose) {
                closeRef.current = null;
            }
        };
    }, [closeRef, requestClose]);

    useEffect(() => {
        if (!isOpen) {
            setDiscardConfirmOpen(false);
            setDirtyNudge(false);
        }
    }, [isOpen]);

    useEffect(() => () => {
        if (nudgeTimerRef.current !== null) {
            window.clearTimeout(nudgeTimerRef.current);
        }
    }, []);

    const restorePreviousFocus = () => {
        if (focusRestoredRef.current) return;
        const target = previousFocusRef.current;
        focusRestoredRef.current = true;
        previousFocusRef.current = null;
        if (target && target.isConnected) {
            target.focus?.({ preventScroll: true });
        }
    };

    // Register/unregister this modal on the shared open-modal stack while it is open.
    useEffect(() => {
        if (!isOpen) return undefined;
        const id = ++modalInstanceSeq;
        instanceIdRef.current = id;
        modalStack.push(id);
        return () => {
            const idx = modalStack.indexOf(id);
            if (idx !== -1) modalStack.splice(idx, 1);
        };
    }, [isOpen]);

    const isTopmostModal = () => modalStack.length === 0
        || modalStack[modalStack.length - 1] === instanceIdRef.current;

    useEffect(() => {
        if (isOpen) {
            setShouldRender(true);
            return undefined;
        }

        if (!shouldRender) return undefined;
        const timeoutId = window.setTimeout(() => {
            restorePreviousFocus();
            setShouldRender(false);
        }, MODAL_EXIT_DURATION_MS);

        return () => window.clearTimeout(timeoutId);
    }, [isOpen, shouldRender]);

    const focusDialogBoundary = (direction: 'start' | 'end') => {
        const dialog = getDialogElement(overlayRef.current);
        if (!dialog) return;
        const focusable = getFocusableElements(dialog);
        if (focusable.length === 0) {
            dialog.focus?.({ preventScroll: true });
            return;
        }
        const target = direction === 'end' ? focusable[focusable.length - 1] : focusable[0];
        target?.focus?.({ preventScroll: true });
    };

    useEffect(() => {
        if (!isOpen) return undefined;
        focusRestoredRef.current = false;
        previousFocusRef.current = document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        const unlockScroll = lockBodyScroll();
        const restoreAppRootIsolation = isolateAppRoot();
        const animationFrame = window.requestAnimationFrame(() => {
            overlayInteractiveRef.current = true;
            const dialog = getDialogElement(overlayRef.current);
            if (!dialog) return;
            if (!dialog.hasAttribute('tabindex')) {
                dialog.setAttribute('tabindex', '-1');
            }
            const focusable = getFocusableElements(dialog);
            const preferred = dialog.querySelector<HTMLElement>('[data-modal-initial-focus]');
            const target = (preferred && isVisible(preferred) ? preferred : focusable[0]) || dialog;
            target.focus?.({ preventScroll: true });
        });
        return () => {
            window.cancelAnimationFrame(animationFrame);
            overlayPressedRef.current = false;
            overlayInteractiveRef.current = false;
            unlockScroll();
            restoreAppRootIsolation();
        };
    }, [isOpen]);

    useEffect(() => {
        if (!isOpen) return undefined;
        const syncDialogAria = () => {
            const dialog = getDialogElement(overlayRef.current);
            if (!dialog) return;
            dialog.setAttribute('role', dialog.getAttribute('role') || 'dialog');
            dialog.setAttribute('aria-modal', 'true');
            if (ariaLabelledBy) {
                dialog.setAttribute('aria-labelledby', ariaLabelledBy);
                dialog.removeAttribute('aria-label');
            } else if (ariaLabel) {
                dialog.setAttribute('aria-label', ariaLabel);
                dialog.removeAttribute('aria-labelledby');
            } else if (!dialog.getAttribute('aria-label') && !dialog.getAttribute('aria-labelledby')) {
                const heading = dialog.querySelector<HTMLElement>('.modal-title, h1, h2, h3');
                if (heading) {
                    const headingId = heading.getAttribute('id') || generatedTitleId;
                    if (!heading.getAttribute('id')) {
                        heading.setAttribute('id', headingId);
                    }
                    dialog.setAttribute('aria-labelledby', headingId);
                }
            }
        };
        syncDialogAria();
        const animationFrame = window.requestAnimationFrame(syncDialogAria);
        return () => window.cancelAnimationFrame(animationFrame);
    }, [ariaLabel, ariaLabelledBy, generatedTitleId, isOpen]);

    // Ensure focus is restored even when callers conditionally unmount ModalShell
    // before isOpen transitions cleanly through the exit timer. Declared after
    // the isolation cleanup so #root is no longer inert when focus returns.
    useEffect(() => () => {
        restorePreviousFocus();
    }, []);

    useEffect(() => {
        if (!isOpen) return undefined;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                // Only the topmost modal should consume Escape, so a stacked dialog closes
                // alone instead of dismissing everything beneath it.
                if (!isTopmostModal()) return;
                event.preventDefault();
                requestClose();
            }
        };
        const handleFocusIn = (event: FocusEvent) => {
            // Defer to the topmost modal's focus trap; otherwise two stacked traps fight
            // over focus.
            if (!isTopmostModal()) return;
            const overlay = overlayRef.current;
            if (!overlay || overlay.contains(event.target as Node)) return;
            focusDialogBoundary('start');
        };
        document.addEventListener('focusin', handleFocusIn);
        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('focusin', handleFocusIn);
            document.removeEventListener('keydown', handleKeyDown);
        };
    }, [isOpen, requestClose]);

    const i18n = useOptionalI18n();
    if (!shouldRender || typeof document === 'undefined') return null;

    const isEn = i18n ? i18n.locale === 'en-US' : isEnglishDocument();
    const resolvedDiscardTitle = dirtyConfirmTitle || (isEn ? 'Discard unsaved changes?' : '放弃未保存的更改？');
    const resolvedDiscardMsg = dirtyConfirmMessage || (isEn
        ? 'Your edits have not been saved yet. Closing now will discard them.'
        : '当前表单有未保存的修改，关闭后这些修改将会丢失。');
    const resolvedKeepText = dirtyConfirmKeepText || (isEn ? 'Keep editing' : '继续编辑');
    const resolvedDiscardText = dirtyConfirmDiscardText || (isEn ? 'Discard changes' : '放弃更改');
    const contextValue: ModalCloseContextValue = { isDirty, requestClose };
    const renderedChildren = typeof children === 'function' ? children(contextValue) : children;

    return (
        <>
            {createPortal(
                <ModalCloseContext.Provider value={contextValue}>
                    <div
                        ref={overlayRef}
                        className={`modal-overlay${dirtyNudge ? ' is-dirty-nudge' : ''}`}
                        data-state={isOpen ? 'open' : 'closed'}
                        data-dirty={isDirty ? 'true' : 'false'}
                        data-dirty-nudge={dirtyNudge ? 'true' : undefined}
                        onTouchMove={(event) => {
                            if (event.target === event.currentTarget) {
                                event.preventDefault();
                            }
                        }}
                        onPointerDown={(event) => {
                            overlayPressedRef.current = event.target === event.currentTarget;
                        }}
                        onClick={(event) => {
                            const clickedOverlay = overlayInteractiveRef.current
                                && overlayPressedRef.current
                                && event.target === event.currentTarget;
                            overlayPressedRef.current = false;
                            if (!clickedOverlay) return;
                            if (isDirty) {
                                triggerDirtyNudge();
                                return;
                            }
                            if (closeOnOverlayClick) {
                                onClose?.();
                            }
                        }}
                    >
                        <div
                            ref={startSentinelRef}
                            className="modal-sentinel"
                            tabIndex={0}
                            aria-hidden="true"
                            onFocus={() => focusDialogBoundary('end')}
                        />
                        {renderedChildren}
                        <div
                            ref={endSentinelRef}
                            className="modal-sentinel"
                            tabIndex={0}
                            aria-hidden="true"
                            onFocus={() => focusDialogBoundary('start')}
                        />
                    </div>
                </ModalCloseContext.Provider>,
                document.body
            )}
            {discardConfirmOpen && (
                <ModalShell
                    isOpen={discardConfirmOpen}
                    onClose={() => setDiscardConfirmOpen(false)}
                    closeOnOverlayClick={true}
                    ariaLabel={resolvedDiscardTitle}
                >
                    <div
                        className="modal confirm-modal modal-discard-confirm"
                        onClick={(event) => event.stopPropagation()}
                    >
                        <div className="modal-header">
                            <h3 className="modal-title">{resolvedDiscardTitle}</h3>
                        </div>
                        <div className="modal-body">
                            <p className="confirm-modal-message">{resolvedDiscardMsg}</p>
                        </div>
                        <div className="modal-footer">
                            <button
                                type="button"
                                className="btn btn-secondary"
                                data-modal-initial-focus=""
                                onClick={() => setDiscardConfirmOpen(false)}
                            >
                                {resolvedKeepText}
                            </button>
                            <button
                                type="button"
                                className="btn btn-danger"
                                onClick={() => {
                                    setDiscardConfirmOpen(false);
                                    onCloseRef.current?.();
                                }}
                            >
                                {resolvedDiscardText}
                            </button>
                        </div>
                    </div>
                </ModalShell>
            )}
        </>
    );
}
