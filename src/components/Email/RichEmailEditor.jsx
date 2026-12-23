import React, { useState, useEffect, useRef, useCallback } from 'react';
import DOMPurify from 'dompurify';
import {
  Bold, Italic, Underline, List, ListOrdered,
  AlignLeft, AlignCenter, AlignRight, Palette,
  Table2, Image as ImageIcon, Link2, RemoveFormatting,
  FileSpreadsheet, Check, X
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import {
  MAX_INLINE_IMAGE_BYTES,
  escapeHtml,
  buildEditableTableHtml,
  normalizeEmailTableHtml,
  tsvTextToHtmlTable
} from '../../utils/emailHtmlUtils';

const TEXT_COLORS = [
  { label: 'Texto base', value: '#1e293b' },
  { label: 'Negro', value: '#0f172a' },
  { label: 'Gris', value: '#475569' },
  { label: 'Azul', value: '#0067c0' },
  { label: 'Verde', value: '#059669' },
  { label: 'Ámbar', value: '#b45309' },
  { label: 'Rojo', value: '#c42b1c' },
  { label: 'Morado', value: '#7c3aed' }
];

const PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col', 'caption',
    'p', 'div', 'span', 'br', 'strong', 'b', 'em', 'i', 'u', 's',
    'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'pre', 'code', 'hr',
    'a', 'img'
  ],
  ALLOWED_ATTR: [
    'style', 'colspan', 'rowspan', 'align', 'valign', 'width', 'height',
    'border', 'cellpadding', 'cellspacing', 'href', 'target', 'rel', 'src', 'alt'
  ],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|data:image\/(?:png|jpeg|jpg|gif|webp);base64,)/i
};

const sanitizeEditorHtml = (rawHtml) => {
  const purified = DOMPurify.sanitize(String(rawHtml || ''), PURIFY_CONFIG);
  if (typeof document === 'undefined') return purified;

  const wrapper = document.createElement('div');
  wrapper.innerHTML = purified;

  wrapper.querySelectorAll('a').forEach((anchor) => {
    const href = (anchor.getAttribute('href') || '').trim();
    if (!/^(?:https?:|mailto:)/i.test(href)) {
      anchor.removeAttribute('href');
    } else {
      anchor.setAttribute('target', '_blank');
      anchor.setAttribute('rel', 'noopener noreferrer');
    }
  });

  wrapper.querySelectorAll('img').forEach((img) => {
    const src = (img.getAttribute('src') || '').trim();
    const isSafeData = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(src);
    const isSafeHttps = /^https:\/\//i.test(src);
    if (!isSafeData && !isSafeHttps) {
      img.remove();
      return;
    }
    const existingStyle = img.getAttribute('style') || '';
    if (!/max-width/i.test(existingStyle)) {
      img.setAttribute('style', `${existingStyle ? `${existingStyle}; ` : ''}max-width: 100%; height: auto; border-radius: 4px; margin: 4px 0;`);
    }
  });

  return wrapper.innerHTML;
};

const readImageAsDataUrl = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result || ''));
  reader.onerror = () => reject(new Error(`No se pudo leer la imagen "${file.name || 'imagen'}".`));
  reader.readAsDataURL(file);
});

const extractClipboardFiles = (clipboardData) => {
  const files = [];
  if (!clipboardData) return files;
  if (clipboardData.items && clipboardData.items.length > 0) {
    for (const item of clipboardData.items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  if (files.length === 0 && clipboardData.files && clipboardData.files.length > 0) {
    for (const file of clipboardData.files) {
      if (file) files.push(file);
    }
  }
  return files;
};

const RichEmailEditor = ({
  initialHtml = '',
  resetKey = 0,
  onChange,
  onFilesAdded,
  documentTableHtml = '',
  placeholder = 'Escribe tu mensaje, pega tablas desde Excel/Word o capturas de pantalla (Ctrl+V)...',
  minHeight = 190
}) => {
  const editorRef = useRef(null);
  const imageInputRef = useRef(null);
  const savedRangeRef = useRef(null);
  const lastResetKeyRef = useRef(null);

  const [isDragging, setIsDragging] = useState(false);
  const [openPopover, setOpenPopover] = useState(null); // 'color' | 'table' | 'link' | null
  const [tableRows, setTableRows] = useState(3);
  const [tableCols, setTableCols] = useState(3);
  const [linkUrl, setLinkUrl] = useState('https://');
  const [linkText, setLinkText] = useState('');

  const emitChange = useCallback(() => {
    if (typeof onChange === 'function' && editorRef.current) {
      onChange(editorRef.current.innerHTML);
    }
  }, [onChange]);

  const saveSelection = useCallback(() => {
    if (typeof window === 'undefined' || !editorRef.current) return;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      if (editorRef.current.contains(range.commonAncestorContainer)) {
        savedRangeRef.current = range.cloneRange();
      }
    }
  }, []);

  const restoreSelection = useCallback(() => {
    if (!editorRef.current) return;
    editorRef.current.focus();
    const sel = window.getSelection();
    if (!sel) return;
    if (savedRangeRef.current && editorRef.current.contains(savedRangeRef.current.commonAncestorContainer)) {
      sel.removeAllRanges();
      sel.addRange(savedRangeRef.current);
    } else if (sel.rangeCount === 0 || !editorRef.current.contains(sel.anchorNode)) {
      const endRange = document.createRange();
      endRange.selectNodeContents(editorRef.current);
      endRange.collapse(false);
      sel.removeAllRanges();
      sel.addRange(endRange);
    }
  }, []);

  const insertHtmlAtCursor = useCallback((rawHtml, { appendAtEnd = false } = {}) => {
    const editor = editorRef.current;
    if (!editor) return;
    const clean = sanitizeEditorHtml(rawHtml);
    if (!clean) return;

    if (appendAtEnd) {
      editor.focus();
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } else {
      restoreSelection();
    }

    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && editor.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = clean;
      const frag = template.content;
      const lastNode = frag.lastChild;
      range.insertNode(frag);
      if (lastNode) {
        const after = document.createRange();
        after.setStartAfter(lastNode);
        after.collapse(true);
        sel.removeAllRanges();
        sel.addRange(after);
        savedRangeRef.current = after.cloneRange();
      }
    } else {
      editor.insertAdjacentHTML('beforeend', clean);
    }

    emitChange();
  }, [restoreSelection, emitChange]);

  // Sincronizar innerHTML únicamente cuando cambie resetKey para no perder el cursor al escribir
  useEffect(() => {
    if (!editorRef.current) return;
    if (lastResetKeyRef.current === resetKey) return;
    lastResetKeyRef.current = resetKey;
    const sanitized = initialHtml ? sanitizeEditorHtml(initialHtml) : '';
    editorRef.current.innerHTML = sanitized;
    savedRangeRef.current = null;
    if (typeof onChange === 'function') {
      onChange(sanitized);
    }
  }, [resetKey, initialHtml, onChange]);

  const execCommand = (command, value = null) => {
    restoreSelection();
    if (typeof document.execCommand === 'function') {
      document.execCommand(command, false, value);
    }
    saveSelection();
    emitChange();
  };

  const handleInsertInlineImages = async (imageFiles) => {
    for (const file of imageFiles) {
      if (file.size > MAX_INLINE_IMAGE_BYTES) {
        toast.error(`La imagen "${file.name || 'captura'}" supera el límite de 5 MB.`);
        continue;
      }
      if (!/^image\/(?:png|jpeg|jpg|gif|webp)$/i.test(file.type || '')) {
        toast.error(`Formato de imagen no soportado (${file.type || 'desconocido'}). Usa PNG, JPG, WEBP o GIF.`);
        continue;
      }
      try {
        const dataUrl = await readImageAsDataUrl(file);
        const safeAlt = escapeHtml(file.name || 'Imagen incrustada');
        insertHtmlAtCursor(`<img src="${dataUrl}" alt="${safeAlt}" style="max-width: 100%; height: auto; border-radius: 4px; margin: 4px 0;" /><br>`);
      } catch (err) {
        toast.error(err.message);
      }
    }
  };

  const handleImageFileSelect = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    await handleInsertInlineImages(files);
  };

  const handlePaste = async (e) => {
    const cd = e.clipboardData;
    if (!cd) return;

    const rawHtml = cd.getData('text/html') || '';
    const plainText = cd.getData('text/plain') || '';
    const files = extractClipboardFiles(cd);

    // 1. PRIORIDAD CRÍTICA EXCEL: Excel coloca text/html (<table>) Y una captura image/png juntos.
    if (rawHtml && /<table\b/i.test(rawHtml)) {
      e.preventDefault();
      const normalized = normalizeEmailTableHtml(rawHtml);
      insertHtmlAtCursor(`${normalized}<p><br></p>`);
      toast.success('Tabla pegada correctamente.');
      return;
    }

    // 2. Archivos o capturas de pantalla en el portapapeles
    if (files.length > 0) {
      e.preventDefault();
      const images = files.filter((f) => /^image\//i.test(f.type || ''));
      const nonImages = files.filter((f) => !/^image\//i.test(f.type || ''));
      if (images.length > 0) {
        await handleInsertInlineImages(images);
      }
      if (nonImages.length > 0 && typeof onFilesAdded === 'function') {
        onFilesAdded(nonImages);
      }
      return;
    }

    // 3. HTML sin <table> (ej. texto con formato de Word / web)
    if (rawHtml.trim()) {
      e.preventDefault();
      insertHtmlAtCursor(normalizeEmailTableHtml(rawHtml));
      return;
    }

    // 4. Texto plano: detectar TSV tabular o insertar preservando saltos de línea
    if (plainText) {
      const tsvTable = tsvTextToHtmlTable(plainText);
      e.preventDefault();
      if (tsvTable) {
        insertHtmlAtCursor(tsvTable);
        toast.success('Tabla detectada y pegada.');
      } else {
        insertHtmlAtCursor(escapeHtml(plainText).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>'));
      }
    }
  };

  const handleDragOver = (e) => {
    if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
      if (!isDragging) setIsDragging(true);
    }
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (isDragging) setIsDragging(false);
  };

  const handleDrop = (e) => {
    const dropped = Array.from(e.dataTransfer?.files || []);
    if (dropped.length === 0) {
      setIsDragging(false);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (typeof onFilesAdded === 'function') {
      onFilesAdded(dropped);
    }
  };

  const handleInsertTable = () => {
    insertHtmlAtCursor(buildEditableTableHtml(tableRows, tableCols));
    setOpenPopover(null);
  };

  const handleInsertLink = () => {
    const trimmed = linkUrl.trim();
    if (!/^https?:\/\/\S+/i.test(trimmed) && !/^mailto:[^\s@]+@[^\s@]+$/i.test(trimmed)) {
      toast.error('Ingresa una URL válida que inicie con https://, http:// o mailto:.');
      return;
    }
    const label = linkText.trim() || trimmed;
    insertHtmlAtCursor(`<a href="${escapeHtml(trimmed)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>&nbsp;`);
    setLinkUrl('https://');
    setLinkText('');
    setOpenPopover(null);
  };

  const handleInsertDocumentTable = () => {
    if (!documentTableHtml) return;
    insertHtmlAtCursor(documentTableHtml, { appendAtEnd: true });
    toast.success('Tabla resumen del documento insertada.');
  };

  const togglePopover = (name) => {
    saveSelection();
    setOpenPopover((prev) => (prev === name ? null : name));
  };

  return (
    <div className="rich-email-editor">
      {/* Barra de herramientas */}
      <div className="rich-email-toolbar" role="toolbar" aria-label="Formato del mensaje">
        <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('bold')} title="Negrita" aria-label="Negrita">
          <Bold size={15} />
        </button>
        <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('italic')} title="Cursiva" aria-label="Cursiva">
          <Italic size={15} />
        </button>
        <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('underline')} title="Subrayado" aria-label="Subrayado">
          <Underline size={15} />
        </button>

        <span className="rich-email-toolbar-sep" aria-hidden="true" />

        <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('insertUnorderedList')} title="Lista con viñetas" aria-label="Lista con viñetas">
          <List size={15} />
        </button>
        <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('insertOrderedList')} title="Lista numerada" aria-label="Lista numerada">
          <ListOrdered size={15} />
        </button>

        <span className="rich-email-toolbar-sep" aria-hidden="true" />

        <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('justifyLeft')} title="Alinear a la izquierda" aria-label="Alinear a la izquierda">
          <AlignLeft size={15} />
        </button>
        <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('justifyCenter')} title="Centrar" aria-label="Centrar">
          <AlignCenter size={15} />
        </button>
        <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('justifyRight')} title="Alinear a la derecha" aria-label="Alinear a la derecha">
          <AlignRight size={15} />
        </button>

        <span className="rich-email-toolbar-sep" aria-hidden="true" />

        <button
          type="button"
          className={`rich-email-tool-btn${openPopover === 'color' ? ' active' : ''}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => togglePopover('color')}
          title="Color de texto"
          aria-label="Color de texto"
        >
          <Palette size={15} />
        </button>

        <button
          type="button"
          className={`rich-email-tool-btn${openPopover === 'table' ? ' active' : ''}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => togglePopover('table')}
          title="Insertar tabla editable"
          aria-label="Insertar tabla editable"
        >
          <Table2 size={15} />
        </button>

        <button
          type="button"
          className="rich-email-tool-btn"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            saveSelection();
            imageInputRef.current?.click();
          }}
          title="Insertar imagen en el cuerpo"
          aria-label="Insertar imagen en el cuerpo"
        >
          <ImageIcon size={15} />
        </button>
        <input
          ref={imageInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          onChange={handleImageFileSelect}
          style={{ display: 'none' }}
        />

        <button
          type="button"
          className={`rich-email-tool-btn${openPopover === 'link' ? ' active' : ''}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => togglePopover('link')}
          title="Insertar enlace"
          aria-label="Insertar enlace"
        >
          <Link2 size={15} />
        </button>

        <button
          type="button"
          className="rich-email-tool-btn"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => execCommand('removeFormat')}
          title="Limpiar formato"
          aria-label="Limpiar formato"
        >
          <RemoveFormatting size={15} />
        </button>

        {documentTableHtml && (
          <button
            type="button"
            className="rich-email-doc-table-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleInsertDocumentTable}
            title="Insertar la tabla resumen de este documento en el correo"
          >
            <FileSpreadsheet size={14} /> Insertar tabla del documento
          </button>
        )}
      </div>

      {/* Paneles inline (Color, Tabla, Enlace) sin usar window.prompt */}
      {openPopover === 'color' && (
        <div className="rich-email-popover">
          <span style={{ fontSize: '0.75rem', fontWeight: 600 }}>Color:</span>
          {TEXT_COLORS.map((c) => (
            <button
              key={c.value}
              type="button"
              className="rich-email-color-swatch"
              style={{ backgroundColor: c.value }}
              title={c.label}
              aria-label={`Color ${c.label}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                execCommand('foreColor', c.value);
                setOpenPopover(null);
              }}
            />
          ))}
          <button type="button" className="rich-email-tool-btn" onClick={() => setOpenPopover(null)} aria-label="Cerrar selector de color">
            <X size={14} />
          </button>
        </div>
      )}

      {openPopover === 'table' && (
        <div className="rich-email-popover">
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.76rem' }}>
            Filas:
            <input
              type="number"
              min={1}
              max={12}
              value={tableRows}
              onChange={(e) => setTableRows(Math.min(12, Math.max(1, Number(e.target.value) || 1)))}
              className="form-input"
              style={{ width: '58px', padding: '0.2rem 0.4rem', marginBottom: 0, minHeight: '30px' }}
            />
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.76rem' }}>
            Columnas:
            <input
              type="number"
              min={1}
              max={8}
              value={tableCols}
              onChange={(e) => setTableCols(Math.min(8, Math.max(1, Number(e.target.value) || 1)))}
              className="form-input"
              style={{ width: '58px', padding: '0.2rem 0.4rem', marginBottom: 0, minHeight: '30px' }}
            />
          </label>
          <button type="button" className="btn btn-primary" onClick={handleInsertTable} style={{ padding: '0.28rem 0.65rem', fontSize: '0.76rem', minHeight: '30px' }}>
            <Check size={14} /> Insertar
          </button>
          <button type="button" className="rich-email-tool-btn" onClick={() => setOpenPopover(null)} aria-label="Cerrar selector de tabla">
            <X size={14} />
          </button>
        </div>
      )}

      {openPopover === 'link' && (
        <div className="rich-email-popover">
          <input
            type="text"
            className="form-input"
            placeholder="https://ejemplo.com"
            value={linkUrl}
            onChange={(e) => setLinkUrl(e.target.value)}
            aria-label="URL del enlace"
            style={{ flex: '1 1 180px', minWidth: 0, padding: '0.25rem 0.5rem', marginBottom: 0, minHeight: '30px', fontSize: '0.78rem' }}
          />
          <input
            type="text"
            className="form-input"
            placeholder="Texto visible (opcional)"
            value={linkText}
            onChange={(e) => setLinkText(e.target.value)}
            aria-label="Texto visible del enlace"
            style={{ flex: '1 1 140px', minWidth: 0, padding: '0.25rem 0.5rem', marginBottom: 0, minHeight: '30px', fontSize: '0.78rem' }}
          />
          <button type="button" className="btn btn-primary" onClick={handleInsertLink} style={{ padding: '0.28rem 0.65rem', fontSize: '0.76rem', minHeight: '30px' }}>
            <Check size={14} /> Insertar
          </button>
          <button type="button" className="rich-email-tool-btn" onClick={() => setOpenPopover(null)} aria-label="Cerrar selector de enlace">
            <X size={14} />
          </button>
        </div>
      )}

      {/* Área editable */}
      <div
        ref={editorRef}
        className={`rich-email-content${isDragging ? ' dragging' : ''}`}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label="Cuerpo del mensaje"
        data-placeholder={placeholder}
        style={{ minHeight: `${minHeight}px` }}
        onInput={emitChange}
        onBlur={saveSelection}
        onKeyUp={saveSelection}
        onMouseUp={saveSelection}
        onPaste={handlePaste}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      />

      <div className="rich-email-hint">
        Puedes pegar tablas directo desde Excel, Sheets o Word, pegar capturas con Ctrl+V o soltar archivos aquí.
      </div>
    </div>
  );
};

export default RichEmailEditor;
