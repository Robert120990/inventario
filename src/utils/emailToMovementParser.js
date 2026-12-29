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

const isValidCalendarYmd = (year, month, day) => {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    (check.getUTCMonth() + 1) === month &&
    check.getUTCDate() === day
  );
};

const validateIsoDateStr = (isoStr) => {
  const m = String(isoStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const year = Number.parseInt(m[1], 10);
  const month = Number.parseInt(m[2], 10);
  const day = Number.parseInt(m[3], 10);
  if (!isValidCalendarYmd(year, month, day)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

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
  if (!isValidCalendarYmd(year, month, day)) return null;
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
      // Preservar celdas <td> vacías para no desplazar los índices de columnas mapeadas
      cells.push(stripTags(cellMatch[1]));
    }
    if (cells.length >= 3 && cells.some((c) => c !== '')) {
      rows.push(cells);
    }
  }
  return rows;
};

const parseStrictNumber = (token) => {
  let cleaned = String(token || '')
    .replace(/\s*(lbs?|libras?|unid(?:ades)?|cestas?|°\s*c|°c|c)\b/gi, '')
    .trim();
  if (!cleaned) return null;

  if (cleaned.includes(',') && cleaned.includes('.')) {
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      // Formato europeo/LATAM: 1.234,56 -> 1234.56
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      // Formato US: 1,234.56 -> 1234.56
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (cleaned.includes(',')) {
    const parts = cleaned.split(',');
    if (parts.length === 2 && /^\d{1,2}$/.test(parts[1])) {
      // Coma decimal (ej. 12,50 o -14,5 -> 12.50 / -14.5) sin inflar 100x
      cleaned = `${parts[0]}.${parts[1]}`;
    } else if (parts.slice(1).every((p) => /^\d{3}$/.test(p))) {
      // Separador de miles (ej. 9,982 o 1,250,000)
      cleaned = parts.join('');
    } else if (parts.length === 2 && /^\d+$/.test(parts[1])) {
      cleaned = `${parts[0]}.${parts[1]}`;
    } else {
      return null;
    }
  }

  if (!/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
};

const detectHeaderColumnMap = (cells) => {
  const map = {};
  let hits = 0;
  cells.forEach((rawCell, idx) => {
    const norm = normalizeText(rawCell);
    if (!norm || /^\d{4,}$/.test(norm)) return;
    if (map.sku === undefined && /^(?:cod(?:igo|\.)?|sku|clave|item|id\s*producto|material\s*id)\b/.test(norm)) {
      map.sku = idx;
      hits += 1;
    } else if (map.descripcion === undefined && /^(?:descripcion|producto|articulo|material|nombre(?:\s+del?\s+producto)?)\b/.test(norm)) {
      map.descripcion = idx;
      hits += 1;
    } else if (map.temp === undefined && /^(?:temp(?:eratura|\.)?|°c|grados)\b/.test(norm)) {
      map.temp = idx;
      hits += 1;
    } else if (map.unidades === undefined && /^(?:unid(?:ades|\.)?|cant(?:idad|\.)?|cajas|piezas|uds|pzs)\b/.test(norm)) {
      map.unidades = idx;
      hits += 1;
    } else if (map.libras === undefined && /^(?:libras|lbs?\.?|peso(?:\s+neto)?(?:\s*\(?lbs?\)?)?)\b/.test(norm)) {
      map.libras = idx;
      hits += 1;
    } else if (map.cestas === undefined && /^(?:cestas|canastas|bandejas|pallets?)\b/.test(norm)) {
      map.cestas = idx;
      hits += 1;
    }
  });
  return hits >= 2 ? map : null;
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

  return (cells, context = {}) => {
    const excluded = new Set(
      [context.equipment, context.refNumber, context.seal]
        .map((v) => normalizeText(v).replace(/[^a-z0-9]/g, ''))
        .filter(Boolean)
    );
    const headerMap = context.headerMap || null;

    const tryMatchCellSku = (cell, allowFusedSuffix = false) => {
      const tokens = String(cell || '').split(/[\s,;:/-]+/).filter(Boolean);
      for (const tok of tokens) {
        if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(tok) || /^\d{1,2}:\d{2}$/.test(tok)) continue;
        const clean = normalizeText(tok);
        const compact = clean.replace(/[^a-z0-9]/g, '');
        if (!compact || compact.length < 3) continue;
        if (excluded.has(compact)) continue;
        if (byExactSku.has(clean)) return { product: byExactSku.get(clean), matchedToken: tok };
        if (byCompactSku.has(compact)) return { product: byCompactSku.get(compact), matchedToken: tok };
        // Solo permitir SKU fusionado con texto (ej. "303000410MEDALLON") si el token contiene el SKU completo (>= 6 chars) y letras; nunca subcadenas inversas
        if (allowFusedSuffix && compact.length >= 7 && /[a-z]/.test(compact)) {
          for (const entry of catalog) {
            if (entry.compactSku.length >= 6 && compact.startsWith(entry.compactSku)) {
              return { product: entry.product, matchedToken: tok };
            }
          }
        }
      }
      return null;
    };

    // 1. Si hay columna SKU mapeada, priorizarla estrictamente
    if (headerMap && headerMap.sku !== undefined && headerMap.sku < cells.length) {
      const skuColMatch = tryMatchCellSku(cells[headerMap.sku], true);
      if (skuColMatch) return skuColMatch;
    }

    // 2. Coincidencia exacta de SKU en celdas candidatas (omitiendo columnas de metadatos/cantidades)
    for (let idx = 0; idx < cells.length; idx += 1) {
      if (headerMap && (idx === headerMap.temp || idx === headerMap.unidades || idx === headerMap.libras || idx === headerMap.cestas)) {
        continue;
      }
      const m = tryMatchCellSku(cells[idx], true);
      if (m) return m;
    }

    // 3. Coincidencia difusa por tokens significativos de descripción
    const descTargetText = headerMap && headerMap.descripcion !== undefined && cells[headerMap.descripcion]
      ? normalizeText(cells[headerMap.descripcion])
      : normalizeText(cells.join(' '));
    let bestMatch = null;
    let bestScore = 0;
    for (const entry of catalog) {
      if (entry.descTokens.length === 0) continue;
      let hits = 0;
      for (const dt of entry.descTokens) {
        if (descTargetText.includes(dt)) hits += 1;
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
    let foundDate = null;
    for (const isoMatch of combinedText.matchAll(/\b(20\d{2}-\d{2}-\d{2})\b/g)) {
      const validIso = validateIsoDateStr(isoMatch[1]);
      if (validIso) {
        foundDate = validIso;
        break;
      }
    }
    if (foundDate) {
      date = foundDate;
    } else {
      for (const dmyMatch of combinedText.matchAll(/\b(\d{1,2}[/-]\d{1,2}[/-]20\d{2})\b/g)) {
        const parsedIso = toIsoDateFromDmy(dmyMatch[1]);
        if (parsedIso) {
          date = parsedIso;
          break;
        }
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
  let headerMap = null;

  for (const cells of rawRowCandidates) {
    const rowLower = normalizeText(cells.join(' '));
    // Detectar y mapear encabezados de tabla (sku, descripcion, temp, unidades, libras, cestas)
    const detectedHeaders = detectHeaderColumnMap(cells);
    if (detectedHeaders) {
      headerMap = detectedHeaders;
      continue;
    }
    // Omitir encabezados genéricos sin números en primera columna
    if (/^(contenedor|equipo|codigo|sku|producto|descripcion|fecha)\b/.test(rowLower) && !/\d/.test(cells[0])) {
      continue;
    }

    // Completar metadatos faltantes desde la primera fila de datos (solo si no es tabla con encabezados explícitos de producto)
    if (!headerMap && !equipment && /^\d{4,6}$/.test(cells[0])) {
      equipment = cells[0];
    }
    if (!headerMap && !refNumber) {
      const docCandidate = cells.find((c) => /^\d{6,9}$/.test(c.trim()) && c.trim() !== equipment);
      if (docCandidate) refNumber = docCandidate.trim();
    }

    const matched = matcher(cells, { equipment, refNumber, seal, headerMap });

    // Extraer temperatura (negativa, 0, o positiva de cámara fría 0..+15/+25)
    let temperature = '';
    let tempCellIdx = -1;
    if (headerMap && headerMap.temp !== undefined && headerMap.temp < cells.length) {
      const rawTempCell = String(cells[headerMap.temp] || '').trim();
      if (rawTempCell) {
        const val = parseStrictNumber(rawTempCell);
        if (val !== null && val >= -45 && val <= 25) {
          temperature = val;
          tempCellIdx = headerMap.temp;
        }
      }
    }
    if (tempCellIdx === -1) {
      for (let idx = cells.length - 1; idx >= 0; idx -= 1) {
        const c = String(cells[idx] || '').trim();
        const isNegativeTemp = /^-\d+(?:[.,]\d+)?(?:\s*°?\s*c)?$/i.test(c);
        const isSignedPositiveTemp = /^\+\d+(?:[.,]\d+)?(?:\s*°?\s*c)?$/i.test(c);
        const isExplicitUnitTemp = /^[+-]?\d+(?:[.,]\d+)?\s*(?:°\s*c?|c)$/i.test(c);
        if (isNegativeTemp || isSignedPositiveTemp || isExplicitUnitTemp) {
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
    }

    let qtyUnits = '';
    let qtyPounds = '';
    let qtyBaskets = '';
    let hasMappedQty = false;

    if (headerMap) {
      if (headerMap.unidades !== undefined && headerMap.unidades < cells.length) {
        const n = parseStrictNumber(cells[headerMap.unidades]);
        if (n !== null && n > 0) {
          qtyUnits = Math.round(n);
          hasMappedQty = true;
        }
      }
      if (headerMap.libras !== undefined && headerMap.libras < cells.length) {
        const n = parseStrictNumber(cells[headerMap.libras]);
        if (n !== null && n > 0) {
          qtyPounds = Number(n.toFixed(3));
          hasMappedQty = true;
        }
      }
      if (headerMap.cestas !== undefined && headerMap.cestas < cells.length) {
        const n = parseStrictNumber(cells[headerMap.cestas]);
        if (n !== null && n > 0) {
          qtyBaskets = Math.round(n);
          hasMappedQty = true;
        }
      }
    }

    const numericPool = [];
    if (!hasMappedQty) {
      // Extraer cantidades numéricas después de temperatura o al final de la fila
      const scanStart = tempCellIdx >= 0 ? tempCellIdx + 1 : Math.max(0, cells.length - 5);
      for (let idx = scanStart; idx < cells.length; idx += 1) {
        const rawCell = String(cells[idx] || '').trim();
        if (!rawCell) continue;
        if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(rawCell) || /^\d{1,2}:\d{2}$/.test(rawCell)) continue;
        if (rawCell === equipment || rawCell === refNumber) continue;
        if (matched?.matchedToken && rawCell === matched.matchedToken) continue;
        const num = parseStrictNumber(rawCell);
        if (num !== null && num > 0) {
          numericPool.push(num);
        }
      }

      // Si no hubo números tras temperatura pero sí hubo match de producto, explorar otras celdas numéricas razonables
      if (numericPool.length === 0 && matched) {
        for (const rawCell of cells) {
          const trimmed = String(rawCell || '').trim();
          if (!trimmed) continue;
          if (trimmed === equipment || trimmed === refNumber || trimmed === matched.matchedToken) continue;
          if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(trimmed) || /^\d{1,2}:\d{2}$/.test(trimmed)) continue;
          const num = parseStrictNumber(trimmed);
          if (num !== null && num > 0 && num < 500000) {
            numericPool.push(num);
          }
        }
      }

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
    }

    if (!matched && !hasMappedQty && (numericPool.length < 2 || temperature === '')) {
      continue;
    }

    if (matched) matchedItemsCount += 1;

    const mappedDescCell = headerMap && headerMap.descripcion !== undefined ? cells[headerMap.descripcion] : '';
    const fallbackLabel = mappedDescCell || cells.find((c) => /[a-z]{4,}/i.test(c) && !/cestas|traslado|guate/i.test(c)) || '';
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
