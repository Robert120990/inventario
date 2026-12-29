import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Mail, X } from 'lucide-react';
import EmailSettingsPanel from './EmailSettingsPanel';

const EmailConfigModal = ({ isOpen = true, initialTab = 'account', onClose, onSaved }) => {
  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation?.();
        onClose?.();
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return createPortal(
    <div
      className="modal-overlay"
      data-email-config-modal="true"
      onClick={() => onClose?.()}
      style={{ zIndex: 1350 }}
    >
      <div
        className="modal-content modal-shell-flex"
        role="dialog"
        aria-modal="true"
        aria-labelledby="email-config-modal-title"
        style={{
          maxWidth: '860px',
          width: '96%',
          maxHeight: '92vh',
          padding: 0,
          backgroundColor: 'var(--color-card)',
          borderRadius: 'var(--radius-xl)',
          border: '1px solid var(--color-border)'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="modal-shell-header"
          style={{
            padding: '1rem 1.35rem',
            borderBottom: '1px solid var(--color-border)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.75rem'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', minWidth: 0 }}>
            <div
              style={{
                width: '40px',
                height: '40px',
                borderRadius: 'var(--radius)',
                background: 'var(--color-primary)',
                color: 'var(--color-on-primary, #fff)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0
              }}
            >
              <Mail size={20} />
            </div>
            <div style={{ minWidth: 0 }}>
              <h2 id="email-config-modal-title" style={{ margin: 0, fontSize: '1.08rem', fontWeight: 700 }}>
                Configuración Completa de Correo (IMAP / SMTP)
              </h2>
              <p style={{ margin: 0, fontSize: '0.76rem', color: 'var(--color-text-light)' }}>
                Servidores cifrados (AES-256-GCM), firma enriquecida, plantillas, contactos y políticas globales.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-outline"
            onClick={onClose}
            aria-label="Cerrar configuración de correo"
            style={{ padding: '0.4rem', minWidth: '36px', minHeight: '36px' }}
          >
            <X size={18} />
          </button>
        </div>

        <EmailSettingsPanel
          embedded={false}
          initialTab={initialTab}
          onSaved={onSaved}
          onClose={onClose}
        />
      </div>
    </div>,
    document.body
  );
};

export default EmailConfigModal;
