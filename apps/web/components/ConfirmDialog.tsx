'use client';

import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useBodyScrollLock } from '../lib/use-body-scroll-lock';
import { useDialogFocusTrap } from '../lib/use-dialog-focus-trap';
import { Button } from './ui';

/**
 * The one confirmation pop-up for every cancellation in apps/web (MDF sprint,
 * "every cancellation anywhere asks for confirmation first" — platform-wide,
 * not just Real Estate viewing requests).
 *
 * Before this, cancel entry points were inconsistent and several had no
 * confirmation at all: `window.confirm()` (orders), `window.prompt()` with no
 * separate confirm step (shipments), or nothing (viewing requests, interview
 * cancellation). This component is the one replacement for all of them —
 * reuse it rather than writing another inline "are you sure" panel.
 *
 * Accessibility, reusing the exact mechanism `FullScreenMapModal` and
 * `EnlargeableImage` already use (BMPL-208): `useDialogFocusTrap` traps Tab,
 * marks everything outside `inert`, and returns focus to the opener on
 * close; `useBodyScrollLock` is the shared reference-counted scroll lock.
 * Initial focus lands on the dialog container itself (`tabIndex={-1}`), not
 * a specific button — deliberately, so this component never needs `ref`
 * forwarding through the shared `Button`. Escape and a backdrop click both
 * dismiss (same outcome as the "keep it" button) and are disabled while
 * `busy`, so a request in flight can't be abandoned by the UI mid-call and
 * can't be fired twice.
 *
 * `role="alertdialog"`, not `role="dialog"`: this interrupts the user to
 * confirm a specific action, which is exactly what alertdialog is for.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Keep it',
  destructive = true,
  busy,
  error,
  onConfirm,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  /** States plainly what is being cancelled and any consequence that already applies — never an invented fee or policy. */
  description: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  /** True while the confirm request is in flight. Disables both buttons and Escape/backdrop-dismiss. */
  busy: boolean;
  error?: string | null;
  onConfirm: () => void;
  onClose: () => void;
  /** Optional extra content above the buttons, e.g. a reason field. */
  children?: React.ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useDialogFocusTrap({ open, containerRef, initialFocusRef: containerRef });
  useBodyScrollLock(open);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy) onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      data-theme="light"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={containerRef}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="bmpl-confirm-dialog-title"
        aria-describedby="bmpl-confirm-dialog-description"
        className="w-full max-w-md rounded-bmpl-xl border border-slate-200 bg-white p-5 shadow-bmpl-lg focus:outline-none"
      >
        <h2 id="bmpl-confirm-dialog-title" className="text-base font-semibold text-belize-navy">
          {title}
        </h2>
        <div id="bmpl-confirm-dialog-description" className="mt-2 text-sm text-slate-600">
          {description}
        </div>
        {children && <div className="mt-3">{children}</div>}
        {error && (
          <p role="alert" className="mt-3 text-sm font-medium text-red-600">
            {error}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onClose} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={destructive ? 'destructive' : 'primary'}
            onClick={() => {
              if (!busy) onConfirm();
            }}
            disabled={busy}
          >
            {busy ? 'Working…' : confirmLabel}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
