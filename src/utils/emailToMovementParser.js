/**
 * Parser inteligente que analiza correos corporativos de recepción / retiro de contenedores
 * (tablas HTML o texto plano) y construye un borrador prellenado para MovementForm.
 */

const normalizeText = (value) => String(value ?? '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .trim();

const decodeHtmlEntities = (str) => String(str ?? '')
  .replace(/&nbsp;/gi, ' ')
  .replace(/&amp;/gi, '&')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"')
  .replace(/&#39;|&apos;/gi, "'")
  .replace(/&deg;/gi, '°')
  .replace(/&ordm;/gi, '°');

const stripTags = (html) => decodeHtmlEntities(String(html || ''))
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<br\s*\/?>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const toIsoDateFromDmy = (dmy) => {
  const m = String(dmy || '').match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (!m) return null;
  let day = Number.parseInt(m[1], 10);
  let month = Number.parseInt(m[2], 10);
  let year = Number.parseInt(m[3], 10);
  if (year < 100) year += 2000;
  if (month > 12 && day <= 12) {
    // Formato MM/DD/YYYY invertido
    const tmp = day;
    day = month;
    month = tmp;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2000 || year > 2100) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

const extractTableRows = (rawHtml) => {
  if (!rawHtml || !/<tr[\s>]/i.test(rawHtml)) return [];
  const rows = [];
  const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;
  while ((trMatch = trRegex.exec(rawHtml)) !== null) {
    const rowHtml = trMatch[1];
    const cells = [];
    const cellRegex = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let cellMatch;
    while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
      const text = stripTags(cellMatch[1]);
      if (text !== '') cells.push(text);
    }
    if (cells.length >= 3) {
      rows.push(cells);
    }
  }
  return rows;
};

const parseStrictNumber = (token) => {
  const cleaned = String(token || '')
    .replace(/,/g, '')
    .replace(/\s*(lbs?|libras?|unid(?:ades)?|cestas?|°\s*c|°c|c)\b/gi, '')
    .trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
};

const buildProductMatcher = (products = []) => {
  const byExactSku = new Map();
  const byCompactSku = new Map();
  const catalog = [];

  for (const p of (Array.isArray(products) ? products : [])) {
    if (!p || !p.id) continue;
    const rawSku = String(p.sku || '').trim();
    const normSku = normalizeText(rawSku);
    const compactSku = normSku.replace(/[^a-z0-9]/g, '');
    if (normSku) byExactSku.set(normSku, p);
    if (compactSku) byCompactSku.set(compactSku, p);
    const descTokens = normalizeText(p.description || '')
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3);
    catalog.push({ product: p, normSku, compactSku, descTokens });
  }

  return (cells) => {
    const joined = normalizeText(cells.join(' '));
    // 1. Coincidencia exacta o por subcadena de SKU numérico/alfanumérico
    for (const cell of cells) {
      const tokens = String(cell || '').split(/[\s,;:/-]+/).filter(Boolean);
      for (const tok of tokens) {
        const clean = normalizeText(tok);
        const compact = clean.replace(/[^a-z0-9]/g, '');
        if (!compact || compact.length < 3) continue;
        if (byExactSku.has(clean)) return { product: byExactSku.get(clean), matchedToken: tok };
        if (byCompactSku.has(compact)) return { product: byCompactSku.get(compact), matchedToken: tok };
        // Manejar casos donde una celda fusionó dígitos o prefijo con el SKU (ej. "3303000410" o "303000410MEDALLON")
        if (compact.length >= 6) {
          for (const entry of catalog) {
            if (entry.compactSku.length >= 5 && (compact.includes(entry.compactSku) || entry.compactSku.includes(compact))) {
              return { product: entry.product, matchedToken: tok };
            }
          }
        }
      }
    }

    // 2. Coincidencia difusa por tokens significativos de descripción
    let bestMatch = null;
    let bestScore = 0;
    for (const entry of catalog) {
      if (entry.descTokens.length === 0) continue;
      let hits = 0;
      for (const dt of entry.descTokens) {
        if (joined.includes(dt)) hits += 1;
      }
      const ratio = hits / entry.descTokens.length;
      if (hits >= 2 && ratio >= 0.5 && ratio > bestScore) {
        bestScore = ratio;
        bestMatch = entry.product;
      }
    }
    return bestMatch ? { product: bestMatch, matchedToken: '' } : null;
  };
};

const resolveDocumentType = (fullText, documentTypes = []) => {
  const norm = normalizeText(fullText);
  const available = Array.isArray(documentTypes) ? documentTypes : [];
  for (const dt of available) {
    const n = normalizeText(dt);
    if (n && norm.includes(n)) return dt;
  }
  if (/comp(?:\.|robante)?\s*de\s*trasl|traslado|transferencia/.test(norm)) {
    const match = available.find((d) => /trasl|transfer|remisi/i.test(d));
    if (match) return match;
    return 'Comprobante de Traslado';
  }
  if (/nota\s*de\s*remisi/.test(norm)) {
    const match = available.find((d) => /remisi/i.test(d));
    if (match) return match;
  }
  if (/factura|ccf|dte/.test(norm)) {
    const match = available.find((d) => /factura|ccf/i.test(d));
    if (match) return match;
  }
  return available[0] || 'Factura';
};

/**
 * Analiza un objeto `emailDetail` (`{ subject, text, html, date }`) y devuelve un borrador listo
 * para prellenar `MovementForm` junto con métricas de extracción.
 */
export function parseEmailToMovementDraft(emailDetail = {}, products = [], documentTypes = []) {
  const subject = String(emailDetail?.subject || '').trim();
  const rawHtml = String(emailDetail?.html || '');
  const plainFromHtml = rawHtml ? stripTags(rawHtml) : '';
  const rawText = String(emailDetail?.text || '').trim();
  const combinedText = `${subject}\n${rawText || plainFromHtml}`;
  const normCombined = normalizeText(combinedText);

  // 1. Detectar Entrada ('in') o Salida ('out')
  let type = 'out';
  const hasOutSignal = /\b(retiro|salida|despacho|envio|entrega|orden\s+de\s+salida)\b/.test(normCombined);
  const hasInSignal = /\b(ingreso|recepcion|entrada|recibido|arribo|descarga)\b/.test(normCombined);
  if (hasInSignal && !hasOutSignal) {
    type = 'in';
  } else if (hasOutSignal && !hasInSignal) {
    type = 'out';
  } else if (/\bcontenedor\b/.test(normCombined)) {
    type = 'in';
  }

  // 2. Extraer equipo / contenedor / placa
  let equipment = '';
  const containerMatch = combinedText.match(/contenedor\s*(?:n[°º#.]*\s*|no\.?\s*)?([a-z0-9-]{3,20})/i);
  if (containerMatch) {
    equipment = containerMatch[1].trim();
  } else {
    const placaMatch = combinedText.match(/(?:placa|equipo|furg[oó]n|cami[oó]n)\s*[:#-]?\s*([a-z0-9-]{3,20})/i);
    if (placaMatch) equipment = placaMatch[1].trim();
  }

  // 3. Extraer marchamo y transportista / ruta
  let seal = '';
  const sealMatch = combinedText.match(/(?:marchamo|sello|precinto)\s*[:#-]?\s*([a-z0-9-]{3,24})/i);
  if (sealMatch) seal = sealMatch[1].trim();

  let carrier = '';
  const carrierMatch = combinedText.match(/(?:transportista|piloto|motorista|chofer|ruta)\s*[:#-]\s*([^\r\n|;]{3,60})/i);
  if (carrierMatch) {
    carrier = carrierMatch[1].trim();
  } else {
    const routeCode = combinedText.match(/\b([A-Z]{2,3}-\d{2,5})\b/);
    if (routeCode) carrier = routeCode[1];
  }

  // 4. Extraer fecha operativa y horarios (HH:MM) usando fecha local (sin desfase UTC)
  const formatLocalYmd = (dt) => {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };
  const fallbackDate = (() => {
    const d = emailDetail?.date ? new Date(emailDetail.date) : new Date();
    if (Number.isNaN(d.getTime())) return formatLocalYmd(new Date());
    return formatLocalYmd(d);
  })();

  let date = fallbackDate;
  let timeStart = '';
  let timeEnd = '';

  const dateWithTimeMatch = combinedText.match(/(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\s+(\d{1,2}:\d{2})(?:\s+(\d{1,2}:\d{2}))?/);
  if (dateWithTimeMatch) {
    const parsedIso = toIsoDateFromDmy(dateWithTimeMatch[1]);
    if (parsedIso) date = parsedIso;
    timeStart = dateWithTimeMatch[2].padStart(5, '0');
    if (dateWithTimeMatch[3]) timeEnd = dateWithTimeMatch[3].padStart(5, '0');
  } else {
    const isoMatch = combinedText.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
    if (isoMatch) {
      date = isoMatch[1];
    } else {
      const dmyMatch = combinedText.match(/\b(\d{1,2}[/-]\d{1,2}[/-]20\d{2})\b/);
      if (dmyMatch) {
        const parsedIso = toIsoDateFromDmy(dmyMatch[1]);
        if (parsedIso) date = parsedIso;
      }
    }
    const times = Array.from(combinedText.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g))
      .map((m) => `${m[1].padStart(2, '0')}:${m[2]}`);
    if (times[0]) timeStart = times[0];
    if (times[1] && times[1] !== times[0]) timeEnd = times[1];
  }

  // 5. Extraer tipo y número de referencia
  const refType = resolveDocumentType(combinedText, documentTypes);
  let refNumber = '';
  const refMatch = combinedText.match(/(?:traslado|trasclado|remisi[oó]n|factura|documento|referencia|gu[ií]a|orden)\s*(?:n[°º#.:-]*\s*)?(\d{4,12})/i);
  if (refMatch) {
    refNumber = refMatch[1];
  }

  // 6. Extraer filas de productos (priorizando tablas HTML, con fallback a texto estructurado)
  const matcher = buildProductMatcher(products);
  const tableRows = extractTableRows(rawHtml);
  const rawRowCandidates = tableRows.length > 0
    ? tableRows
    : combinedText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length >= 10)
      .map((line) => line.split(/\t|\s{2,}|\|/).map((c) => c.trim()).filter(Boolean))
      .filter((cells) => cells.length >= 3);

  const extractedItems = [];
  let matchedItemsCount = 0;

  for (const cells of rawRowCandidates) {
    const rowLower = normalizeText(cells.join(' '));
    // Omitir encabezados de tabla
    if (/^(contenedor|equipo|codigo|sku|producto|descripcion|fecha)\b/.test(rowLower) && !/\d/.test(cells[0])) {
      continue;
    }

    // Completar metadatos faltantes desde la primera fila de datos
    if (!equipment && /^\d{4,6}$/.test(cells[0])) {
      equipment = cells[0];
    }
    if (!refNumber) {
      const docCandidate = cells.find((c) => /^\d{6,9}$/.test(c.trim()) && c.trim() !== equipment);
      if (docCandidate) refNumber = docCandidate.trim();
    }

    const matched = matcher(cells);
    // Buscar temperatura negativa (ej. -14, -15.4, -13.2) o explícita con °C
    let temperature = '';
    let tempCellIdx = -1;
    for (let idx = cells.length - 1; idx >= 0; idx -= 1) {
      const c = String(cells[idx] || '').trim();
      if (/^-\d+(?:\.\d+)?(?:\s*°?\s*c)?$/i.test(c) || /^-?\d+(?:\.\d+)?\s*°\s*c$/i.test(c)) {
        const val = parseStrictNumber(c);
        if (val !== null && val >= -45 && val <= 25) {
          // Evitar confundir el setpoint de contenedor (-20 en columna 1) con temperatura del producto si hay otra más adelante
          if (idx <= 2 && cells.length > 6 && tempCellIdx === -1) {
            continue;
          }
          temperature = val;
          tempCellIdx = idx;
          break;
        }
      }
    }

    // Extraer cantidades numéricas después de temperatura o al final de la fila
    const numericPool = [];
    const scanStart = tempCellIdx >= 0 ? tempCellIdx + 1 : Math.max(0, cells.length - 5);
    for (let idx = scanStart; idx < cells.length; idx += 1) {
      const rawCell = String(cells[idx] || '').trim();
      if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(rawCell) || /^\d{1,2}:\d{2}$/.test(rawCell)) continue;
      if (rawCell === equipment || rawCell === refNumber) continue;
      const num = parseStrictNumber(rawCell);
      if (num !== null && num > 0) {
        numericPool.push(num);
      }
    }

    // Si no hubo números tras temperatura pero sí hubo match de producto, explorar otras celdas numéricas razonables
    if (numericPool.length === 0 && matched) {
      for (const rawCell of cells) {
        const trimmed = String(rawCell || '').trim();
        if (trimmed === equipment || trimmed === refNumber || trimmed === matched.matchedToken) continue;
        if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(trimmed) || /^\d{1,2}:\d{2}$/.test(trimmed)) continue;
        const num = parseStrictNumber(trimmed);
        if (num !== null && num > 0 && num < 500000) {
          numericPool.push(num);
        }
      }
    }

    if (!matched && (numericPool.length < 2 || temperature === '')) {
      continue;
    }

    let qtyUnits = '';
    let qtyPounds = '';
    let qtyBaskets = '';

    if (numericPool.length >= 3) {
      qtyUnits = Math.round(numericPool[0]);
      qtyPounds = Number(numericPool[1].toFixed(3));
      qtyBaskets = Math.round(numericPool[2]);
    } else if (numericPool.length === 2) {
      qtyUnits = Math.round(numericPool[0]);
      qtyPounds = Number(numericPool[1].toFixed(3));
    } else if (numericPool.length === 1) {
      qtyUnits = Math.round(numericPool[0]);
    }

    if (matched) matchedItemsCount += 1;

    const fallbackLabel = cells.find((c) => /[a-z]{4,}/i.test(c) && !/cestas|traslado|guate/i.test(c)) || '';
    extractedItems.push({
      productId: matched?.product?.id || '',
      sku: matched?.product?.sku || '',
      searchQuery: matched?.product
        ? `${matched.product.sku} - ${matched.product.description}`
        : fallbackLabel.slice(0, 80),
      temperature: temperature !== '' ? temperature : '',
      qtyUnits: qtyUnits || '',
      qtyPounds: qtyPounds || '',
      qtyBaskets: qtyBaskets || ''
    });
  }

  const finalItems = extractedItems.length > 0
    ? extractedItems
    : [{ productId: '', searchQuery: '', temperature: '', qtyUnits: '', qtyPounds: '', qtyBaskets: '' }];

  const draft = {
    type,
    equipment,
    carrier,
    seal,
    refType,
    refNumber,
    date,
    timeStart,
    timeEnd,
    items: finalItems,
    services: [],
    _fromEmailSubject: subject || '(Sin asunto)',
    _fromEmailSender: emailDetail?.from?.[0]?.address || emailDetail?.from?.[0]?.name || ''
  };

  return {
    draft,
    stats: {
      matchedItemsCount,
      totalExtractedRows: extractedItems.length,
      detectedType: type,
      hasMetadata: Boolean(equipment || refNumber || timeStart)
    }
  };
}
