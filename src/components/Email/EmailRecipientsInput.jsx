import React, { useState, useMemo, useRef, useEffect } from 'react';
import { X, Plus, Users, Mail } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { splitRecipientTokens, isValidClientEmail, sortContactsByPriority } from '../../utils/emailSettingsUtils';

/**
 * Campo interactivo multi-destinatario con chips/etiquetas, pegado masivo desde Excel/Outlook
 * y autocompletado de contactos frecuentes y usuarios del sistema.
 */
const EmailRecipientsInput = ({
  id,
  label,
  required = false,
  value = '',
  onChange,
  onPendingChange,
  placeholder = 'Escribe uno o varios correos y presiona Enter o coma...',
  contacts = [],
  disabled = false
}) => {
  const [draft, setDraft] = useState('');
  const [isFocused, setIsFocused] = useState(false);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const containerRef = useRef(null);
  const inputRef = useRef(null);
  const internalEditRef = useRef(false);

  const recipients = useMemo(() => splitRecipientTokens(value).validEmails, [value]);

  const updateDraft = (nextVal) => {
    setDraft(nextVal);
    onPendingChange?.(nextVal);
  };

  // Limpiar borrador únicamente cuando el modal se reinicia externamente (no al quitar el último chip mientras se escribe)
  useEffect(() => {
    if (internalEditRef.current) {
      internalEditRef.current = false;
      return;
    }
    if (!value) {
      setDraft('');
      onPendingChange?.('');
    }
  }, [value, onPendingChange]);

  useEffect(() => {
    const handleOutside = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const emitList = (nextEmails) => {
    internalEditRef.current = true;
    onChange?.(nextEmails.join(', '));
  };

  const commitRawText = (rawText, { silentInvalid = false } = {}) => {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) return true;

    const { validEmails, invalidTokens } = splitRecipientTokens(trimmed);
    if (validEmails.length > 0) {
      const seen = new Set(recipients.map((r) => r.toLowerCase()));
      const merged = [...recipients];
      for (const addr of validEmails) {
        const lower = addr.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          merged.push(addr);
        }
      }
      emitList(merged);
    }

    if (invalidTokens.length > 0) {
      if (!silentInvalid) {
        toast.error(`Correo inválido: ${invalidTokens[0]}`);
      }
      updateDraft(invalidTokens.join(', '));
      return false;
    }

    updateDraft('');
    return true;
  };

  const removeRecipient = (targetAddr) => {
    if (disabled) return;
    const next = recipients.filter((r) => r.toLowerCase() !== targetAddr.toLowerCase());
    emitList(next);
  };

  const handleKeyDown = (e) => {
    if (disabled) return;
    if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
      if (draft.trim()) {
        e.preventDefault();
        commitRawText(draft);
      } else if (e.key === ',' || e.key === ';') {
        e.preventDefault();
      }
      return;
    }
    if (e.key === 'Tab' && draft.trim()) {
      const { validEmails, invalidTokens } = splitRecipientTokens(draft);
      if (validEmails.length > 0 && invalidTokens.length === 0) {
        e.preventDefault();
        commitRawText(draft);
      }
      return;
    }
    if (e.key === ' ' && isValidClientEmail(draft.trim())) {
      e.preventDefault();
      commitRawText(draft);
      return;
    }
    if (e.key === 'Backspace' && !draft && recipients.length > 0) {
      e.preventDefault();
      emitList(recipients.slice(0, -1));
    }
  };

  const handlePaste = (e) => {
    if (disabled) return;
    const pasted = e.clipboardData?.getData('text/plain') || '';
    if (!pasted) return;
    if (/[,;\r\n<>]/.test(pasted) || (/\s/.test(pasted.trim()) && pasted.includes('@'))) {
      e.preventDefault();
      commitRawText(pasted);
    }
  };

  const handleBlur = () => {
    setIsFocused(false);
    if (draft.trim()) {
      commitRawText(draft, { silentInvalid: true });
    }
  };

  const availableContacts = useMemo(() => {
    const existingSet = new Set(recipients.map((r) => r.toLowerCase()));
    const q = draft.trim().toLowerCase();
    const filtered = (Array.isArray(contacts) ? contacts : [])
      .filter((c) => c?.email && !existingSet.has(String(c.email).toLowerCase()))
      .filter((c) => {
        if (!q) return true;
        return (
          String(c.name || '').toLowerCase().includes(q) ||
          String(c.email || '').toLowerCase().includes(q) ||
          String(c.category || '').toLowerCase().includes(q)
        );
      });
    return sortContactsByPriority(filtered).slice(0, 15);
  }, [contacts, recipients, draft]);

  const contactNameMap = useMemo(() => {
    const map = new Map();
    (Array.isArray(contacts) ? contacts : []).forEach((c) => {
      if (c?.email && c?.name && c.name.toLowerCase() !== c.email.toLowerCase()) {
        map.set(c.email.toLowerCase(), c.name);
      }
    });
    return map;
  }, [contacts]);

  return (
    <div ref={containerRef} className="form-group" style={{ marginBottom: 0, position: 'relative' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', marginBottom: '0.32rem', flexWrap: 'wrap' }}>
        <label className="form-label" htmlFor={id} style={{ marginBottom: 0 }}>
          {label} {required ? '*' : ''}
        </label>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
          {recipients.length > 0 && (
            <span style={{ fontSize: '0.71rem', color: 'var(--color-text-light)', fontWeight: 600 }}>
              {recipients.length} {recipients.length === 1 ? 'correo' : 'correos'}
            </span>
          )}
          {contacts.length > 0 && !disabled && (
            <button
              type="button"
              onClick={() => {
                setShowSuggestions((prev) => !prev);
                inputRef.current?.focus();
              }}
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--color-primary)',
                fontSize: '0.72rem',
                fontWeight: 600,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.22rem',
                padding: '0.1rem 0.25rem'
              }}
              title="Seleccionar varios destinatarios desde contactos o usuarios"
            >
              <Users size={12} /> Contactos ({contacts.length})
            </button>
          )}
          {recipients.length > 1 && !disabled && (
            <button
              type="button"
              onClick={() => { emitList([]); updateDraft(''); }}
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--color-danger)',
                fontSize: '0.71rem',
                cursor: 'pointer',
                padding: '0.1rem 0.2rem'
              }}
            >
              Limpiar
            </button>
          )}
        </div>
      </div>

      <div
        onClick={() => { if (!disabled) inputRef.current?.focus(); }}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '0.35rem',
          padding: '0.4rem 0.55rem',
          minHeight: '40px',
          borderRadius: 'var(--radius)',
          border: `1px solid ${isFocused ? 'var(--color-primary)' : 'var(--color-border)'}`,
          backgroundColor: 'var(--color-bg)',
          cursor: disabled ? 'not-allowed' : 'text',
          transition: 'border-color 0.15s ease, box-shadow 0.15s ease',
          boxShadow: isFocused ? '0 0 0 2px rgba(var(--color-primary-rgb, 0, 103, 192), 0.16)' : 'none'
        }}
      >
        {recipients.map((addr) => {
          const displayLabel = contactNameMap.get(addr.toLowerCase());
          return (
            <span
              key={addr}
              title={displayLabel ? `${displayLabel} <${addr}>` : addr}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.3rem',
                padding: '0.18rem 0.45rem 0.18rem 0.55rem',
                borderRadius: '999px',
                fontSize: '0.76rem',
                fontWeight: 600,
                backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.14)',
                color: 'var(--color-text)',
                border: '1px solid rgba(var(--color-primary-rgb, 0, 103, 192), 0.32)',
                maxWidth: '100%'
              }}
            >
              <Mail size={11} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {displayLabel ? `${displayLabel} (${addr})` : addr}
              </span>
              {!disabled && (
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); removeRecipient(addr); }}
                  aria-label={`Quitar ${addr}`}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'none',
                    border: 'none',
                    color: 'var(--color-text-light)',
                    cursor: 'pointer',
                    padding: '1px',
                    borderRadius: '50%'
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </span>
          );
        })}

        <input
          ref={inputRef}
          id={id}
          type="text"
          value={draft}
          disabled={disabled}
          onFocus={() => {
            setIsFocused(true);
            if (contacts.length > 0) setShowSuggestions(true);
          }}
          onBlur={handleBlur}
          onChange={(e) => {
            updateDraft(e.target.value);
            setShowSuggestions(true);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={recipients.length === 0 ? placeholder : 'Agregar otro correo...'}
          style={{
            flex: '1 1 170px',
            minWidth: '130px',
            border: 'none',
            outline: 'none',
            background: 'transparent',
            color: 'var(--color-text)',
            fontSize: '0.84rem',
            padding: '0.18rem 0.2rem'
          }}
        />

        {draft.trim() && !disabled && (
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => commitRawText(draft)}
            className="btn btn-primary"
            title="Agregar destinatario"
            style={{ padding: '0.18rem 0.48rem', fontSize: '0.72rem', minHeight: '24px' }}
          >
            <Plus size={12} /> Agregar
          </button>
        )}
      </div>

      {showSuggestions && availableContacts.length > 0 && !disabled && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: '100%',
            marginTop: '4px',
            zIndex: 45,
            backgroundColor: 'var(--color-card)',
            border: '1px solid var(--color-border)',
            borderRadius: 'var(--radius)',
            boxShadow: 'var(--shadow-lg)',
            maxHeight: '210px',
            overflowY: 'auto',
            padding: '0.25rem'
          }}
        >
          {availableContacts.map((c) => (
            <button
              key={`${c.id || c.email}-${c.email}`}
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                commitRawText(c.email);
                inputRef.current?.focus();
              }}
              style={{
                width: '100%',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '0.5rem',
                padding: '0.42rem 0.6rem',
                border: 'none',
                borderRadius: '6px',
                background: 'transparent',
                color: 'var(--color-text)',
                cursor: 'pointer',
                textAlign: 'left',
                fontSize: '0.8rem'
              }}
              className="mov-popover-item"
            >
              <div style={{ minWidth: 0, overflow: 'hidden' }}>
                <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {c.name && c.name !== c.email ? c.name : c.email}
                </div>
                {c.name && c.name !== c.email && (
                  <div style={{ fontSize: '0.72rem', color: 'var(--color-text-light)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {c.email}
                  </div>
                )}
              </div>
              {c.category && (
                <span className="badge badge-gray" style={{ fontSize: '0.65rem', flexShrink: 0 }}>
                  {c.category}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export default EmailRecipientsInput;
