import React, { useState, useEffect, useRef, useCallback, useImperativeHandle } from 'react';
import DOMPurify from 'dompurify';
import {
  Bold, Italic, Underline, Strikethrough, List, ListOrdered,
  AlignLeft, AlignCenter, AlignRight, AlignJustify, Palette, Highlighter,
  Table2, Image as ImageIcon, Link2, RemoveFormatting, Quote, Code2, FileCode2,
  FileSpreadsheet, Check, X, Indent, Outdent, Minus, Undo2, Redo2
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import {
  MAX_INLINE_IMAGE_BYTES,
  EMAIL_FONT_SIZES,
  EMAIL_FONT_FAMILIES,
  convertLegacyFontTagsToSpans,
  escapeHtml,
  plainTextToHtml,
  htmlToPlainText,
  buildEditableTableHtml,
  normalizeEmailTableHtml,
  tsvTextToHtmlTable,
  sanitizeEmailHtmlWithDomPurify
} from '../../utils/emailHtmlUtils';

const SPECIAL_SYMBOLS = [
  '°C', '°F', 'N°', '±', '$', '€', '£', '¢',
  '✓', '✗', '•', '—', '–', '→', '←', '↑',
  '↓', '×', '÷', '≤', '≥', '≠', '½', '¼',
  '¾', '©', '®', '™', '§', '¿', '¡', '«', '»'
];

const TEXT_COLORS = [
  { label: 'Texto base', value: '#1e293b' },
  { label: 'Negro', value: '#0f172a' },
  { label: 'Gris', value: '#475569' },
  { label: 'Azul', value: '#0067c0' },
  { label: 'Azul marino', value: '#1e3a8a' },
  { label: 'Verde', value: '#059669' },
  { label: 'Ámbar', value: '#b45309' },
  { label: 'Naranja', value: '#ea580c' },
  { label: 'Rojo', value: '#c42b1c' },
  { label: 'Morado', value: '#7c3aed' }
];

const HIGHLIGHT_COLORS = [
  { label: 'Amarillo intenso', value: '#ffff00' },
  { label: 'Amarillo suave', value: '#fef08a' },
  { label: 'Verde claro', value: '#bbf7d0' },
  { label: 'Celeste', value: '#bae6fd' },
  { label: 'Durazno', value: '#fed7aa' },
  { label: 'Rosa suave', value: '#fbcfe8' },
  { label: 'Gris claro', value: '#e2e8f0' }
];

const BLOCK_FORMATS = [
  { label: 'Texto normal', value: 'P' },
  { label: 'Título grande', value: 'H1' },
  { label: 'Subtítulo', value: 'H2' },
  { label: 'Encabezado', value: 'H3' },
  { label: 'Cita', value: 'BLOCKQUOTE' },
  { label: 'Monoespaciado', value: 'PRE' }
];

const EMPTY_ACTIVE_FORMATS = {
  bold: false,
  italic: false,
  underline: false,
  strikeThrough: false,
  insertUnorderedList: false,
  insertOrderedList: false,
  justifyLeft: false,
  justifyCenter: false,
  justifyRight: false,
  justifyFull: false
};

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
  const normalizedFonts = convertLegacyFontTagsToSpans(String(rawHtml || ''));
  const purified = sanitizeEmailHtmlWithDomPurify(normalizedFonts, PURIFY_CONFIG, DOMPurify);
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
  onShortcutSend = null,
  documentTableHtml = '',
  variant = 'default',
  ref = null,
  placeholder = 'Escribe tu mensaje, pega tablas desde Excel/Word o capturas de pantalla (Ctrl+V)...',
  minHeight = 190
}) => {
  const editorRef = useRef(null);
  const sourceTextareaRef = useRef(null);
  const plainTextareaRef = useRef(null);
  const plainDirtyRef = useRef(false);
  const imageInputRef = useRef(null);
  const savedRangeRef = useRef(null);
  const lastResetKeyRef = useRef(null);

  const [isDragging, setIsDragging] = useState(false);
  const [openPopover, setOpenPopover] = useState(null); // 'color' | 'highlight' | 'table' | 'link' | 'symbols' | null
  const [editorMode, setEditorMode] = useState('wysiwyg'); // 'wysiwyg' | 'source' | 'plain'
  const [sourceCode, setSourceCode] = useState('');
  const [plainTextCode, setPlainTextCode] = useState('');
  const [activeFormats, setActiveFormats] = useState(EMPTY_ACTIVE_FORMATS);
  const [fontSize, setFontSize] = useState('14px');
  const [fontFamily, setFontFamily] = useState(EMAIL_FONT_FAMILIES[0].value);
  const [blockFormat, setBlockFormat] = useState('P');
  const [customTextColor, setCustomTextColor] = useState('#0067c0');
  const [customHighlightColor, setCustomHighlightColor] = useState('#fef08a');
  const [tableRows, setTableRows] = useState(3);
  const [tableCols, setTableCols] = useState(3);
  const [tableHover, setTableHover] = useState({ r: 0, c: 0 });
  const [linkUrl, setLinkUrl] = useState('https://');
  const [linkText, setLinkText] = useState('');

  const syncActiveFormats = useCallback(() => {
    if (typeof document === 'undefined' || typeof document.queryCommandState !== 'function') return;
    if (editorMode !== 'wysiwyg') {
      setActiveFormats(EMPTY_ACTIVE_FORMATS);
      return;
    }
    try {
      setActiveFormats({
        bold: Boolean(document.queryCommandState('bold')),
        italic: Boolean(document.queryCommandState('italic')),
        underline: Boolean(document.queryCommandState('underline')),
        strikeThrough: Boolean(document.queryCommandState('strikeThrough')),
        insertUnorderedList: Boolean(document.queryCommandState('insertUnorderedList')),
        insertOrderedList: Boolean(document.queryCommandState('insertOrderedList')),
        justifyLeft: Boolean(document.queryCommandState('justifyLeft')),
        justifyCenter: Boolean(document.queryCommandState('justifyCenter')),
        justifyRight: Boolean(document.queryCommandState('justifyRight')),
        justifyFull: Boolean(document.queryCommandState('justifyFull'))
      });
    } catch {
      // Algunos navegadores lanzan excepciones si la selección está fuera del contentEditable
    }
  }, [editorMode]);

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
    syncActiveFormats();
  }, [syncActiveFormats]);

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

    const isHidden = editor.style.display === 'none' || editorMode !== 'wysiwyg';
    if (isHidden) {
      editor.insertAdjacentHTML('beforeend', clean);
      setSourceCode(editor.innerHTML);
      setPlainTextCode(htmlToPlainText(editor.innerHTML));
      emitChange();
      return;
    }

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
  }, [editorMode, restoreSelection, emitChange]);

  // Sincronizar innerHTML únicamente cuando cambie resetKey para no perder el cursor al escribir
  useEffect(() => {
    if (!editorRef.current) return;
    if (lastResetKeyRef.current === resetKey) return;
    lastResetKeyRef.current = resetKey;
    const sanitized = initialHtml ? sanitizeEditorHtml(initialHtml) : '';
    editorRef.current.innerHTML = sanitized;
    setSourceCode(sanitized);
    setPlainTextCode(htmlToPlainText(sanitized));
    plainDirtyRef.current = false;
    setEditorMode('wysiwyg');
    setOpenPopover(null);
    savedRangeRef.current = null;
    if (typeof onChange === 'function') {
      onChange(sanitized);
    }
  }, [resetKey, initialHtml, onChange]);

  const switchEditorMode = (nextMode) => {
    if (nextMode === editorMode) return;
    setOpenPopover(null);

    // Sincronizar hacia el DOM visual primero solo si hubo ediciones reales (evita destruir tablas al solo previsualizar Texto)
    if (editorMode === 'source' && editorRef.current) {
      const cleaned = sanitizeEditorHtml(sourceCode);
      editorRef.current.innerHTML = cleaned;
      if (typeof onChange === 'function') onChange(cleaned);
    } else if (editorMode === 'plain' && plainDirtyRef.current && editorRef.current) {
      const htmlFromPlain = plainTextToHtml(plainTextCode);
      editorRef.current.innerHTML = htmlFromPlain;
      if (typeof onChange === 'function') onChange(htmlFromPlain);
    }

    const currentHtml = editorRef.current?.innerHTML || '';
    if (nextMode === 'source') {
      setSourceCode(currentHtml);
    } else if (nextMode === 'plain') {
      plainDirtyRef.current = false;
      setPlainTextCode(htmlToPlainText(currentHtml));
    }
    setEditorMode(nextMode);
  };

  const handleSourceChange = (val) => {
    setSourceCode(val);
    const cleaned = sanitizeEditorHtml(val);
    if (editorRef.current) {
      editorRef.current.innerHTML = cleaned;
    }
    if (typeof onChange === 'function') {
      onChange(cleaned);
    }
  };

  const handlePlainTextChange = (val) => {
    plainDirtyRef.current = true;
    setPlainTextCode(val);
    const converted = plainTextToHtml(val);
    if (editorRef.current) {
      editorRef.current.innerHTML = converted;
    }
    if (typeof onChange === 'function') {
      onChange(converted);
    }
  };

  const handleEditorKeyDown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && typeof onShortcutSend === 'function') {
      e.preventDefault();
      onShortcutSend();
    }
  };

  const execCommand = (command, value = null) => {
    restoreSelection();
    if (typeof document.execCommand === 'function') {
      try {
        document.execCommand(command, false, value);
      } catch {
        // Ignorar comandos no soportados por el navegador actual
      }
    }
    if (editorRef.current && /<font\b/i.test(editorRef.current.innerHTML)) {
      editorRef.current.innerHTML = convertLegacyFontTagsToSpans(editorRef.current.innerHTML);
    }
    saveSelection();
    emitChange();
  };

  const applyFontSize = useCallback((targetPx) => {
    const editor = editorRef.current;
    if (!editor) return;
    setFontSize(targetPx);
    restoreSelection();
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;

    const range = sel.getRangeAt(0);
    if (!range.collapsed && typeof document.execCommand === 'function') {
      document.execCommand('fontSize', false, '7');
      editor.querySelectorAll('font[size="7"]').forEach((fontEl) => {
        const span = document.createElement('span');
        span.style.fontSize = targetPx;
        while (fontEl.firstChild) {
          span.appendChild(fontEl.firstChild);
        }
        fontEl.replaceWith(span);
      });
      saveSelection();
      emitChange();
      return;
    }

    // Si no hay texto seleccionado, insertar contenedor con tamaño activo para lo que el usuario escriba a continuación
    const span = document.createElement('span');
    span.style.fontSize = targetPx;
    span.appendChild(document.createTextNode('\u200B'));
    range.insertNode(span);
    const caret = document.createRange();
    caret.setStart(span.firstChild, 1);
    caret.collapse(true);
    sel.removeAllRanges();
    sel.addRange(caret);
    savedRangeRef.current = caret.cloneRange();
    emitChange();
  }, [restoreSelection, saveSelection, emitChange]);

  const stepFontSize = (delta) => {
    const idx = EMAIL_FONT_SIZES.findIndex((s) => s.value === fontSize);
    const baseIdx = idx >= 0 ? idx : 4; // 14px
    const nextIdx = Math.min(EMAIL_FONT_SIZES.length - 1, Math.max(0, baseIdx + delta));
    applyFontSize(EMAIL_FONT_SIZES[nextIdx].value);
  };

  const applyFontFamily = (nextFamily) => {
    const editor = editorRef.current;
    if (!editor) return;
    setFontFamily(nextFamily);
    restoreSelection();
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;

    const range = sel.getRangeAt(0);
    if (!range.collapsed && typeof document.execCommand === 'function') {
      document.execCommand('fontName', false, '__INV_FONT_MARKER__');
      editor.querySelectorAll('font[face="__INV_FONT_MARKER__"]').forEach((fontEl) => {
        const span = document.createElement('span');
        span.style.fontFamily = nextFamily;
        while (fontEl.firstChild) {
          span.appendChild(fontEl.firstChild);
        }
        fontEl.replaceWith(span);
      });
      saveSelection();
      emitChange();
      return;
    }

    const span = document.createElement('span');
    span.style.fontFamily = nextFamily;
    span.appendChild(document.createTextNode('\u200B'));
    range.insertNode(span);
    const caret = document.createRange();
    caret.setStart(span.firstChild, 1);
    caret.collapse(true);
    sel.removeAllRanges();
    sel.addRange(caret);
    savedRangeRef.current = caret.cloneRange();
    emitChange();
  };

  const applyHighlightColor = (colorValue) => {
    restoreSelection();
    if (typeof document.execCommand === 'function') {
      try {
        const applied = document.execCommand('hiliteColor', false, colorValue);
        if (!applied) {
          document.execCommand('backColor', false, colorValue);
        }
      } catch {
        // Algunos navegadores restringen hiliteColor en selecciones colapsadas
      }
    }
    saveSelection();
    emitChange();
  };

  const applyBlockFormat = (tagValue) => {
    setBlockFormat(tagValue);
    restoreSelection();
    if (typeof document.execCommand === 'function') {
      try {
        document.execCommand('formatBlock', false, `<${tagValue}>`);
      } catch {
        // Ignorar si formatBlock falla en nodos no editables
      }
    }
    saveSelection();
    emitChange();
  };

  useImperativeHandle(ref, () => ({
    insertHtml: (html, opts) => {
      if (editorMode !== 'wysiwyg') {
        setEditorMode('wysiwyg');
      }
      insertHtmlAtCursor(html, opts);
    },
    getHtml: () => editorRef.current?.innerHTML || '',
    focus: () => editorRef.current?.focus()
  }), [insertHtmlAtCursor, editorMode]);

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

  useEffect(() => {
    if (!isDragging) return undefined;
    const clearDrag = () => setIsDragging(false);
    window.addEventListener('drop', clearDrag, true);
    window.addEventListener('dragend', clearDrag, true);
    window.addEventListener('blur', clearDrag);
    return () => {
      window.removeEventListener('drop', clearDrag, true);
      window.removeEventListener('dragend', clearDrag, true);
      window.removeEventListener('blur', clearDrag);
    };
  }, [isDragging]);

  const handleDragLeave = (e) => {
    if (e.currentTarget && e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) {
      return;
    }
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

  const handleInsertTable = (rowsOverride = tableRows, colsOverride = tableCols) => {
    if (editorMode !== 'wysiwyg') switchEditorMode('wysiwyg');
    insertHtmlAtCursor(buildEditableTableHtml(rowsOverride, colsOverride));
    setTableHover({ r: 0, c: 0 });
    setOpenPopover(null);
  };

  const handleInsertSymbol = (sym) => {
    if (editorMode === 'plain') {
      const ta = plainTextareaRef.current;
      const start = typeof ta?.selectionStart === 'number' ? ta.selectionStart : plainTextCode.length;
      const end = typeof ta?.selectionEnd === 'number' ? ta.selectionEnd : plainTextCode.length;
      const nextVal = `${plainTextCode.slice(0, start)}${sym}${plainTextCode.slice(end)}`;
      handlePlainTextChange(nextVal);
    } else if (editorMode === 'source') {
      const ta = sourceTextareaRef.current;
      const encoded = escapeHtml(sym);
      const start = typeof ta?.selectionStart === 'number' ? ta.selectionStart : sourceCode.length;
      const end = typeof ta?.selectionEnd === 'number' ? ta.selectionEnd : sourceCode.length;
      const nextVal = `${sourceCode.slice(0, start)}${encoded}${sourceCode.slice(end)}`;
      handleSourceChange(nextVal);
    } else {
      insertHtmlAtCursor(escapeHtml(sym));
    }
    setOpenPopover(null);
  };

  const handleInsertLink = () => {
    const trimmed = linkUrl.trim();
    if (!/^https?:\/\/\S+/i.test(trimmed) && !/^mailto:[^\s@]+@[^\s@]+$/i.test(trimmed)) {
      toast.error('Ingresa una URL válida que inicie con https://, http:// o mailto:.');
      return;
    }
    const label = linkText.trim() || trimmed;
    if (editorMode !== 'wysiwyg') switchEditorMode('wysiwyg');
    insertHtmlAtCursor(`<a href="${escapeHtml(trimmed)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>&nbsp;`);
    setLinkUrl('https://');
    setLinkText('');
    setOpenPopover(null);
  };

  const handleInsertDocumentTable = () => {
    if (!documentTableHtml) return;
    if (editorMode !== 'wysiwyg') switchEditorMode('wysiwyg');
    insertHtmlAtCursor(documentTableHtml, { appendAtEnd: true });
    toast.success('Tabla resumen del documento insertada.');
  };

  const togglePopover = (name) => {
    saveSelection();
    setOpenPopover((prev) => (prev === name ? null : name));
  };

  const isRichMode = editorMode === 'wysiwyg';

  return (
    <div className={`rich-email-editor${variant === 'minimal' ? ' is-minimal' : ''}`}>
      {/* Barra de herramientas enriquecida estilo Constructia */}
      <div className="rich-email-toolbar" role="toolbar" aria-label="Formato del mensaje">
        {isRichMode && (
          <>
            <button type="button" className={`rich-email-tool-btn${activeFormats.bold ? ' active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('bold')} title="Negrita (Ctrl+B)" aria-label="Negrita">
              <Bold size={15} />
            </button>
            <button type="button" className={`rich-email-tool-btn${activeFormats.italic ? ' active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('italic')} title="Cursiva (Ctrl+I)" aria-label="Cursiva">
              <Italic size={15} />
            </button>
            <button type="button" className={`rich-email-tool-btn${activeFormats.underline ? ' active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('underline')} title="Subrayado (Ctrl+U)" aria-label="Subrayado">
              <Underline size={15} />
            </button>
            <button type="button" className={`rich-email-tool-btn${activeFormats.strikeThrough ? ' active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('strikeThrough')} title="Tachado" aria-label="Tachado">
              <Strikethrough size={15} />
            </button>

            <button
              type="button"
              className={`rich-email-tool-btn${openPopover === 'color' ? ' active' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => togglePopover('color')}
              title="Color de letra"
              aria-label="Color de letra"
            >
              <Palette size={15} />
            </button>

            <button
              type="button"
              className={`rich-email-tool-btn${openPopover === 'highlight' ? ' active' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => togglePopover('highlight')}
              title="Color de resaltado / fondo"
              aria-label="Color de resaltado"
            >
              <Highlighter size={15} />
            </button>

            <span className="rich-email-toolbar-sep" aria-hidden="true" />

            {/* Tipo de fuente, tamaño y estilo de párrafo */}
            <select
              className="rich-email-select"
              aria-label="Tipo de letra"
              title="Tipo de letra"
              value={fontFamily}
              onMouseDown={saveSelection}
              onChange={(e) => applyFontFamily(e.target.value)}
            >
              {EMAIL_FONT_FAMILIES.map((f) => (
                <option key={f.label} value={f.value}>{f.label}</option>
              ))}
            </select>

            <select
              className="rich-email-select rich-email-select-size"
              aria-label="Tamaño de letra"
              title="Tamaño de letra"
              value={fontSize}
              onMouseDown={saveSelection}
              onChange={(e) => applyFontSize(e.target.value)}
            >
              {EMAIL_FONT_SIZES.map((s) => (
                <option key={s.value} value={s.value}>{s.label}</option>
              ))}
            </select>
            <button
              type="button"
              className="rich-email-tool-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => stepFontSize(-1)}
              title="Disminuir tamaño de letra (A-)"
              aria-label="Disminuir tamaño de letra"
              style={{ fontSize: '0.72rem', fontWeight: 700 }}
            >
              A-
            </button>
            <button
              type="button"
              className="rich-email-tool-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => stepFontSize(1)}
              title="Aumentar tamaño de letra (A+)"
              aria-label="Aumentar tamaño de letra"
              style={{ fontSize: '0.76rem', fontWeight: 700 }}
            >
              A+
            </button>

            <select
              className="rich-email-select"
              aria-label="Estilo de párrafo"
              title="Estilo de párrafo o título"
              value={blockFormat}
              onMouseDown={saveSelection}
              onChange={(e) => applyBlockFormat(e.target.value)}
            >
              {BLOCK_FORMATS.map((b) => (
                <option key={b.value} value={b.value}>{b.label}</option>
              ))}
            </select>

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

            <span className="rich-email-toolbar-sep" aria-hidden="true" />

            <button type="button" className={`rich-email-tool-btn${activeFormats.insertOrderedList ? ' active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('insertOrderedList')} title="Lista numerada" aria-label="Lista numerada">
              <ListOrdered size={15} />
            </button>
            <button type="button" className={`rich-email-tool-btn${activeFormats.insertUnorderedList ? ' active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('insertUnorderedList')} title="Lista con viñetas" aria-label="Lista con viñetas">
              <List size={15} />
            </button>
            <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('outdent')} title="Disminuir sangría" aria-label="Disminuir sangría">
              <Outdent size={15} />
            </button>
            <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('indent')} title="Aumentar sangría" aria-label="Aumentar sangría">
              <Indent size={15} />
            </button>
            <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => applyBlockFormat('BLOCKQUOTE')} title="Insertar cita" aria-label="Insertar cita">
              <Quote size={15} />
            </button>

            <span className="rich-email-toolbar-sep" aria-hidden="true" />

            <button type="button" className={`rich-email-tool-btn${activeFormats.justifyLeft ? ' active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('justifyLeft')} title="Alinear a la izquierda" aria-label="Alinear a la izquierda">
              <AlignLeft size={15} />
            </button>
            <button type="button" className={`rich-email-tool-btn${activeFormats.justifyCenter ? ' active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('justifyCenter')} title="Centrar" aria-label="Centrar">
              <AlignCenter size={15} />
            </button>
            <button type="button" className={`rich-email-tool-btn${activeFormats.justifyRight ? ' active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('justifyRight')} title="Alinear a la derecha" aria-label="Alinear a la derecha">
              <AlignRight size={15} />
            </button>
            <button type="button" className={`rich-email-tool-btn${activeFormats.justifyFull ? ' active' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('justifyFull')} title="Justificar texto" aria-label="Justificar texto">
              <AlignJustify size={15} />
            </button>

            <span className="rich-email-toolbar-sep" aria-hidden="true" />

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
              className={`rich-email-tool-btn${openPopover === 'symbols' ? ' active' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => togglePopover('symbols')}
              title="Insertar símbolos especiales (°C, N°, ±, ✓...)"
              aria-label="Insertar símbolos especiales"
              style={{ fontSize: '0.88rem', fontWeight: 700 }}
            >
              Ω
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
              className="rich-email-tool-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertHtmlAtCursor('<hr style="border: none; border-top: 1px solid #cbd5e1; margin: 12px 0;" />')}
              title="Insertar línea divisoria"
              aria-label="Insertar línea divisoria"
            >
              <Minus size={15} />
            </button>

            <span className="rich-email-toolbar-sep" aria-hidden="true" />

            <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('undo')} title="Deshacer (Ctrl+Z)" aria-label="Deshacer">
              <Undo2 size={15} />
            </button>
            <button type="button" className="rich-email-tool-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => execCommand('redo')} title="Rehacer (Ctrl+Y)" aria-label="Rehacer">
              <Redo2 size={15} />
            </button>

            <span className="rich-email-toolbar-sep" aria-hidden="true" />
          </>
        )}

        {/* Modos avanzados inspirados en Constructia: Código HTML y alternar HTML / Texto Plano */}
        <button
          type="button"
          className={`rich-email-tool-btn${editorMode === 'source' ? ' active' : ''}`}
          onClick={() => switchEditorMode(editorMode === 'source' ? 'wysiwyg' : 'source')}
          title={editorMode === 'source' ? 'Volver al editor visual' : 'Ver / editar código fuente HTML'}
          aria-label="Editar código fuente HTML"
          style={{ padding: '0 0.45rem' }}
        >
          <Code2 size={14} /> <span>Código</span>
        </button>

        <button
          type="button"
          className={`rich-email-tool-btn${editorMode === 'plain' ? ' active' : ''}`}
          onClick={() => switchEditorMode(editorMode === 'plain' ? 'wysiwyg' : 'plain')}
          title={editorMode === 'plain' ? 'Cambiar a correo enriquecido (HTML)' : 'Cambiar a modo texto plano'}
          aria-label="Alternar HTML y texto plano"
          style={{ padding: '0 0.45rem' }}
        >
          <FileCode2 size={14} /> <span>{editorMode === 'plain' ? 'Texto' : 'HTML'}</span>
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

      {/* Paneles inline (Color, Resaltado, Tabla visual, Símbolos, Enlace) sin usar window.prompt */}
      {openPopover === 'color' && (
        <div className="rich-email-popover">
          <span style={{ fontSize: '0.75rem', fontWeight: 600 }}>Color de letra:</span>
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
          <label
            title="Elegir color personalizado"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', fontSize: '0.73rem', cursor: 'pointer', marginLeft: '0.25rem' }}
          >
            Otro:
            <input
              type="color"
              value={customTextColor}
              onChange={(e) => {
                setCustomTextColor(e.target.value);
                execCommand('foreColor', e.target.value);
              }}
              style={{ width: '24px', height: '24px', padding: 0, border: 'none', background: 'none', cursor: 'pointer' }}
            />
          </label>
          <button type="button" className="rich-email-tool-btn" onClick={() => setOpenPopover(null)} aria-label="Cerrar selector de color">
            <X size={14} />
          </button>
        </div>
      )}

      {openPopover === 'highlight' && (
        <div className="rich-email-popover">
          <span style={{ fontSize: '0.75rem', fontWeight: 600 }}>Resaltado:</span>
          {HIGHLIGHT_COLORS.map((c) => (
            <button
              key={c.value}
              type="button"
              className="rich-email-color-swatch"
              style={{ backgroundColor: c.value }}
              title={c.label}
              aria-label={`Resaltado ${c.label}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                applyHighlightColor(c.value);
                setOpenPopover(null);
              }}
            />
          ))}
          <button
            type="button"
            className="btn btn-outline"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              applyHighlightColor('transparent');
              setOpenPopover(null);
            }}
            style={{ padding: '0.18rem 0.45rem', fontSize: '0.72rem', minHeight: '24px' }}
          >
            Sin fondo
          </button>
          <label
            title="Resaltado personalizado"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', fontSize: '0.73rem', cursor: 'pointer' }}
          >
            Otro:
            <input
              type="color"
              value={customHighlightColor}
              onChange={(e) => {
                setCustomHighlightColor(e.target.value);
                applyHighlightColor(e.target.value);
              }}
              style={{ width: '24px', height: '24px', padding: 0, border: 'none', background: 'none', cursor: 'pointer' }}
            />
          </label>
          <button type="button" className="rich-email-tool-btn" onClick={() => setOpenPopover(null)} aria-label="Cerrar selector de resaltado">
            <X size={14} />
          </button>
        </div>
      )}

      {openPopover === 'table' && (
        <div className="rich-email-popover" style={{ alignItems: 'center', gap: '0.75rem' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
            <div
              className="rich-email-table-grid"
              onMouseLeave={() => setTableHover({ r: 0, c: 0 })}
              role="grid"
              aria-label="Seleccionar tamaño de tabla"
            >
              {Array.from({ length: 6 }, (_, rIdx) => (
                Array.from({ length: 6 }, (_, cIdx) => {
                  const r = rIdx + 1;
                  const c = cIdx + 1;
                  const highlighted = r <= tableHover.r && c <= tableHover.c;
                  return (
                    <button
                      key={`${r}-${c}`}
                      type="button"
                      className={`rich-email-table-cell${highlighted ? ' is-highlighted' : ''}`}
                      onMouseEnter={() => setTableHover({ r, c })}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleInsertTable(r, c)}
                      title={`Insertar tabla de ${r} × ${c}`}
                      aria-label={`Tabla ${r} filas por ${c} columnas`}
                    />
                  );
                })
              ))}
            </div>
            <span style={{ fontSize: '0.7rem', color: 'var(--color-text-muted)', textAlign: 'center', fontWeight: 600 }}>
              {tableHover.r > 0 ? `${tableHover.r} × ${tableHover.c}` : 'Selecciona cuadrícula'}
            </span>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.45rem' }}>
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
            <button type="button" className="btn btn-primary" onClick={() => handleInsertTable(tableRows, tableCols)} style={{ padding: '0.28rem 0.65rem', fontSize: '0.76rem', minHeight: '30px' }}>
              <Check size={14} /> Insertar
            </button>
            <button type="button" className="rich-email-tool-btn" onClick={() => setOpenPopover(null)} aria-label="Cerrar selector de tabla">
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {openPopover === 'symbols' && (
        <div className="rich-email-popover" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', flex: 1, minWidth: 0 }}>
            <span style={{ fontSize: '0.74rem', fontWeight: 600 }}>Insertar símbolo especial:</span>
            <div className="rich-email-symbol-grid">
              {SPECIAL_SYMBOLS.map((sym) => (
                <button
                  key={sym}
                  type="button"
                  className="rich-email-symbol-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleInsertSymbol(sym)}
                  title={`Insertar ${sym}`}
                >
                  {sym}
                </button>
              ))}
            </div>
          </div>
          <button type="button" className="rich-email-tool-btn" onClick={() => setOpenPopover(null)} aria-label="Cerrar símbolos especiales" style={{ alignSelf: 'flex-start' }}>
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

      {/* Área editable visual (siempre montada para conservar ref e historial) */}
      <div
        ref={editorRef}
        className={`rich-email-content${isDragging ? ' dragging' : ''}`}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label="Cuerpo del mensaje"
        data-placeholder={placeholder}
        style={{
          minHeight: `${minHeight}px`,
          display: editorMode === 'wysiwyg' ? 'block' : 'none'
        }}
        onInput={emitChange}
        onBlur={saveSelection}
        onKeyDown={handleEditorKeyDown}
        onKeyUp={saveSelection}
        onMouseUp={saveSelection}
        onPaste={handlePaste}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      />

      {/* Vista Código Fuente HTML */}
      {editorMode === 'source' && (
        <textarea
          ref={sourceTextareaRef}
          className="rich-email-source-textarea"
          aria-label="Código fuente HTML del correo"
          value={sourceCode}
          onChange={(e) => handleSourceChange(e.target.value)}
          onKeyDown={handleEditorKeyDown}
          style={{ minHeight: `${minHeight}px` }}
          spellCheck={false}
          placeholder="<p>Escribe o pega HTML sanitizado...</p>"
        />
      )}

      {/* Vista Texto Plano */}
      {editorMode === 'plain' && (
        <>
          <div style={{ padding: '0.35rem 0.9rem', fontSize: '0.72rem', color: 'var(--color-text-light)', backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.06)', borderBottom: '1px solid var(--color-border)' }}>
            Si solo previsualizas sin escribir, tus tablas y estilos HTML se conservan al volver a HTML. Si editas aquí, se enviará como texto plano.
          </div>
          <textarea
            ref={plainTextareaRef}
            className="rich-email-plain-textarea"
            aria-label="Cuerpo del mensaje en texto plano"
            value={plainTextCode}
            onChange={(e) => handlePlainTextChange(e.target.value)}
            onKeyDown={handleEditorKeyDown}
            style={{ minHeight: `${minHeight}px` }}
            placeholder="Escribe tu mensaje en texto plano..."
          />
        </>
      )}

      <div className="rich-email-hint">
        <span>
          {editorMode === 'source'
            ? 'Modo Código HTML: el contenido se sanitiza automáticamente al guardar o volver al editor visual.'
            : (editorMode === 'plain'
              ? 'Modo Texto Plano: se enviará sin estilos complejos.'
              : 'Pega tablas directo desde Excel/Word, capturas con Ctrl+V o suelta archivos aquí.')}
        </span>
        {typeof onShortcutSend === 'function' && (
          <span style={{ opacity: 0.85, fontWeight: 600 }}>Ctrl + Enter para enviar</span>
        )}
      </div>
    </div>
  );
};

export default RichEmailEditor;
