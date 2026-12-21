import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { TriangleAlert } from "lucide-react";

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn | null>(null);

export function useConfirm(): ConfirmFn {
  const confirm = useContext(ConfirmContext);
  if (!confirm) throw new Error("useConfirm 必须在 ConfirmProvider 内使用");
  return confirm;
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (value: boolean) => void;
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<PendingConfirm | null>(null);

  const confirm = useCallback<ConfirmFn>(
    options =>
      new Promise<boolean>(resolve => {
        setPending(previous => {
          previous?.resolve(false);
          return { ...options, resolve };
        });
      }),
    [],
  );

  const settle = (value: boolean) => {
    pending?.resolve(value);
    setPending(null);
  };

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {pending && <ConfirmDialog options={pending} onSettle={settle} />}
    </ConfirmContext.Provider>
  );
}

function ConfirmDialog({ options, onSettle }: { options: ConfirmOptions; onSettle: (value: boolean) => void }) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const danger = options.danger ?? true;

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    (danger ? cancelRef : confirmRef).current?.focus();
    return () => previousFocus?.focus?.();
  }, [danger]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onSettle(false);
      } else if (event.key === "Tab") {
        // Keep focus cycling between the two dialog buttons.
        const buttons = [cancelRef.current, confirmRef.current].filter((item): item is HTMLButtonElement => Boolean(item));
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        event.preventDefault();
        buttons[(index + (event.shiftKey ? buttons.length - 1 : 1)) % buttons.length]?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onSettle]);

  return createPortal(
    <div className="confirm-backdrop" onMouseDown={() => onSettle(false)}>
      <div
        className="confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby={options.message ? "confirm-message" : undefined}
        data-danger={danger || undefined}
        onMouseDown={event => event.stopPropagation()}
      >
        <div className="confirm-body">
          <span className="confirm-icon" aria-hidden="true">
            <TriangleAlert size={16} />
          </span>
          <div className="confirm-copy">
            <h2 id="confirm-title" className="confirm-title">
              {options.title}
            </h2>
            {options.message && (
              <p id="confirm-message" className="confirm-message">
                {options.message}
              </p>
            )}
          </div>
        </div>
        <footer className="confirm-actions">
          <span className="confirm-hint">
            <kbd>Esc</kbd> 取消
          </span>
          <button type="button" ref={cancelRef} className="btn ghost" onClick={() => onSettle(false)}>
            {options.cancelLabel ?? "取消"}
          </button>
          <button
            type="button"
            ref={confirmRef}
            className={"btn " + (danger ? "danger-solid" : "primary")}
            onClick={() => onSettle(true)}
          >
            {options.confirmLabel ?? "确定"}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
