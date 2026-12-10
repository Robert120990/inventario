import React, { useEffect, useState, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, HelpCircle, X } from 'lucide-react';

let listener = null;
const pendingQueue = [];
let activeRequest = null;

const notifyListener = () => {
  if (typeof listener === 'function') {
    listener(activeRequest);
  }
};

const flushNextRequest = () => {
  if (!activeRequest && pendingQueue.length > 0) {
    activeRequest = pendingQueue.shift();
    notifyListener();
  }
};

/**
 * Abre un diálogo modal de confirmación estilo Fluent/Mica y devuelve Promise<boolean>.
 */
export const confirmAction = ({
  title = 'Confirmar acción',
  message = '¿Deseas continuar con esta operación?',
  confirmLabel = 'Confirmar',
  cancelLabel = 'Cancelar',
  variant = 'danger'
} = {}) => {
  if (typeof window === 'undefined' || typeof listener !== 'function') {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      return Promise.resolve(window.confirm(message));
    }
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    pendingQueue.push({
      title,
      message,
      confirmLabel,
      cancelLabel,
      variant,
      resolve
    });
    flushNextRequest();
  });
};

export const ConfirmDialogHost = () => {
  const [request, setRequest] = useState(activeRequest);
  const dialogRef = useRef(null);
  const cancelBtnRef = useRef(null);
  const confirmBtnRef = useRef(null);
  const previousFocusRef = useRef(null);

  useEffect(() => {
    listener = (nextReq) => {
      setRequest(nextReq);
    };
    flushNextRequest();
    return () => {
      listener = null;
    };
  }, []);

  const restoreFocus = useCallback(() => {
    const prevEl = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prevEl && typeof prevEl.focus === 'function' && document.contains(prevEl)) {
      try {
        prevEl.focus();
      } catch {
        // Ignorar si el elemento ya no es enfocable
      }
    }
  }, []);

  const finish = useCallback((accepted) => {
    if (!activeRequest) return;
    const current = activeRequest;
    activeRequest = null;
    setRequest(null);
    if (pendingQueue.length === 0) {
      restoreFocus();
    }
    current.resolve(Boolean(accepted));
    flushNextRequest();
  }, [restoreFocus]);

  useEffect(() => {
    if (!request) return undefined;

    if (!previousFocusRef.current && typeof document !== 'undefined') {
      previousFocusRef.current = document.activeElement;
    }

    const isDangerReq = request.variant !== 'primary';
    const targetBtn = isDangerReq ? cancelBtnRef.current : confirmBtnRef.current;
    if (targetBtn && typeof targetBtn.focus === 'function') {
      targetBtn.focus();
    }

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        finish(false);
        return;
      }

      if (e.key === 'Tab' && dialogRef.current) {
        const focusable = Array.from(
          dialogRef.current.querySelectorAll(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !dialogRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !dialogRef.current.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [request, finish]);

  if (!request || typeof document === 'undefined') return null;

  const isDanger = request.variant !== 'primary';

  return createPortal(
    <div
      className="modal-overlay confirm-dialog-overlay"
      onClick={() => finish(false)}
      style={{ zIndex: 1500, padding: '1rem' }}
    >
      <div
        ref={dialogRef}
        className="modal-content confirm-dialog-content"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-message"
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: '460px',
          width: '100%',
          padding: 0,
          overflow: 'hidden',
          backgroundColor: 'var(--color-card)',
          borderRadius: 'var(--radius-xl)',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.4), 0 0 0 1px var(--color-border)'
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: '1.1rem 1.35rem',
            borderBottom: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            background: 'linear-gradient(180deg, var(--color-surface) 0%, var(--color-card) 100%)'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <div
              style={{
                width: '38px',
                height: '38px',
                borderRadius: '10px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
                backgroundColor: isDanger ? 'var(--color-danger-bg)' : 'rgba(0, 103, 192, 0.12)',
                color: isDanger ? 'var(--color-danger)' : 'var(--color-primary)'
              }}
            >
              {isDanger ? <AlertTriangle size={20} /> : <HelpCircle size={20} />}
            </div>
            <h3
              id="confirm-dialog-title"
              style={{
                margin: 0,
                fontSize: '1.05rem',
                fontWeight: 700,
                fontFamily: 'var(--font-headline)',
                color: 'var(--color-text)'
              }}
            >
              {request.title}
            </h3>
          </div>

          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => finish(false)}
            aria-label="Cerrar confirmación"
            style={{
              width: '36px',
              height: '36px',
              padding: 0,
              borderRadius: '50%',
              border: '1px solid var(--color-border)',
              flexShrink: 0
            }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div
          id="confirm-dialog-message"
          style={{
            padding: '1.15rem 1.35rem',
            fontSize: '0.9rem',
            lineHeight: 1.55,
            color: 'var(--color-text-light)',
            whiteSpace: 'pre-line'
          }}
        >
          {request.message}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '0.9rem 1.35rem',
            borderTop: '1px solid var(--color-border)',
            backgroundColor: 'var(--color-surface)',
            display: 'flex',
            justifyContent: 'flex-end',
            gap: '0.6rem',
            flexWrap: 'wrap'
          }}
        >
          <button
            ref={cancelBtnRef}
            type="button"
            className="btn btn-outline"
            onClick={() => finish(false)}
            autoFocus={isDanger}
          >
            {request.cancelLabel}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            className={`btn ${isDanger ? 'btn-danger' : 'btn-primary'}`}
            onClick={() => finish(true)}
            autoFocus={!isDanger}
          >
            {request.confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};

export default ConfirmDialogHost;
