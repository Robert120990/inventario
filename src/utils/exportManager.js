import { formatDate, formatPrice, formatCurrency, toLocalDateISO, round2 } from './formatUtils.js';
import { CONTRACT_INFO, resolveServiceDetails } from './contractRates.js';

/**
 * Convierte un Uint8Array a Base64 por bloques para evitar stack overflow en archivos grandes.
 */
export const uint8ArrayToBase64 = (bytes) => {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const chunkSize = 8192;
  let binary = '';
  for (let i = 0; i < arr.length; i += chunkSize) {
    binary += String.fromCharCode(...arr.subarray(i, i + chunkSize));
  }
  return btoa(binary);
};

export const stringUtf8ToBase64 = (str) => {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  return { contentBase64: uint8ArrayToBase64(bytes), size: bytes.byteLength };
};

export const blobToBase64 = async (blob) => {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  return { contentBase64: uint8ArrayToBase64(bytes), size: bytes.byteLength };
};

/**
 * Prevención de inyección de fórmulas en hojas de cálculo (CSV/Excel Formula Injection - CWE-1236)
 * Preserva literales numéricos simples como "-18.5" sin alterarlos.
 */
export const sanitizeSpreadsheetCell = (val) => {
  if (typeof val !== 'string') return val;
  const trimmedStart = val.trimStart();
  if (
    (/^[=+\-@\t\r]/.test(val) || /^[=+\-@]/.test(trimmedStart)) &&
    !/^-?\d+(\.\d+)?$/.test(trimmedStart.trimEnd())
  ) {
    return `'${val}`;
  }
  return val;
};

let _cachedXLSX = null;

/**
 * Carga perezosa (on-demand) del motor de Excel xlsx-js-style
 * Evita incluir ~1.2 MB en el bundle inicial de la aplicación.
 */
export const getXLSX = async () => {
  if (!_cachedXLSX) {
    const mod = await import('xlsx-js-style');
    _cachedXLSX = mod.default || mod;
  }
  return _cachedXLSX;
};

// ==========================================
// PALETA DE COLORES Y ESTILOS CORPORATIVOS (EXCEL)
// ==========================================
const PALETTE = {
  NAVY_HEADER: '0F172A',      // Slate 900 - Banners principales
  NAVY_SUBHEADER: '1E3A8A',   // Blue 900 - Cabeceras de tabla institucional
  ACCENT_BLUE: '2563EB',      // Blue 600 - Acentos y totales
  ACCENT_CYAN: '0284C7',      // Sky 600 - Productos Congelados (-18°C)
  ACCENT_PURPLE: '6D28D9',    // Purple 700 - Productos Preparados / Cestas
  ACCENT_AMBER: 'B45309',     // Amber 700 - Servicios Extraordinarios
  CARD_BG: 'F1F5F9',          // Slate 100 - Fondo de tarjetas y metadatos
  BORDER_LIGHT: 'E2E8F0',     // Slate 200 - Bordes finos de celdas de datos
  BORDER_MEDIUM: 'CBD5E1',    // Slate 300 - Bordes de tarjetas y separadores
  BORDER_DARK: '0F172A',      // Slate 900 - Bordes de cierre contable
  ZEBRA_EVEN: 'FFFFFF',       // Blanco puro
  ZEBRA_ODD: 'F8FAFC',        // Slate 50 - Sombra tenue para filas alternas
  ZEBRA_CYAN_ODD: 'F0F9FF',   // Sky 50 - Sombra tenue para congelados
  ZEBRA_PURPLE_ODD: 'FAF5FF', // Purple 50 - Sombra tenue para preparados
  ZEBRA_AMBER_ODD: 'FFFBEB',  // Amber 50 - Sombra tenue para servicios
  TEXT_DARK: '0F172A',        // Texto oscuro principal
  TEXT_WHITE: 'FFFFFF',       // Texto blanco para cabeceras oscuras
  TEXT_MUTED: '64748B',       // Texto secundario / gris
  TOTAL_BG: 'E2E8F0',         // Slate 200 para subtotales
  GRAND_TOTAL_BG: '1E3A8A',   // Azul marino profundo para Gran Total
  GRAND_TOTAL_TEXT: 'FFFFFF'
};

const FONT_NAME = 'Calibri';

const thinBorder = {
  top: { style: 'thin', color: { rgb: PALETTE.BORDER_LIGHT } },
  bottom: { style: 'thin', color: { rgb: PALETTE.BORDER_LIGHT } },
  left: { style: 'thin', color: { rgb: PALETTE.BORDER_LIGHT } },
  right: { style: 'thin', color: { rgb: PALETTE.BORDER_LIGHT } }
};

const mediumBorder = {
  top: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } },
  bottom: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } },
  left: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } },
  right: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } }
};

const subtotalBorder = {
  top: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } },
  bottom: { style: 'double', color: { rgb: PALETTE.BORDER_DARK } },
  left: { style: 'thin', color: { rgb: PALETTE.BORDER_LIGHT } },
  right: { style: 'thin', color: { rgb: PALETTE.BORDER_LIGHT } }
};

const grandTotalBorder = {
  top: { style: 'medium', color: { rgb: PALETTE.BORDER_DARK } },
  bottom: { style: 'double', color: { rgb: PALETTE.BORDER_DARK } },
  left: { style: 'medium', color: { rgb: PALETTE.BORDER_DARK } },
  right: { style: 'medium', color: { rgb: PALETTE.BORDER_DARK } }
};

/**
 * Clase constructora de hojas de cálculo estilizadas y estructuradas
 */
export class StyledSheetBuilder {
  constructor(xlsxInstance) {
    this.XLSX = xlsxInstance;
    this.ws = {};
    this.currentRow = 0;
    this.merges = [];
    this.colWidths = [];
    this.rowHeights = [];
  }

  setColWidths(widths) {
    this.colWidths = widths.map(w => ({ wch: w }));
  }

  setRowHeight(r, hpt) {
    this.rowHeights[r] = { hpt };
  }

  setCell(r, c, val, opt = {}) {
    const ref = this.XLSX.utils.encode_cell({ r, c });
    let t = 's';
    let v = val;
    if (typeof val === 'number') {
      t = 'n';
    } else if (val === null || val === undefined) {
      v = '';
    } else {
      v = sanitizeSpreadsheetCell(String(val));
    }
    const cell = { v, t };
    if (opt.z) cell.z = opt.z;
    if (opt.s) cell.s = opt.s;
    this.ws[ref] = cell;
    return cell;
  }

  mergeRange(r1, c1, r2, c2, val, style, numFmt = null) {
    this.merges.push({ s: { r: r1, c: c1 }, e: { r: r2, c: c2 } });
    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) {
        const v = (r === r1 && c === c1) ? val : '';
        this.setCell(r, c, v, { s: style, z: numFmt });
      }
    }
  }

  addBanner(mainTitle, subTitle, totalCols = 9, accentColor = PALETTE.NAVY_SUBHEADER) {
    this.setRowHeight(this.currentRow, 28);
    this.mergeRange(this.currentRow, 0, this.currentRow, totalCols - 1, mainTitle, {
      font: { name: FONT_NAME, sz: 13, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
      fill: { fgColor: { rgb: PALETTE.NAVY_HEADER } },
      alignment: { horizontal: 'center', vertical: 'center' }
    });
    this.currentRow++;

    if (subTitle) {
      this.setRowHeight(this.currentRow, 22);
      this.mergeRange(this.currentRow, 0, this.currentRow, totalCols - 1, subTitle, {
        font: { name: FONT_NAME, sz: 10.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
        fill: { fgColor: { rgb: accentColor } },
        alignment: { horizontal: 'center', vertical: 'center' }
      });
      this.currentRow++;
    }
  }

  addEmptyRow(height = 12) {
    this.setRowHeight(this.currentRow, height);
    this.currentRow++;
  }

  build(maxCol = 9) {
    this.ws['!ref'] = this.XLSX.utils.encode_range({
      s: { r: 0, c: 0 },
      e: { r: Math.max(0, this.currentRow - 1), c: maxCol - 1 }
    });
    if (this.merges.length > 0) this.ws['!merges'] = this.merges;
    if (this.colWidths.length > 0) this.ws['!cols'] = this.colWidths;
    if (this.rowHeights.length > 0) this.ws['!rows'] = this.rowHeights;
    this.ws['!views'] = [{ showGridLines: true }];
    return this.ws;
  }
}

/**
 * Descarga universal y segura de archivos en cualquier navegador
 */
const downloadFile = (blob, filename) => {
  try {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', filename);
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      if (document.body.contains(link)) {
        document.body.removeChild(link);
      }
      URL.revokeObjectURL(url);
    }, 500);
  } catch (err) {
    console.error('Error al descargar archivo:', err);
    throw err;
  }
};

/**
 * Exporta (o retorna en memoria para adjuntar por correo) un libro XLSX nativo de Microsoft Excel con estilos
 */
export const downloadXLSX = async (workbook, filename, { returnFile = false } = {}) => {
  try {
    const XLSX = await getXLSX();
    const wbout = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
    const safeFilename = filename.endsWith('.xlsx') ? filename : `${filename}.xlsx`;
    if (returnFile) {
      const bytes = wbout instanceof Uint8Array ? wbout : new Uint8Array(wbout);
      return {
        filename: safeFilename,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        contentBase64: uint8ArrayToBase64(bytes),
        size: bytes.byteLength
      };
    }
    const blob = new Blob([wbout], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    downloadFile(blob, safeFilename);
  } catch (err) {
    console.error('Error en downloadXLSX:', err);
    throw err;
  }
};

/**
 * Convierte un arreglo de filas de texto a CSV con BOM UTF-8 y descarga (o retorna en memoria)
 */
export const downloadCSV = (csvRows, filename, { returnFile = false } = {}) => {
  try {
    const csvContent = '\uFEFF' + csvRows.join('\r\n');
    const safeFilename = filename.endsWith('.csv') ? filename : `${filename}.csv`;
    if (returnFile) {
      const { contentBase64, size } = stringUtf8ToBase64(csvContent);
      return {
        filename: safeFilename,
        contentType: 'text/csv;charset=utf-8',
        contentBase64,
        size
      };
    }
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    downloadFile(blob, safeFilename);
  } catch (err) {
    console.error('Error en downloadCSV:', err);
    throw err;
  }
};

/**
 * Escapa valores para CSV
 */
export const escapeCsvCell = (val) => {
  if (val === null || val === undefined) return '';
  const str = typeof val === 'number' ? String(val) : sanitizeSpreadsheetCell(String(val));
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r') || str.includes(';')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

/**
 * EXPORTADOR ESPECIALIZADO: CUADRO CLIENTE CUARTO FRÍO (Resumen Diario)
 * Formato ejecutivo con diseño corporativo, métricas y liquidación diaria para cliente.
 */
export const exportCuadroClienteCuartoFrio = async ({
  clientName = 'Avícola Salvadoreña S.A. DE C.V.',
  startDate,
  endDate,
  dailyRows = [],
  congeladosRows = [],
  preparadosRows = [],
  showCongelados,
  showPreparados,
  extraServices = [],
  totals = {},
  format = 'xlsx', // 'xlsx' | 'csv'
  returnFile = false
}) => {
  const safeStart = startDate ? String(startDate) : toLocalDateISO();
  const safeEnd = endDate ? String(endDate) : toLocalDateISO();
  const formattedStart = formatDate(safeStart);
  const formattedEnd = formatDate(safeEnd);
  const title = 'PROCESO DE FACTURACION POR ALMACENAMIENTO CONGELADO (-18°C) Y SERVICIOS EXTRAORDINARIOS';

  // Si no se pasaron arrays específicos, usar dailyRows como fallback
  const congRows = congeladosRows.length > 0 ? congeladosRows : (dailyRows.filter(r => r.unitType === 'pounds' || r.categoria === 'Congelados'));
  const prepRows = preparadosRows.length > 0 ? preparadosRows : (dailyRows.filter(r => r.unitType === 'baskets' || r.categoria === 'Preparados'));
  const fallbackRows = (congRows.length === 0 && prepRows.length === 0) ? dailyRows : [];

  const includeCongelados = showCongelados !== undefined
    ? Boolean(showCongelados)
    : (congRows.length > 0 || fallbackRows.length === 0);
  const includePreparados = showPreparados !== undefined
    ? Boolean(showPreparados)
    : (prepRows.length > 0 || fallbackRows.length === 0);

  // Totales Congelados (Libras)
  const congInvInicial = includeCongelados ? congRows.reduce((acc, r) => acc + Number(r.stockInicial || 0), 0) : 0;
  const congEntradas = includeCongelados ? congRows.reduce((acc, r) => acc + Number(r.entradas || 0), 0) : 0;
  const congSalidas = includeCongelados ? congRows.reduce((acc, r) => acc + Number(r.salidas || 0), 0) : 0;
  const congLibrasAcum = includeCongelados ? congRows.reduce((acc, r) => acc + Number(r.stockFinal || 0), 0) : 0;
  const congAlmacenaje = includeCongelados ? round2(congRows.reduce((acc, r) => acc + Number(r.totalMonto || 0), 0)) : 0;

  // Totales Preparados (Cestas)
  const prepInvInicial = includePreparados ? prepRows.reduce((acc, r) => acc + Number(r.stockInicial || 0), 0) : 0;
  const prepEntradas = includePreparados ? prepRows.reduce((acc, r) => acc + Number(r.entradas || 0), 0) : 0;
  const prepSalidas = includePreparados ? prepRows.reduce((acc, r) => acc + Number(r.salidas || 0), 0) : 0;
  const prepCestasAcum = includePreparados ? prepRows.reduce((acc, r) => acc + Number(r.stockFinal || 0), 0) : 0;
  const prepAlmacenaje = includePreparados ? round2(prepRows.reduce((acc, r) => acc + Number(r.totalMonto || 0), 0)) : 0;

  // Fallback Totales
  const fbAlmacenaje = round2(fallbackRows.reduce((acc, r) => acc + Number(r.totalMonto || 0), 0));

  // Totales de servicios
  const resolvedServices = (extraServices || []).map(resolveServiceDetails);
  const totalServiciosQty = resolvedServices.reduce((acc, s) => {
    const q = s.quantity !== undefined && s.quantity !== null && s.quantity !== ''
      ? Number(s.quantity)
      : (Number(s.value || 0) > 0 ? 1 : 0);
    return acc + (Number.isFinite(q) ? q : 0);
  }, 0);
  const totalServiciosValor = round2(resolvedServices.reduce((acc, s) => acc + round2(s.value), 0));

  const rawRatePounds = congRows[0]?.precio;
  const ratePounds = (rawRatePounds !== null && rawRatePounds !== undefined && rawRatePounds !== '' && Number.isFinite(Number(rawRatePounds)))
    ? Number(rawRatePounds)
    : Number(CONTRACT_INFO.defaultStorageRatePounds ?? 0.001);
  const rawRateBaskets = prepRows[0]?.precio;
  const rateBaskets = (rawRateBaskets !== null && rawRateBaskets !== undefined && rawRateBaskets !== '' && Number.isFinite(Number(rawRateBaskets)))
    ? Number(rawRateBaskets)
    : Number(CONTRACT_INFO.defaultStorageRateBaskets ?? 0.038);
  const ivaRate = Number(CONTRACT_INFO.ivaRate ?? 0.13);
  const ivaPercent = Math.round(ivaRate * 100);

  const totalAlmacenajeGeneral = round2(totals.totalAlmacenaje ?? (congAlmacenaje + prepAlmacenaje + fbAlmacenaje));
  const subtotal = round2(totals.subtotal ?? (totalAlmacenajeGeneral + totalServiciosValor));
  const iva = round2(totals.iva ?? (subtotal * ivaRate));
  const totalGeneral = round2(totals.totalGeneral ?? (subtotal + iva));

  if (format === 'xlsx') {
    const XLSX = await getXLSX();
    const builder = new StyledSheetBuilder(XLSX);
    const totalCols = 8;
    builder.setColWidths([14, 38, 16, 15, 15, 16, 14, 16]);

    // 1. Banner Principal
    builder.addBanner(
      'INVERSIONES LIL, S.A. DE C.V. · CUARTO FRÍO SAN MARTÍN',
      title,
      totalCols,
      PALETTE.ACCENT_CYAN
    );
    builder.addEmptyRow(8);

    // 2. Metadatos del Corte
    const rMeta = builder.currentRow;
    builder.setRowHeight(rMeta, 20);
    builder.mergeRange(rMeta, 0, rMeta, 0, 'Cliente:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta, 1, rMeta, 4, clientName, {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta, 5, rMeta, 5, 'Rango Térmico:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta, 6, rMeta, 7, '-18°C a -20°C', {
      font: { name: FONT_NAME, sz: 10, bold: false, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.currentRow++;

    const rMeta2 = builder.currentRow;
    builder.setRowHeight(rMeta2, 20);
    builder.mergeRange(rMeta2, 0, rMeta2, 0, 'Período:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta2, 1, rMeta2, 4, `${formattedStart} al ${formattedEnd}`, {
      font: { name: FONT_NAME, sz: 10, bold: false, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta2, 5, rMeta2, 5, 'Fecha Emisión:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta2, 6, rMeta2, 7, formatDate(toLocalDateISO()), {
      font: { name: FONT_NAME, sz: 10, bold: false, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.currentRow++;
    builder.addEmptyRow(12);

    // 3. Tarjetas KPI
    const kpiTop = {
      font: { name: FONT_NAME, sz: 9, bold: true, color: { rgb: PALETTE.TEXT_MUTED } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: { top: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } }, left: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } }, right: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } } }
    };
    const kpiBottom = {
      font: { name: FONT_NAME, sz: 11.5, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: { bottom: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } }, left: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } }, right: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } } }
    };

    builder.setRowHeight(builder.currentRow, 18);
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 1, 'ALMACENAJE CONGELADO', kpiTop);
    builder.mergeRange(builder.currentRow, 2, builder.currentRow, 3, 'ALMACENAJE PREPARADOS', kpiTop);
    builder.mergeRange(builder.currentRow, 4, builder.currentRow, 5, 'SERVICIOS EXTRAORDINARIOS', kpiTop);
    builder.mergeRange(builder.currentRow, 6, builder.currentRow, 7, 'GRAN TOTAL FACTURABLE', kpiTop);
    builder.currentRow++;

    builder.setRowHeight(builder.currentRow, 22);
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 1, congAlmacenaje, kpiBottom, '"$"#,##0.00');
    builder.mergeRange(builder.currentRow, 2, builder.currentRow, 3, prepAlmacenaje, kpiBottom, '"$"#,##0.00');
    builder.mergeRange(builder.currentRow, 4, builder.currentRow, 5, totalServiciosValor, kpiBottom, '"$"#,##0.00');
    builder.mergeRange(builder.currentRow, 6, builder.currentRow, 7, totalGeneral, kpiBottom, '"$"#,##0.00');
    builder.currentRow++;
    builder.addEmptyRow(14);

    // 4. Tabla 1: Congelados (Libras)
    if (includeCongelados) {
      builder.setRowHeight(builder.currentRow, 24);
      builder.mergeRange(builder.currentRow, 0, builder.currentRow, 7, `  1. ALMACENAMIENTO DE PRODUCTO CRUDO CONGELADO (-18°C) · TARIFA: $${formatPrice(ratePounds)} / LB / DÍA`, {
        font: { name: FONT_NAME, sz: 10.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
        fill: { fgColor: { rgb: PALETTE.ACCENT_CYAN } },
        alignment: { horizontal: 'left', vertical: 'center' }
      });
      builder.currentRow++;

      const congHeaders = ['FECHA', 'DESCRIPCIÓN', 'INV-INICIAL (LB)', 'ENTRADA LB', 'SALIDA LB', 'TOTAL LIBRAS', 'TARIFA ($/LB)', 'TOTAL ($)'];
      builder.setRowHeight(builder.currentRow, 22);
      congHeaders.forEach((h, idx) => {
        builder.setCell(builder.currentRow, idx, h, {
          s: {
            font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
            fill: { fgColor: { rgb: PALETTE.NAVY_HEADER } },
            alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
            border: thinBorder
          }
        });
      });
      builder.currentRow++;

      if (congRows.length > 0) {
        congRows.forEach((row, idx) => {
          builder.setRowHeight(builder.currentRow, 20);
          const isOdd = idx % 2 === 1;
          const bg = isOdd ? PALETTE.ZEBRA_CYAN_ODD : PALETTE.ZEBRA_EVEN;
          const cellStyle = (align, bold = false) => ({
            font: { name: FONT_NAME, sz: 9.5, bold, color: { rgb: PALETTE.TEXT_DARK } },
            fill: { fgColor: { rgb: bg } },
            alignment: { horizontal: align, vertical: 'center' },
            border: thinBorder
          });

          builder.setCell(builder.currentRow, 0, formatDate(row.fecha), { s: cellStyle('center') });
          builder.setCell(builder.currentRow, 1, row.descripcion || 'Mantenimiento congelado', { s: cellStyle('left') });
          builder.setCell(builder.currentRow, 2, Number(row.stockInicial || 0), { s: cellStyle('right'), z: '#,##0.00' });
          builder.setCell(builder.currentRow, 3, Number(row.entradas || 0), { s: cellStyle('right'), z: '#,##0.00' });
          builder.setCell(builder.currentRow, 4, Number(row.salidas || 0), { s: cellStyle('right'), z: '#,##0.00' });
          builder.setCell(builder.currentRow, 5, Number(row.stockFinal || 0), { s: cellStyle('right', true), z: '#,##0.00' });
          builder.setCell(builder.currentRow, 6, Number(row.precio ?? ratePounds), { s: cellStyle('right'), z: '"$"#,##0.000' });
          builder.setCell(builder.currentRow, 7, Number(row.totalMonto || 0), { s: cellStyle('right', true), z: '"$"#,##0.00' });
          builder.currentRow++;
        });
      } else {
        builder.setRowHeight(builder.currentRow, 20);
        builder.mergeRange(builder.currentRow, 0, builder.currentRow, 7, 'Sin movimientos de congelados en este período', {
          font: { name: FONT_NAME, sz: 9.5, italic: true, color: { rgb: PALETTE.TEXT_MUTED } },
          fill: { fgColor: { rgb: PALETTE.ZEBRA_EVEN } },
          alignment: { horizontal: 'center', vertical: 'center' },
          border: thinBorder
        });
        builder.currentRow++;
      }

      // Subtotales Congelados
      builder.setRowHeight(builder.currentRow, 22);
      const subStyleCong = {
        font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
        fill: { fgColor: { rgb: PALETTE.TOTAL_BG } },
        border: subtotalBorder
      };
      builder.mergeRange(builder.currentRow, 0, builder.currentRow, 1, 'TOTAL CONGELADOS:', {
        ...subStyleCong,
        alignment: { horizontal: 'right', vertical: 'center' }
      });
      builder.setCell(builder.currentRow, 2, congInvInicial, { s: { ...subStyleCong, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
      builder.setCell(builder.currentRow, 3, congEntradas, { s: { ...subStyleCong, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
      builder.setCell(builder.currentRow, 4, congSalidas, { s: { ...subStyleCong, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
      builder.setCell(builder.currentRow, 5, congLibrasAcum, { s: { ...subStyleCong, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
      builder.setCell(builder.currentRow, 6, '', { s: subStyleCong });
      builder.setCell(builder.currentRow, 7, congAlmacenaje, { s: { ...subStyleCong, alignment: { horizontal: 'right', vertical: 'center' } }, z: '"$"#,##0.00' });
      builder.currentRow++;
      builder.addEmptyRow(14);
    }

    // 5. Tabla 2: Preparados (Cestas)
    if (includePreparados) {
      builder.setRowHeight(builder.currentRow, 24);
      builder.mergeRange(builder.currentRow, 0, builder.currentRow, 7, `  2. ALMACENAMIENTO DE PRODUCTOS COCINADOS / PATTIES · TARIFA: $${formatPrice(rateBaskets)} / CESTA / DÍA`, {
        font: { name: FONT_NAME, sz: 10.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
        fill: { fgColor: { rgb: PALETTE.ACCENT_PURPLE } },
        alignment: { horizontal: 'left', vertical: 'center' }
      });
      builder.currentRow++;

      const prepHeaders = ['FECHA', 'DESCRIPCIÓN', 'INV. CESTAS', 'ENTRADA CESTAS', 'SALIDA CESTAS', 'TOTAL CESTAS', 'TARIFA ($/CST)', 'TOTAL ($)'];
      builder.setRowHeight(builder.currentRow, 22);
      prepHeaders.forEach((h, idx) => {
        builder.setCell(builder.currentRow, idx, h, {
          s: {
            font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
            fill: { fgColor: { rgb: PALETTE.NAVY_HEADER } },
            alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
            border: thinBorder
          }
        });
      });
      builder.currentRow++;

      if (prepRows.length > 0) {
        prepRows.forEach((row, idx) => {
          builder.setRowHeight(builder.currentRow, 20);
          const isOdd = idx % 2 === 1;
          const bg = isOdd ? PALETTE.ZEBRA_PURPLE_ODD : PALETTE.ZEBRA_EVEN;
          const cellStyle = (align, bold = false) => ({
            font: { name: FONT_NAME, sz: 9.5, bold, color: { rgb: PALETTE.TEXT_DARK } },
            fill: { fgColor: { rgb: bg } },
            alignment: { horizontal: align, vertical: 'center' },
            border: thinBorder
          });

          builder.setCell(builder.currentRow, 0, formatDate(row.fecha), { s: cellStyle('center') });
          builder.setCell(builder.currentRow, 1, row.descripcion || 'Mantenimiento preparados', { s: cellStyle('left') });
          builder.setCell(builder.currentRow, 2, Number(row.stockInicial || 0), { s: cellStyle('right'), z: '#,##0' });
          builder.setCell(builder.currentRow, 3, Number(row.entradas || 0), { s: cellStyle('right'), z: '#,##0' });
          builder.setCell(builder.currentRow, 4, Number(row.salidas || 0), { s: cellStyle('right'), z: '#,##0' });
          builder.setCell(builder.currentRow, 5, Number(row.stockFinal || 0), { s: cellStyle('right', true), z: '#,##0' });
          builder.setCell(builder.currentRow, 6, Number(row.precio ?? rateBaskets), { s: cellStyle('right'), z: '"$"#,##0.000' });
          builder.setCell(builder.currentRow, 7, Number(row.totalMonto || 0), { s: cellStyle('right', true), z: '"$"#,##0.00' });
          builder.currentRow++;
        });
      } else {
        builder.setRowHeight(builder.currentRow, 20);
        builder.mergeRange(builder.currentRow, 0, builder.currentRow, 7, 'Sin movimientos de preparados en este período', {
          font: { name: FONT_NAME, sz: 9.5, italic: true, color: { rgb: PALETTE.TEXT_MUTED } },
          fill: { fgColor: { rgb: PALETTE.ZEBRA_EVEN } },
          alignment: { horizontal: 'center', vertical: 'center' },
          border: thinBorder
        });
        builder.currentRow++;
      }

      // Subtotales Preparados
      builder.setRowHeight(builder.currentRow, 22);
      const subStylePrep = {
        font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
        fill: { fgColor: { rgb: PALETTE.TOTAL_BG } },
        border: subtotalBorder
      };
      builder.mergeRange(builder.currentRow, 0, builder.currentRow, 1, 'TOTAL PREPARADOS:', {
        ...subStylePrep,
        alignment: { horizontal: 'right', vertical: 'center' }
      });
      builder.setCell(builder.currentRow, 2, prepInvInicial, { s: { ...subStylePrep, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0' });
      builder.setCell(builder.currentRow, 3, prepEntradas, { s: { ...subStylePrep, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0' });
      builder.setCell(builder.currentRow, 4, prepSalidas, { s: { ...subStylePrep, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0' });
      builder.setCell(builder.currentRow, 5, prepCestasAcum, { s: { ...subStylePrep, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0' });
      builder.setCell(builder.currentRow, 6, '', { s: subStylePrep });
      builder.setCell(builder.currentRow, 7, prepAlmacenaje, { s: { ...subStylePrep, alignment: { horizontal: 'right', vertical: 'center' } }, z: '"$"#,##0.00' });
      builder.currentRow++;
      builder.addEmptyRow(14);
    }

    // 6. Tabla 3: Servicios Extraordinarios
    builder.setRowHeight(builder.currentRow, 24);
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 7, '  3. SERVICIOS EXTRAORDINARIOS (MANIOBRA Y CONTROL DE TEMPERATURA)', {
      font: { name: FONT_NAME, sz: 10.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
      fill: { fgColor: { rgb: PALETTE.ACCENT_AMBER } },
      alignment: { horizontal: 'left', vertical: 'center' }
    });
    builder.currentRow++;

    builder.setRowHeight(builder.currentRow, 22);
    builder.setCell(builder.currentRow, 0, 'FECHA', { s: { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder } });
    builder.mergeRange(builder.currentRow, 1, builder.currentRow, 3, 'DESCRIPCIÓN DEL SERVICIO', { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder });
    builder.setCell(builder.currentRow, 4, 'REF. MOV.', { s: { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder } });
    builder.setCell(builder.currentRow, 5, 'CANTIDAD / LBS', { s: { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder } });
    builder.setCell(builder.currentRow, 6, 'TARIFA ($)', { s: { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder } });
    builder.setCell(builder.currentRow, 7, 'VALOR ($)', { s: { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder } });
    builder.currentRow++;

    if (resolvedServices.length > 0) {
      resolvedServices.forEach((s, idx) => {
        builder.setRowHeight(builder.currentRow, 20);
        const isOdd = idx % 2 === 1;
        const bg = isOdd ? PALETTE.ZEBRA_AMBER_ODD : PALETTE.ZEBRA_EVEN;
        const sStyle = (align, bold = false) => ({
          font: { name: FONT_NAME, sz: 9.5, bold, color: { rgb: PALETTE.TEXT_DARK } },
          fill: { fgColor: { rgb: bg } },
          alignment: { horizontal: align, vertical: 'center' },
          border: thinBorder
        });

        builder.setCell(builder.currentRow, 0, formatDate(s.date), { s: sStyle('center') });
        builder.mergeRange(builder.currentRow, 1, builder.currentRow, 3, s.description || 'Servicio extraordinario', sStyle('left'));
        builder.setCell(builder.currentRow, 4, s.ref || 'N/A', { s: sStyle('center') });
        builder.setCell(builder.currentRow, 5, Number(s.quantity ?? 1), { s: sStyle('right'), z: '#,##0.00' });
        builder.setCell(builder.currentRow, 6, Number(s.unitPrice ?? 0), { s: sStyle('right'), z: '"$"#,##0.000' });
        builder.setCell(builder.currentRow, 7, round2(s.value), { s: sStyle('right', true), z: '"$"#,##0.00' });
        builder.currentRow++;
      });
    } else {
      builder.setRowHeight(builder.currentRow, 20);
      builder.mergeRange(builder.currentRow, 0, builder.currentRow, 7, 'Sin servicios extraordinarios registrados en este período', {
        font: { name: FONT_NAME, sz: 9.5, italic: true, color: { rgb: PALETTE.TEXT_MUTED } },
        fill: { fgColor: { rgb: PALETTE.ZEBRA_EVEN } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: thinBorder
      });
      builder.currentRow++;
    }

    // Subtotal Servicios
    builder.setRowHeight(builder.currentRow, 22);
    const subStyleServ = {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.ACCENT_AMBER } },
      fill: { fgColor: { rgb: 'FEF3C7' } },
      border: subtotalBorder
    };
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 4, 'TOTAL SERVICIOS EXTRAORDINARIOS:', {
      ...subStyleServ,
      alignment: { horizontal: 'right', vertical: 'center' }
    });
    builder.setCell(builder.currentRow, 5, totalServiciosQty, { s: { ...subStyleServ, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
    builder.setCell(builder.currentRow, 6, '', { s: subStyleServ });
    builder.setCell(builder.currentRow, 7, totalServiciosValor, { s: { ...subStyleServ, alignment: { horizontal: 'right', vertical: 'center' } }, z: '"$"#,##0.00' });
    builder.currentRow++;
    builder.addEmptyRow(16);

    // 7. Tarjeta de Liquidación Final Facturable
    builder.setRowHeight(builder.currentRow, 24);
    builder.mergeRange(builder.currentRow, 4, builder.currentRow, 7, 'RESUMEN DE LIQUIDACIÓN Y GRAN TOTAL', {
      font: { name: FONT_NAME, sz: 10.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
      fill: { fgColor: { rgb: PALETTE.NAVY_HEADER } },
      alignment: { horizontal: 'center', vertical: 'center' }
    });
    builder.currentRow++;

    const summaryRow = (label, val, isBold = false, bg = PALETTE.CARD_BG, isGrandTotal = false) => {
      builder.setRowHeight(builder.currentRow, isGrandTotal ? 24 : 20);
      const font = {
        name: FONT_NAME,
        sz: isGrandTotal ? 11 : 10,
        bold: isBold || isGrandTotal,
        color: { rgb: isGrandTotal ? PALETTE.TEXT_WHITE : PALETTE.TEXT_DARK }
      };
      const fill = { fgColor: { rgb: isGrandTotal ? PALETTE.GRAND_TOTAL_BG : bg } };
      const border = isGrandTotal ? grandTotalBorder : mediumBorder;

      builder.mergeRange(builder.currentRow, 4, builder.currentRow, 6, label, {
        font,
        fill,
        alignment: { horizontal: 'right', vertical: 'center' },
        border
      });
      builder.setCell(builder.currentRow, 7, val, {
        s: { font, fill, alignment: { horizontal: 'right', vertical: 'center' }, border },
        z: '"$"#,##0.00'
      });
      builder.currentRow++;
    };

    if (includeCongelados) {
      summaryRow('Total Almacenaje Congelado Crudo:', congAlmacenaje);
    }
    if (includePreparados) {
      summaryRow('Total Almacenaje Preparados:', prepAlmacenaje);
    }
    summaryRow('Total Servicios Extraordinarios:', totalServiciosValor);
    summaryRow('Sub Total Facturable:', subtotal, true, PALETTE.TOTAL_BG);
    summaryRow(`IVA (${ivaPercent}%):`, iva);
    summaryRow('GRAN TOTAL FACTURABLE:', totalGeneral, true, null, true);

    const ws = builder.build(totalCols);
    const wb = XLSX.utils.book_new();
    const sheetName = (safeStart.length >= 5 && safeEnd.length >= 5 ? `${safeStart.slice(5)}_al_${safeEnd.slice(5)}` : 'Cuadro_Cliente').substring(0, 31);
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    return await downloadXLSX(wb, `Cuadro_cliente_cuarto_frio_${safeStart}_al_${safeEnd}.xlsx`, { returnFile });
  } else {
    // Exportación a CSV formateado
    const lines = [];
    lines.push(escapeCsvCell(title));
    lines.push(`${escapeCsvCell('Cliente:')},${escapeCsvCell(clientName)}`);
    lines.push(`${escapeCsvCell('Movimientos diarios entre:')},${escapeCsvCell(formattedStart)},${escapeCsvCell('Hasta')},${escapeCsvCell(formattedEnd)}`);
    lines.push('');
    
    // 1. Tabla Congelados (Libras)
    if (includeCongelados) {
      lines.push(escapeCsvCell(`ALMACENAMIENTO CONGELADO (-18°) - $${formatPrice(ratePounds)}/lb`));
      lines.push(['FECHA', 'DESCRIPCION', 'INV-INICIAL', 'ENTRADA LB', 'SALIDA LB', 'TOTAL LIBRAS', 'PRECIO', 'TOTAL $'].map(escapeCsvCell).join(','));
      congRows.forEach(row => {
        lines.push([
          formatDate(row.fecha),
          row.descripcion || 'Mantenimiento congelado',
          row.stockInicial || 0,
          row.entradas || 0,
          row.salidas || 0,
          row.stockFinal || 0,
          row.precio ?? ratePounds,
          round2(row.totalMonto).toFixed(2)
        ].map(escapeCsvCell).join(','));
      });
      lines.push(['', 'Totales', congInvInicial, congEntradas, congSalidas, congLibrasAcum, '', Number(congAlmacenaje).toFixed(2)].map(escapeCsvCell).join(','));
      lines.push('');
    }

    // 2. Tabla Preparados (Cestas)
    if (includePreparados) {
      lines.push(escapeCsvCell(`PRODUCTOS PREPARADOS - $${formatPrice(rateBaskets)}/cesta`));
      lines.push(['FECHA', 'DESCRIPCION', 'INV CESTAS', 'ENTRADA CESTAS', 'SALIDA CESTAS', 'TOTAL CESTA', 'PRECIO CESTA', 'TOTAL $'].map(escapeCsvCell).join(','));
      prepRows.forEach(row => {
        lines.push([
          formatDate(row.fecha),
          row.descripcion || 'Mantenimiento congelado (Preparados)',
          row.stockInicial || 0,
          row.entradas || 0,
          row.salidas || 0,
          row.stockFinal || 0,
          row.precio ?? rateBaskets,
          round2(row.totalMonto).toFixed(2)
        ].map(escapeCsvCell).join(','));
      });
      lines.push(['', 'Totales', prepInvInicial, prepEntradas, prepSalidas, prepCestasAcum, '', Number(prepAlmacenaje).toFixed(2)].map(escapeCsvCell).join(','));
      lines.push('');
    }

    // 3. Servicios Extraordinarios
    lines.push(escapeCsvCell('SERVICIOS EXTRA-ORDINARIOS'));
    lines.push(['FECHA', 'DESCRIPCION', 'TOTAL (CANT/LBS)', 'PRECIO', 'VALOR'].map(escapeCsvCell).join(','));
    if (resolvedServices.length > 0) {
      resolvedServices.forEach(s => {
        lines.push([
          formatDate(s.date),
          s.description + (s.ref ? ` (${s.ref})` : ''),
          Number(s.quantity ?? 1),
          Number(s.unitPrice ?? s.value ?? 0),
          round2(s.value).toFixed(2)
        ].map(escapeCsvCell).join(','));
      });
    }
    lines.push(['', 'TOTALES', totalServiciosQty, '', Number(totalServiciosValor).toFixed(2)].map(escapeCsvCell).join(','));
    lines.push('');

    // 4. Resumen
    lines.push(['', 'Sub Total', '', '', Number(subtotal).toFixed(2)].map(escapeCsvCell).join(','));
    lines.push(['', `IVA ${ivaPercent}%`, '', '', Number(iva).toFixed(2)].map(escapeCsvCell).join(','));
    lines.push(['', 'TOTAL GENERAL', '', '', Number(totalGeneral).toFixed(2)].map(escapeCsvCell).join(','));

    return downloadCSV(lines, `Cuadro_cliente_cuarto_frio_${safeStart}_al_${safeEnd}.csv`, { returnFile });
  }
};

/**
 * EXPORTADOR ESPECIALIZADO: RESUMEN DE ACTIVIDAD Y VALORACIÓN DE INVENTARIO
 * Genera el reporte general con métricas KPI, inventario consolidado y servicios.
 */
export const exportResumenCompleto = async ({
  clientName = 'Avícola Salvadoreña S.A. DE C.V.',
  startDate,
  endDate,
  summaryData = [],
  groupedData = null,
  extraServices = [],
  totals = {},
  format = 'xlsx',
  returnFile = false
}) => {
  const safeStart = startDate ? String(startDate) : toLocalDateISO();
  const safeEnd = endDate ? String(endDate) : toLocalDateISO();
  const formattedStart = formatDate(safeStart);
  const formattedEnd = formatDate(safeEnd);
  const title = 'RESUMEN DE ACTIVIDAD Y VALORACION DE INVENTARIO';

  const ivaRate = Number(CONTRACT_INFO.ivaRate ?? 0.13);
  const ivaPercent = Math.round(ivaRate * 100);
  const resolvedExtraServices = (extraServices || []).map(resolveServiceDetails);

  // Construir agrupación por categoría preservando subtotales homogéneos por unidad de medida
  const categoryGroups = {};
  if (groupedData && typeof groupedData === 'object' && Object.keys(groupedData).length > 0) {
    Object.entries(groupedData).forEach(([cat, grp]) => {
      const items = Array.isArray(grp?.items) ? grp.items : [];
      categoryGroups[cat] = {
        items,
        totalInitial: items.reduce((acc, d) => acc + Number(d.stockInicial || 0), 0),
        totalEntries: items.reduce((acc, d) => acc + Number(d.entradas || 0), 0),
        totalExits: items.reduce((acc, d) => acc + Number(d.salidas || 0), 0),
        totalStock: grp.totalStock ?? items.reduce((acc, d) => acc + Number(d.stockFinal || 0), 0),
        totalMonto: round2(grp.totalMonto ?? items.reduce((acc, d) => acc + Number(d.total || 0), 0))
      };
    });
  } else {
    summaryData.forEach((item) => {
      const cat = item.categoria || 'Sin Categoría';
      if (!categoryGroups[cat]) {
        categoryGroups[cat] = {
          items: [],
          totalInitial: 0,
          totalEntries: 0,
          totalExits: 0,
          totalStock: 0,
          totalMonto: 0
        };
      }
      categoryGroups[cat].items.push(item);
      categoryGroups[cat].totalInitial += Number(item.stockInicial || 0);
      categoryGroups[cat].totalEntries += Number(item.entradas || 0);
      categoryGroups[cat].totalExits += Number(item.salidas || 0);
      categoryGroups[cat].totalStock += Number(item.stockFinal || 0);
      categoryGroups[cat].totalMonto = round2(categoryGroups[cat].totalMonto + round2(item.total));
    });
  }
  const categoryKeys = Object.keys(categoryGroups);

  const invTotal = round2(totals.invTotal ?? summaryData.reduce((acc, d) => acc + round2(d.total), 0));
  const totalServicios = round2(totals.totalServicios ?? resolvedExtraServices.reduce((acc, s) => acc + round2(s.value), 0));
  const subtotal = round2(totals.subtotal ?? (invTotal + totalServicios));
  const iva = round2(totals.iva ?? (subtotal * ivaRate));
  const totalGeneral = round2(totals.totalGeneral ?? (subtotal + iva));

  if (format === 'xlsx') {
    const XLSX = await getXLSX();
    const builder = new StyledSheetBuilder(XLSX);
    const totalCols = 9;
    builder.setColWidths([38, 16, 8, 15, 14, 14, 15, 15, 18]);

    // 1. Banner Principal
    builder.addBanner(
      'INVENTARIO PRO · CONTROL DE ALMACEN FRIGORIFICO',
      title,
      totalCols,
      PALETTE.NAVY_SUBHEADER
    );
    builder.addEmptyRow(8);

    // 2. Metadatos del Reporte
    const rMeta1 = builder.currentRow;
    builder.setRowHeight(rMeta1, 20);
    builder.mergeRange(rMeta1, 0, rMeta1, 0, 'Cliente:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta1, 1, rMeta1, 4, clientName, {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta1, 5, rMeta1, 5, 'Fecha Emisión:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta1, 6, rMeta1, 8, formatDate(toLocalDateISO()), {
      font: { name: FONT_NAME, sz: 10, bold: false, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.currentRow++;

    const rMeta2 = builder.currentRow;
    builder.setRowHeight(rMeta2, 20);
    builder.mergeRange(rMeta2, 0, rMeta2, 0, 'Período:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta2, 1, rMeta2, 4, `${formattedStart} al ${formattedEnd}`, {
      font: { name: FONT_NAME, sz: 10, bold: false, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta2, 5, rMeta2, 5, 'Instalación:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta2, 6, rMeta2, 8, 'Cuarto Frío San Martín', {
      font: { name: FONT_NAME, sz: 10, bold: false, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.currentRow++;
    builder.addEmptyRow(12);

    // 3. Tarjetas KPI Ejecutivas (sin mezclar unidades heterogéneas Lbs + Cestas + Unidades)
    const kpiTopStyle = {
      font: { name: FONT_NAME, sz: 9, bold: true, color: { rgb: PALETTE.TEXT_MUTED } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: { top: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } }, left: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } }, right: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } } }
    };
    const kpiBottomStyle = {
      font: { name: FONT_NAME, sz: 11.5, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'center', vertical: 'center' },
      border: { bottom: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } }, left: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } }, right: { style: 'thin', color: { rgb: PALETTE.BORDER_MEDIUM } } }
    };

    builder.setRowHeight(builder.currentRow, 18);
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 1, 'PRODUCTOS CON MOVIMIENTO', kpiTopStyle);
    builder.mergeRange(builder.currentRow, 2, builder.currentRow, 3, 'CATEGORÍAS ACTIVAS', kpiTopStyle);
    builder.mergeRange(builder.currentRow, 4, builder.currentRow, 5, 'SERVICIOS EXTRAORDINARIOS', kpiTopStyle);
    builder.mergeRange(builder.currentRow, 6, builder.currentRow, 8, 'VALOR TOTAL INVENTARIO', kpiTopStyle);
    builder.currentRow++;

    builder.setRowHeight(builder.currentRow, 22);
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 1, summaryData.length, kpiBottomStyle, '#,##0');
    builder.mergeRange(builder.currentRow, 2, builder.currentRow, 3, categoryKeys.length, kpiBottomStyle, '#,##0');
    builder.mergeRange(builder.currentRow, 4, builder.currentRow, 5, totalServicios, kpiBottomStyle, '"$"#,##0.00');
    builder.mergeRange(builder.currentRow, 6, builder.currentRow, 8, invTotal, kpiBottomStyle, '"$"#,##0.00');
    builder.currentRow++;
    builder.addEmptyRow(14);

    // 4. Tabla Detalle de Inventario (Agrupada por Categoría con Subtotales Homogéneos)
    builder.setRowHeight(builder.currentRow, 24);
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 8, '  1. DETALLE DE EXISTENCIAS Y MOVIMIENTOS POR PRODUCTO Y CATEGORÍA', {
      font: { name: FONT_NAME, sz: 10.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
      fill: { fgColor: { rgb: PALETTE.NAVY_SUBHEADER } },
      alignment: { horizontal: 'left', vertical: 'center' }
    });
    builder.currentRow++;

    const invHeaders = ['PRODUCTO / SKU', 'CATEGORÍA', 'U.M.', 'STOCK INICIAL', 'ENTRADAS', 'SALIDAS', 'STOCK FINAL', 'PRECIO UNIT ($)', 'VALOR TOTAL ($)'];
    builder.setRowHeight(builder.currentRow, 22);
    invHeaders.forEach((h, idx) => {
      builder.setCell(builder.currentRow, idx, h, {
        s: {
          font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
          fill: { fgColor: { rgb: PALETTE.NAVY_HEADER } },
          alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
          border: thinBorder
        }
      });
    });
    builder.currentRow++;

    if (categoryKeys.length > 0) {
      categoryKeys.forEach((cat) => {
        const grp = categoryGroups[cat];
        // Encabezado de categoría
        builder.setRowHeight(builder.currentRow, 20);
        builder.mergeRange(builder.currentRow, 0, builder.currentRow, 8, `  Categoría: ${cat}`, {
          font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
          fill: { fgColor: { rgb: PALETTE.CARD_BG } },
          alignment: { horizontal: 'left', vertical: 'center' },
          border: thinBorder
        });
        builder.currentRow++;

        grp.items.forEach((d, idx) => {
          builder.setRowHeight(builder.currentRow, 20);
          const isOdd = idx % 2 === 1;
          const bg = isOdd ? PALETTE.ZEBRA_ODD : PALETTE.ZEBRA_EVEN;
          const cellStyle = (align, bold = false) => ({
            font: { name: FONT_NAME, sz: 9.5, bold, color: { rgb: PALETTE.TEXT_DARK } },
            fill: { fgColor: { rgb: bg } },
            alignment: { horizontal: align, vertical: 'center' },
            border: thinBorder
          });

          builder.setCell(builder.currentRow, 0, d.producto, { s: cellStyle('left') });
          builder.setCell(builder.currentRow, 1, d.categoria, { s: cellStyle('center') });
          builder.setCell(builder.currentRow, 2, d.unidad, { s: cellStyle('center') });
          builder.setCell(builder.currentRow, 3, Number(d.stockInicial || 0), { s: cellStyle('right'), z: '#,##0.00' });
          builder.setCell(builder.currentRow, 4, Number(d.entradas || 0), { s: cellStyle('right'), z: '#,##0.00' });
          builder.setCell(builder.currentRow, 5, Number(d.salidas || 0), { s: cellStyle('right'), z: '#,##0.00' });
          builder.setCell(builder.currentRow, 6, Number(d.stockFinal || 0), { s: cellStyle('right', true), z: '#,##0.00' });
          builder.setCell(builder.currentRow, 7, Number(d.precio || 0), { s: cellStyle('right'), z: Number(d.precio) < 0.01 ? '"$"#,##0.000' : '"$"#,##0.00' });
          builder.setCell(builder.currentRow, 8, round2(d.total), { s: cellStyle('right', true), z: '"$"#,##0.00' });
          builder.currentRow++;
        });

        // Subtotal de categoría (misma U.M.)
        const catUm = grp.items[0]?.unidad || '';
        const catSubStyle = {
          font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
          fill: { fgColor: { rgb: PALETTE.CARD_BG } },
          border: mediumBorder
        };
        builder.setRowHeight(builder.currentRow, 20);
        builder.mergeRange(builder.currentRow, 0, builder.currentRow, 1, `Subtotal ${cat}:`, {
          ...catSubStyle,
          alignment: { horizontal: 'right', vertical: 'center' }
        });
        builder.setCell(builder.currentRow, 2, catUm, { s: { ...catSubStyle, alignment: { horizontal: 'center', vertical: 'center' } } });
        builder.setCell(builder.currentRow, 3, grp.totalInitial, { s: { ...catSubStyle, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
        builder.setCell(builder.currentRow, 4, grp.totalEntries, { s: { ...catSubStyle, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
        builder.setCell(builder.currentRow, 5, grp.totalExits, { s: { ...catSubStyle, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
        builder.setCell(builder.currentRow, 6, grp.totalStock, { s: { ...catSubStyle, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
        builder.setCell(builder.currentRow, 7, '', { s: catSubStyle });
        builder.setCell(builder.currentRow, 8, grp.totalMonto, { s: { ...catSubStyle, alignment: { horizontal: 'right', vertical: 'center' } }, z: '"$"#,##0.00' });
        builder.currentRow++;
      });
    } else {
      builder.setRowHeight(builder.currentRow, 20);
      builder.mergeRange(builder.currentRow, 0, builder.currentRow, 8, 'Sin movimientos de inventario en el período seleccionado', {
        font: { name: FONT_NAME, sz: 9.5, italic: true, color: { rgb: PALETTE.TEXT_MUTED } },
        fill: { fgColor: { rgb: PALETTE.ZEBRA_EVEN } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: thinBorder
      });
      builder.currentRow++;
    }

    // Gran Total Valoración Inventario (NO sumar unidades mixtas Lbs + Cestas + Unidades)
    builder.setRowHeight(builder.currentRow, 22);
    const subStyleInv = {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.TOTAL_BG } },
      border: subtotalBorder
    };
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 7, 'TOTAL VALORACIÓN INVENTARIO (USD):', {
      ...subStyleInv,
      alignment: { horizontal: 'right', vertical: 'center' }
    });
    builder.setCell(builder.currentRow, 8, invTotal, { s: { ...subStyleInv, alignment: { horizontal: 'right', vertical: 'center' } }, z: '"$"#,##0.00' });
    builder.currentRow++;
    builder.addEmptyRow(14);

    // 5. Tabla Servicios Extraordinarios
    builder.setRowHeight(builder.currentRow, 24);
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 8, '  2. SERVICIOS EXTRAORDINARIOS (MANIOBRA Y CONTROL DE TEMPERATURA)', {
      font: { name: FONT_NAME, sz: 10.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
      fill: { fgColor: { rgb: PALETTE.ACCENT_AMBER } },
      alignment: { horizontal: 'left', vertical: 'center' }
    });
    builder.currentRow++;

    builder.setRowHeight(builder.currentRow, 22);
    builder.setCell(builder.currentRow, 0, 'FECHA', { s: { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder } });
    builder.setCell(builder.currentRow, 1, 'REF. MOV.', { s: { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder } });
    builder.mergeRange(builder.currentRow, 2, builder.currentRow, 5, 'DESCRIPCIÓN DEL SERVICIO', { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder });
    builder.setCell(builder.currentRow, 6, 'CANTIDAD / LBS', { s: { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder } });
    builder.setCell(builder.currentRow, 7, 'TARIFA ($)', { s: { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder } });
    builder.setCell(builder.currentRow, 8, 'VALOR ($)', { s: { font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } }, fill: { fgColor: { rgb: '334155' } }, alignment: { horizontal: 'center', vertical: 'center' }, border: thinBorder } });
    builder.currentRow++;

    let sumServiceQty = 0;
    if (resolvedExtraServices.length > 0) {
      resolvedExtraServices.forEach((s, idx) => {
        builder.setRowHeight(builder.currentRow, 20);
        const isOdd = idx % 2 === 1;
        const bg = isOdd ? PALETTE.ZEBRA_AMBER_ODD : PALETTE.ZEBRA_EVEN;
        const sStyle = (align, bold = false) => ({
          font: { name: FONT_NAME, sz: 9.5, bold, color: { rgb: PALETTE.TEXT_DARK } },
          fill: { fgColor: { rgb: bg } },
          alignment: { horizontal: align, vertical: 'center' },
          border: thinBorder
        });

        const qty = Number(s.quantity ?? 1);
        sumServiceQty += qty;

        builder.setCell(builder.currentRow, 0, formatDate(s.date), { s: sStyle('center') });
        builder.setCell(builder.currentRow, 1, s.ref || 'N/A', { s: sStyle('center') });
        builder.mergeRange(builder.currentRow, 2, builder.currentRow, 5, s.description || 'Servicio extraordinario', sStyle('left'));
        builder.setCell(builder.currentRow, 6, qty, { s: sStyle('right'), z: '#,##0.00' });
        builder.setCell(builder.currentRow, 7, Number(s.unitPrice ?? 0), { s: sStyle('right'), z: '"$"#,##0.000' });
        builder.setCell(builder.currentRow, 8, round2(s.value), { s: sStyle('right', true), z: '"$"#,##0.00' });
        builder.currentRow++;
      });
    } else {
      builder.setRowHeight(builder.currentRow, 20);
      builder.mergeRange(builder.currentRow, 0, builder.currentRow, 8, 'Sin servicios extraordinarios registrados en este período', {
        font: { name: FONT_NAME, sz: 9.5, italic: true, color: { rgb: PALETTE.TEXT_MUTED } },
        fill: { fgColor: { rgb: PALETTE.ZEBRA_EVEN } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: thinBorder
      });
      builder.currentRow++;
    }

    // Subtotal Servicios
    builder.setRowHeight(builder.currentRow, 22);
    const subStyleServ = {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.ACCENT_AMBER } },
      fill: { fgColor: { rgb: 'FEF3C7' } },
      border: subtotalBorder
    };
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 5, 'TOTAL SERVICIOS EXTRAORDINARIOS:', {
      ...subStyleServ,
      alignment: { horizontal: 'right', vertical: 'center' }
    });
    builder.setCell(builder.currentRow, 6, sumServiceQty, { s: { ...subStyleServ, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
    builder.setCell(builder.currentRow, 7, '', { s: subStyleServ });
    builder.setCell(builder.currentRow, 8, totalServicios, { s: { ...subStyleServ, alignment: { horizontal: 'right', vertical: 'center' } }, z: '"$"#,##0.00' });
    builder.currentRow++;
    builder.addEmptyRow(16);

    // 6. Tarjeta de Resumen y Liquidación Final
    builder.setRowHeight(builder.currentRow, 24);
    builder.mergeRange(builder.currentRow, 5, builder.currentRow, 8, 'RESUMEN DE LIQUIDACIÓN Y GRAN TOTAL', {
      font: { name: FONT_NAME, sz: 10.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
      fill: { fgColor: { rgb: PALETTE.NAVY_HEADER } },
      alignment: { horizontal: 'center', vertical: 'center' }
    });
    builder.currentRow++;

    const summaryItem = (label, val, isBold = false, bg = PALETTE.CARD_BG, isGrandTotal = false) => {
      builder.setRowHeight(builder.currentRow, isGrandTotal ? 24 : 20);
      const font = {
        name: FONT_NAME,
        sz: isGrandTotal ? 11 : 10,
        bold: isBold || isGrandTotal,
        color: { rgb: isGrandTotal ? PALETTE.TEXT_WHITE : PALETTE.TEXT_DARK }
      };
      const fill = { fgColor: { rgb: isGrandTotal ? PALETTE.GRAND_TOTAL_BG : bg } };
      const border = isGrandTotal ? grandTotalBorder : mediumBorder;

      builder.mergeRange(builder.currentRow, 5, builder.currentRow, 7, label, {
        font,
        fill,
        alignment: { horizontal: 'right', vertical: 'center' },
        border
      });
      builder.setCell(builder.currentRow, 8, val, {
        s: { font, fill, alignment: { horizontal: 'right', vertical: 'center' }, border },
        z: '"$"#,##0.00'
      });
      builder.currentRow++;
    };

    summaryItem('Subtotal Valoración Inventario:', invTotal);
    summaryItem('Total Servicios Extraordinarios:', totalServicios);
    summaryItem('Subtotal Facturable:', subtotal, true, PALETTE.TOTAL_BG);
    summaryItem(`IVA (${ivaPercent}%):`, iva);
    summaryItem('GRAN TOTAL FACTURABLE:', totalGeneral, true, null, true);

    const ws = builder.build(totalCols);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Resumen_Actividad');
    return await downloadXLSX(wb, `resumen_actividad_${safeStart}_al_${safeEnd}.xlsx`, { returnFile });
  } else {
    const lines = [];
    lines.push(escapeCsvCell(title));
    lines.push(`${escapeCsvCell('Cliente:')},${escapeCsvCell(clientName)}`);
    lines.push(`${escapeCsvCell('Período:')},${escapeCsvCell(formattedStart + ' al ' + formattedEnd)}`);
    lines.push('');
    lines.push(['Producto / SKU', 'Categoría', 'U.M.', 'Stock Inicial', 'Entradas', 'Salidas', 'Stock Final', 'Precio Unit ($)', 'Total Valor ($)'].map(escapeCsvCell).join(','));

    categoryKeys.forEach((cat) => {
      const grp = categoryGroups[cat];
      grp.items.forEach(d => {
        lines.push([
          d.producto,
          d.categoria,
          d.unidad,
          d.stockInicial || 0,
          d.entradas || 0,
          d.salidas || 0,
          d.stockFinal || 0,
          d.precio || 0,
          round2(d.total).toFixed(2)
        ].map(escapeCsvCell).join(','));
      });
      const catUm = grp.items[0]?.unidad || '';
      lines.push([
        `Subtotal ${cat}`,
        cat,
        catUm,
        grp.totalInitial,
        grp.totalEntries,
        grp.totalExits,
        grp.totalStock,
        '',
        grp.totalMonto.toFixed(2)
      ].map(escapeCsvCell).join(','));
    });

    lines.push(['TOTAL VALORACION INVENTARIO', '', '', '', '', '', '', '', invTotal.toFixed(2)].map(escapeCsvCell).join(','));
    lines.push('');
    lines.push(escapeCsvCell('SERVICIOS EXTRAORDINARIOS DEL PERIODO'));
    lines.push(['Fecha', 'Ref. Movimiento', 'Descripción', 'Cantidad/Lbs', 'Tarifa ($)', 'Valor ($)'].map(escapeCsvCell).join(','));

    let csvServicesQty = 0;
    resolvedExtraServices.forEach(s => {
      const qty = Number(s.quantity ?? 1);
      csvServicesQty += qty;
      lines.push([
        formatDate(s.date),
        s.ref || '',
        s.description,
        qty,
        Number(s.unitPrice ?? 0),
        round2(s.value).toFixed(2)
      ].map(escapeCsvCell).join(','));
    });

    lines.push(['TOTAL SERVICIOS', '', '', csvServicesQty, '', totalServicios.toFixed(2)].map(escapeCsvCell).join(','));
    lines.push('');
    lines.push(['SUBTOTAL (INVENTARIO + SERVICIOS)', '', '', '', '', subtotal.toFixed(2)].map(escapeCsvCell).join(','));
    lines.push([`IVA (${ivaPercent}%)`, '', '', '', '', iva.toFixed(2)].map(escapeCsvCell).join(','));
    lines.push(['GRAN TOTAL FACTURABLE', '', '', '', '', totalGeneral.toFixed(2)].map(escapeCsvCell).join(','));

    return downloadCSV(lines, `resumen_actividad_${safeStart}_al_${safeEnd}.csv`, { returnFile });
  }
};

/**
 * EXPORTADOR ESPECIALIZADO: CORTE DE SEGURO
 */
export const exportCorteSeguro = async ({
  customerName = 'AVICOLA SALVADOREÑA S.A. DE C.V.',
  warehouseName = 'ALMACENADORA LIL',
  cutoffDate,
  premiumRate = CONTRACT_INFO.insuranceRate ?? 0.10,
  reportRows = [],
  totals = {},
  format = 'xlsx',
  returnFile = false
}) => {
  const safeCutoff = cutoffDate ? String(cutoffDate).slice(0, 10) : toLocalDateISO();
  const formattedDate = formatDate(safeCutoff);
  const title = `CIERRE DE INVENTARIO PARA SEGURO - ${warehouseName}`;
  
  let periodLabel = safeCutoff;
  try {
    const periodDate = new Date(`${safeCutoff}T12:00:00`);
    if (!isNaN(periodDate.getTime())) {
      periodLabel = periodDate.toLocaleDateString('es-SV', { month: 'long', year: 'numeric' });
    }
  } catch {
    periodLabel = safeCutoff;
  }

  const ivaRate = Number(CONTRACT_INFO.ivaRate ?? 0.13);
  const ivaPercent = Math.round(ivaRate * 100);
  const totalUnits = Number(totals.totalUnits ?? reportRows.reduce((acc, r) => acc + Number(r.units || 0), 0));
  const totalPounds = Number(totals.totalPounds ?? reportRows.reduce((acc, r) => acc + Number(r.pounds || 0), 0));
  const totalBaskets = Number(totals.totalBaskets ?? reportRows.reduce((acc, r) => acc + Number(r.baskets || 0), 0));
  const totalInsuredValue = round2(totals.totalInsuredValue ?? reportRows.reduce((acc, r) => acc + Number(r.insuredValue || 0), 0));
  const totalPremium = round2(totals.totalPremium ?? reportRows.reduce((acc, r) => acc + Number(r.premium || 0), 0));
  const totalIva = round2(totals.totalIva ?? (totalPremium * ivaRate));
  const totalWithIva = round2(totals.totalWithIva ?? (totalPremium + totalIva));
  const hasUnitRows = reportRows.some(r => r.valuationMetric === 'units' || (r.unitRate != null && r.unitRate !== ''));
  const poundOrUnitHeader = hasUnitRows ? 'VALOR POR LB / U $' : 'VALOR POR LB $';

  if (format === 'xlsx') {
    const XLSX = await getXLSX();
    const builder = new StyledSheetBuilder(XLSX);
    const totalCols = 9;
    builder.setColWidths([14, 38, 12, 15, 14, 15, 16, 18, 16]);

    // 1. Banner Principal
    builder.addBanner(
      `ALMACENADORA LIL · PÓLIZA DE SEGURO DE MERCADERÍA`,
      title,
      totalCols,
      PALETTE.NAVY_SUBHEADER
    );
    builder.addEmptyRow(8);

    // 2. Metadatos
    const rMeta1 = builder.currentRow;
    builder.setRowHeight(rMeta1, 20);
    builder.mergeRange(rMeta1, 0, rMeta1, 0, 'Señores:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta1, 1, rMeta1, 4, customerName, {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta1, 5, rMeta1, 5, 'Fecha Emisión:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta1, 6, rMeta1, 8, `San Martín, ${formattedDate}`, {
      font: { name: FONT_NAME, sz: 10, bold: false, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.currentRow++;

    const rMeta2 = builder.currentRow;
    builder.setRowHeight(rMeta2, 20);
    builder.mergeRange(rMeta2, 0, rMeta2, 0, 'Póliza / Mes:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta2, 1, rMeta2, 4, `${warehouseName} - Mes: ${periodLabel}`, {
      font: { name: FONT_NAME, sz: 10, bold: false, color: { rgb: PALETTE.TEXT_DARK } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta2, 5, rMeta2, 5, 'Tasa de Prima:', {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.CARD_BG } },
      alignment: { horizontal: 'right', vertical: 'center' },
      border: mediumBorder
    });
    builder.mergeRange(rMeta2, 6, rMeta2, 8, `${premiumRate}% sobre valor CIF`, {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.ACCENT_BLUE } },
      fill: { fgColor: { rgb: 'FFFFFF' } },
      alignment: { horizontal: 'left', vertical: 'center' },
      border: mediumBorder
    });
    builder.currentRow++;
    builder.addEmptyRow(12);

    // 3. Cabeceras de Tabla
    builder.setRowHeight(builder.currentRow, 24);
    const seguroHeaders = ['CÓDIGO', 'MATERIAL / DESCRIPCIÓN', 'UNIDADES', 'TOTAL LB', 'TOTAL CESTA', poundOrUnitHeader, 'VALOR POR CESTA $', 'TOTAL $ (VALOR CIF)', `PRIMA NETA (${premiumRate}%)`];
    seguroHeaders.forEach((h, idx) => {
      builder.setCell(builder.currentRow, idx, h, {
        s: {
          font: { name: FONT_NAME, sz: 9.5, bold: true, color: { rgb: PALETTE.TEXT_WHITE } },
          fill: { fgColor: { rgb: PALETTE.NAVY_HEADER } },
          alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
          border: thinBorder
        }
      });
    });
    builder.currentRow++;

    // 4. Filas de Datos
    if (reportRows.length > 0) {
      reportRows.forEach((row, idx) => {
        builder.setRowHeight(builder.currentRow, 20);
        const isOdd = idx % 2 === 1;
        const bg = isOdd ? PALETTE.ZEBRA_ODD : PALETTE.ZEBRA_EVEN;
        const cellStyle = (align, bold = false) => ({
          font: { name: FONT_NAME, sz: 9.5, bold, color: { rgb: PALETTE.TEXT_DARK } },
          fill: { fgColor: { rgb: bg } },
          alignment: { horizontal: align, vertical: 'center' },
          border: thinBorder
        });

        const lbOrUnitRate = row.valuationMetric === 'units'
          ? (row.unitRate != null && row.unitRate !== '' ? Number(row.unitRate) : '')
          : (row.poundRate != null && row.poundRate !== '' ? Number(row.poundRate) : '');

        builder.setCell(builder.currentRow, 0, row.code, { s: cellStyle('center') });
        builder.setCell(builder.currentRow, 1, row.material, { s: cellStyle('left') });
        builder.setCell(builder.currentRow, 2, Number(row.units || 0), { s: cellStyle('right'), z: '#,##0' });
        builder.setCell(builder.currentRow, 3, Number(row.pounds || 0), { s: cellStyle('right'), z: '#,##0.00' });
        builder.setCell(builder.currentRow, 4, Number(row.baskets || 0), { s: cellStyle('right'), z: '#,##0' });
        builder.setCell(builder.currentRow, 5, lbOrUnitRate, { s: cellStyle('right'), z: '"$"#,##0.000' });
        builder.setCell(builder.currentRow, 6, row.basketRate != null && row.basketRate !== '' ? Number(row.basketRate) : '', { s: cellStyle('right'), z: '"$"#,##0.000' });
        builder.setCell(builder.currentRow, 7, round2(row.insuredValue), { s: cellStyle('right', true), z: '"$"#,##0.00' });
        builder.setCell(builder.currentRow, 8, Number(row.premium || 0), { s: cellStyle('right', true), z: '"$"#,##0.00' });
        builder.currentRow++;
      });
    } else {
      builder.setRowHeight(builder.currentRow, 20);
      builder.mergeRange(builder.currentRow, 0, builder.currentRow, 8, 'Sin productos para corte en esta fecha', {
        font: { name: FONT_NAME, sz: 9.5, italic: true, color: { rgb: PALETTE.TEXT_MUTED } },
        fill: { fgColor: { rgb: PALETTE.ZEBRA_EVEN } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: thinBorder
      });
      builder.currentRow++;
    }

    // 5. Fila Total
    builder.setRowHeight(builder.currentRow, 22);
    const subStyleSeg = {
      font: { name: FONT_NAME, sz: 10, bold: true, color: { rgb: PALETTE.NAVY_SUBHEADER } },
      fill: { fgColor: { rgb: PALETTE.TOTAL_BG } },
      border: subtotalBorder
    };
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 1, 'TOTAL GENERAL:', {
      ...subStyleSeg,
      alignment: { horizontal: 'right', vertical: 'center' }
    });
    builder.setCell(builder.currentRow, 2, totalUnits, { s: { ...subStyleSeg, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0' });
    builder.setCell(builder.currentRow, 3, totalPounds, { s: { ...subStyleSeg, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0.00' });
    builder.setCell(builder.currentRow, 4, totalBaskets, { s: { ...subStyleSeg, alignment: { horizontal: 'right', vertical: 'center' } }, z: '#,##0' });
    builder.setCell(builder.currentRow, 5, '', { s: subStyleSeg });
    builder.setCell(builder.currentRow, 6, '', { s: subStyleSeg });
    builder.setCell(builder.currentRow, 7, totalInsuredValue, { s: { ...subStyleSeg, alignment: { horizontal: 'right', vertical: 'center' } }, z: '"$"#,##0.00' });
    builder.setCell(builder.currentRow, 8, totalPremium, { s: { ...subStyleSeg, alignment: { horizontal: 'right', vertical: 'center' } }, z: '"$"#,##0.00' });
    builder.currentRow++;
    builder.addEmptyRow(14);

    // 6. Resumen de Cierre de Seguro (Prima Neta + IVA + Total)
    const addInsSummaryRow = (label, val, isGrandTotal = false) => {
      builder.setRowHeight(builder.currentRow, isGrandTotal ? 24 : 20);
      const font = {
        name: FONT_NAME,
        sz: isGrandTotal ? 11 : 10,
        bold: true,
        color: { rgb: isGrandTotal ? PALETTE.TEXT_WHITE : PALETTE.TEXT_DARK }
      };
      const fill = { fgColor: { rgb: isGrandTotal ? PALETTE.GRAND_TOTAL_BG : PALETTE.CARD_BG } };
      const border = isGrandTotal ? grandTotalBorder : mediumBorder;

      builder.mergeRange(builder.currentRow, 4, builder.currentRow, 7, label, {
        font,
        fill,
        alignment: { horizontal: 'right', vertical: 'center' },
        border
      });
      builder.setCell(builder.currentRow, 8, val, {
        s: { font, fill, alignment: { horizontal: 'right', vertical: 'center' }, border },
        z: '"$"#,##0.00'
      });
      builder.currentRow++;
    };

    addInsSummaryRow('Prima Neta (antes de IVA):', totalPremium);
    addInsSummaryRow(`IVA (${ivaPercent}%):`, totalIva);
    addInsSummaryRow('TOTAL A FACTURAR CON IVA:', totalWithIva, true);
    builder.addEmptyRow(12);

    builder.setRowHeight(builder.currentRow, 20);
    builder.mergeRange(builder.currentRow, 0, builder.currentRow, 4, 'Atentamente: Ing. Raúl Sosa / Gerencia de Operaciones', {
      font: { name: FONT_NAME, sz: 9.5, italic: true, color: { rgb: PALETTE.TEXT_MUTED } },
      alignment: { horizontal: 'left', vertical: 'center' }
    });

    const ws = builder.build(totalCols);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Corte_Seguro');
    return await downloadXLSX(wb, `corte_seguro_${safeCutoff}.xlsx`, { returnFile });
  } else {
    const lines = [];
    lines.push(escapeCsvCell(title));
    lines.push(`${escapeCsvCell('San Martín,')},${escapeCsvCell(formattedDate)}`);
    lines.push(`${escapeCsvCell('Señores:')},${escapeCsvCell(customerName)}`);
    lines.push(`${escapeCsvCell('Póliza:')},${escapeCsvCell(warehouseName + ' - ' + periodLabel)}`);
    lines.push(`${escapeCsvCell('Tasa de Prima:')},${escapeCsvCell(premiumRate + '%')}`);
    lines.push('');
    lines.push(['Código', 'Material / Descripción', 'Unidades', 'Total LB', 'Total Cesta', hasUnitRows ? 'Valor por LB / U $' : 'Valor por LB $', 'Valor por Cestas $', 'Total $ (Valor CIF)', `Prima Neta (${premiumRate}%)`].map(escapeCsvCell).join(','));

    reportRows.forEach(row => {
      const lbOrUnitRate = row.valuationMetric === 'units'
        ? (row.unitRate != null && row.unitRate !== '' ? row.unitRate : '')
        : (row.poundRate != null && row.poundRate !== '' ? row.poundRate : '');
      lines.push([
        row.code,
        row.material,
        row.units || 0,
        row.pounds || 0,
        row.baskets || 0,
        lbOrUnitRate,
        row.basketRate != null ? row.basketRate : '',
        round2(row.insuredValue).toFixed(2),
        Number(row.premium || 0).toFixed(2)
      ].map(escapeCsvCell).join(','));
    });

    lines.push(['', 'TOTAL GENERAL', totalUnits, totalPounds, totalBaskets, '', '', totalInsuredValue.toFixed(2), totalPremium.toFixed(2)].map(escapeCsvCell).join(','));
    lines.push('');
    lines.push(['', 'Prima Neta (antes de IVA)', '', '', '', '', '', '', totalPremium.toFixed(2)].map(escapeCsvCell).join(','));
    lines.push(['', `IVA (${ivaPercent}%)`, '', '', '', '', '', '', totalIva.toFixed(2)].map(escapeCsvCell).join(','));
    lines.push(['', 'Total a facturar con IVA', '', '', '', '', '', '', totalWithIva.toFixed(2)].map(escapeCsvCell).join(','));

    return downloadCSV(lines, `corte_seguro_${safeCutoff}.csv`, { returnFile });
  }
};

/**
 * EXPORTADOR PDF REUTILIZABLE: CORTE DE SEGURO (descarga o adjunto por correo)
 */
export const exportCorteSeguroPDF = async ({
  customerName = 'AVICOLA SALVADOREÑA S.A. DE C.V.',
  warehouseName = 'ALMACENADORA LIL',
  cutoffDate,
  periodLabel = '',
  premiumRate = CONTRACT_INFO.insuranceRate ?? 0.10,
  reportRows = [],
  totalUnits = null,
  totalPounds = null,
  totalBaskets = null,
  totalInsuredValue = null,
  totalPremium = null,
  totalIva = null,
  totalWithIva = null,
  ivaRate = CONTRACT_INFO.ivaRate ?? 0.13,
  returnFile = false
}) => {
  const safeCutoff = cutoffDate ? String(cutoffDate).slice(0, 10) : toLocalDateISO();
  const effectiveIvaRate = Number(ivaRate ?? CONTRACT_INFO.ivaRate ?? 0.13);
  const ivaPercent = Math.round(effectiveIvaRate * 100);
  const resolvedTotalUnits = Number(totalUnits ?? reportRows.reduce((acc, r) => acc + Number(r.units || 0), 0));
  const resolvedTotalPounds = Number(totalPounds ?? reportRows.reduce((acc, r) => acc + Number(r.pounds || 0), 0));
  const resolvedTotalBaskets = Number(totalBaskets ?? reportRows.reduce((acc, r) => acc + Number(r.baskets || 0), 0));
  const resolvedInsuredValue = round2(totalInsuredValue ?? reportRows.reduce((acc, r) => acc + Number(r.insuredValue || 0), 0));
  const resolvedPremium = round2(totalPremium ?? reportRows.reduce((acc, r) => acc + Number(r.premium || 0), 0));
  const computedIva = round2(totalIva ?? (resolvedPremium * effectiveIvaRate));
  const computedTotalWithIva = round2(totalWithIva ?? (resolvedPremium + computedIva));
  const hasUnitRows = reportRows.some(r => r.valuationMetric === 'units' || (r.unitRate != null && r.unitRate !== ''));

  let resolvedPeriodLabel = periodLabel;
  if (!resolvedPeriodLabel) {
    const periodDate = new Date(`${safeCutoff}T12:00:00`);
    resolvedPeriodLabel = !Number.isNaN(periodDate.getTime())
      ? periodDate.toLocaleDateString('es-SV', { month: 'long', year: 'numeric' })
      : safeCutoff;
  }

  const [{ default: jsPDF }, { default: autoTable }] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable')
  ]);
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'letter' });
  const reportDate = formatDate(safeCutoff);

  doc.setFontSize(10);
  doc.text(`San Martín, ${reportDate}`, 14, 14);
  doc.setFont(undefined, 'bold');
  doc.text('Señores', 14, 22);
  doc.text(customerName || 'Cliente', 14, 28);
  doc.setFont(undefined, 'normal');
  doc.text('Presente', 14, 34);
  doc.text(
    `Estimados, a continuación presentamos el cierre de inventario para el seguro de ${resolvedPeriodLabel}, ${warehouseName}.`,
    14,
    43
  );

  autoTable(doc, {
    startY: 49,
    head: [[
      'Código',
      'Material',
      'Unidades',
      'Total LB',
      'Total Cesta',
      hasUnitRows ? 'Valor por LB / U $' : 'Valor por LB $',
      'Valor por Cestas $',
      'Total $',
      `${premiumRate}%`
    ]],
    body: reportRows.map(row => [
      row.code,
      row.material,
      Number(row.units || 0).toLocaleString('en-US'),
      Number(row.pounds || 0).toLocaleString('en-US', { maximumFractionDigits: 2 }),
      Number(row.baskets || 0).toLocaleString('en-US', { maximumFractionDigits: 2 }),
      row.valuationMetric === 'units'
        ? (row.unitRate == null ? '' : `$${formatPrice(row.unitRate)} /u`)
        : (row.poundRate == null ? '' : `$${formatPrice(row.poundRate)}`),
      row.basketRate == null ? '' : `$${formatPrice(row.basketRate)}`,
      `$${formatCurrency(row.insuredValue)}`,
      `$${formatCurrency(row.premium)}`
    ]),
    foot: [[
      '',
      'TOTAL',
      resolvedTotalUnits.toLocaleString('en-US'),
      resolvedTotalPounds.toLocaleString('en-US', { maximumFractionDigits: 2 }),
      resolvedTotalBaskets.toLocaleString('en-US', { maximumFractionDigits: 2 }),
      '',
      '',
      `$${formatCurrency(resolvedInsuredValue)}`,
      `$${formatCurrency(resolvedPremium)}`
    ]],
    styles: { fontSize: 6.5, cellPadding: 1.5 },
    headStyles: { fillColor: [30, 64, 175], textColor: 255, fontStyle: 'bold' },
    footStyles: { fillColor: [226, 232, 240], textColor: [15, 23, 42], fontStyle: 'bold' },
    columnStyles: {
      0: { cellWidth: 20 },
      1: { cellWidth: 58 },
      2: { halign: 'right' },
      3: { halign: 'right' },
      4: { halign: 'right' },
      5: { halign: 'right' },
      6: { halign: 'right' },
      7: { halign: 'right' },
      8: { halign: 'right' }
    },
    margin: { left: 10, right: 10 }
  });

  let finalY = doc.lastAutoTable.finalY + 9;
  if (finalY > 175) {
    doc.addPage();
    finalY = 20;
  }

  doc.setFontSize(10);
  doc.setFont(undefined, 'normal');
  doc.text(`Prima Neta (antes de IVA): $ ${formatCurrency(resolvedPremium)}`, 14, finalY);
  doc.text(`IVA (${ivaPercent}%): $ ${formatCurrency(computedIva)}`, 14, finalY + 6);
  doc.setFontSize(11);
  doc.setFont(undefined, 'bold');
  doc.text(`Total a facturar con IVA: $ ${formatCurrency(computedTotalWithIva)}`, 14, finalY + 13);
  doc.setFont(undefined, 'normal');
  doc.text('Atentamente,', 14, finalY + 25);
  doc.text('Ing. Raúl Sosa', 14, finalY + 32);

  const filename = `corte_seguro_${safeCutoff}.pdf`;
  if (returnFile) {
    const bytes = new Uint8Array(doc.output('arraybuffer'));
    return {
      filename,
      contentType: 'application/pdf',
      contentBase64: uint8ArrayToBase64(bytes),
      size: bytes.byteLength
    };
  }

  doc.save(filename);
};

/**
 * EXPORTADOR ESPECIALIZADO: MOVIMIENTOS
 */
export const exportMovimientos = async ({
  movements = [],
  products = [],
  format = 'xlsx',
  returnFile = false
}) => {
  const getProductName = (id) => {
    const p = products.find(prod => prod.id === id);
    return sanitizeSpreadsheetCell(p ? `${p.sku} - ${p.description}` : 'Desconocido');
  };

  const title = 'REGISTRO HISTORICO DE MOVIMIENTOS DE INVENTARIO Y SERVICIOS';
  const todayStr = toLocalDateISO();

  if (format === 'xlsx') {
    const XLSX = await getXLSX();
    const wsData = [];
    wsData.push([]);
    wsData.push(['', title]);
    wsData.push(['', 'Fecha de Generación:', formatDate(todayStr)]);
    wsData.push(['', 'Total Movimientos:', movements.length]);
    wsData.push([]);
    wsData.push([
      '',
      'Fecha',
      'Hora Inicio',
      'Hora Fin',
      'Tipo',
      'Doc Tipo',
      'Doc Número',
      'Transportista',
      'Equipo / Placa',
      'Marchamo',
      'Auditor',
      'Producto',
      'Temp °C',
      'Cant. Unidades',
      'Cant. Libras',
      'Cant. Cestas',
      'Servicios Extraordinarios'
    ]);

    if (movements.length > 0) {
      movements.forEach(mov => {
        const servicesStr = sanitizeSpreadsheetCell(
          (mov.services || []).map(s => `${s.description} ($${Number(s.value || 0).toFixed(2)})`).join(' | ')
        );
        const baseInfo = [
          sanitizeSpreadsheetCell(formatDate(mov.date)),
          sanitizeSpreadsheetCell(mov.timeStart || ''),
          sanitizeSpreadsheetCell(mov.timeEnd || ''),
          mov.type === 'in' ? 'Entrada' : 'Salida',
          sanitizeSpreadsheetCell(mov.refType || ''),
          sanitizeSpreadsheetCell(mov.refNumber != null ? String(mov.refNumber) : ''),
          sanitizeSpreadsheetCell(mov.carrier || ''),
          sanitizeSpreadsheetCell(mov.equipment || ''),
          sanitizeSpreadsheetCell(mov.seal || ''),
          sanitizeSpreadsheetCell(mov.auditUser || '')
        ];

        if (mov.items && mov.items.length > 0) {
          mov.items.forEach((it, idx) => {
            wsData.push([
              '',
              ...baseInfo,
              getProductName(it.productId),
              it.temperature != null && it.temperature !== '' ? Number(it.temperature) : '',
              Number(it.qtyUnits || 0),
              Number(it.qtyPounds || 0),
              Number(it.qtyBaskets || 0),
              idx === 0 ? servicesStr : ''
            ]);
          });
        } else {
          wsData.push([
            '',
            ...baseInfo,
            'Sin productos',
            '',
            0,
            0,
            0,
            servicesStr
          ]);
        }
      });
    } else {
      wsData.push(['', 'Sin movimientos registrados', '', '', '', '', '', '', '', '', '', '', '', 0, 0, 0, '']);
    }

    const ws = XLSX.utils.aoa_to_sheet(wsData);
    ws['!cols'] = [
      { wch: 3 },
      { wch: 13 },
      { wch: 10 },
      { wch: 10 },
      { wch: 10 },
      { wch: 12 },
      { wch: 14 },
      { wch: 22 },
      { wch: 14 },
      { wch: 14 },
      { wch: 14 },
      { wch: 32 },
      { wch: 10 },
      { wch: 14 },
      { wch: 14 },
      { wch: 14 },
      { wch: 35 }
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Movimientos');
    return await downloadXLSX(wb, `movimientos_${todayStr}.xlsx`, { returnFile });
  } else {
    const lines = [];
    lines.push(escapeCsvCell(title));
    lines.push(`${escapeCsvCell('Fecha de Generación:')},${escapeCsvCell(formatDate(todayStr))}`);
    lines.push(`${escapeCsvCell('Total Movimientos:')},${escapeCsvCell(movements.length)}`);
    lines.push('');
    lines.push([
      'Fecha',
      'Hora Inicio',
      'Hora Fin',
      'Tipo',
      'Doc Tipo',
      'Doc Número',
      'Transportista',
      'Equipo / Placa',
      'Marchamo',
      'Auditor',
      'Producto',
      'Temp °C',
      'Cant. Unidades',
      'Cant. Libras',
      'Cant. Cestas',
      'Servicios Extraordinarios'
    ].map(escapeCsvCell).join(','));

    movements.forEach(mov => {
      const servicesStr = sanitizeSpreadsheetCell(
        (mov.services || []).map(s => `${s.description} ($${Number(s.value || 0).toFixed(2)})`).join(' | ')
      );
      const baseInfo = [
        sanitizeSpreadsheetCell(formatDate(mov.date)),
        sanitizeSpreadsheetCell(mov.timeStart || ''),
        sanitizeSpreadsheetCell(mov.timeEnd || ''),
        mov.type === 'in' ? 'Entrada' : 'Salida',
        sanitizeSpreadsheetCell(mov.refType || ''),
        sanitizeSpreadsheetCell(mov.refNumber != null ? String(mov.refNumber) : ''),
        sanitizeSpreadsheetCell(mov.carrier || ''),
        sanitizeSpreadsheetCell(mov.equipment || ''),
        sanitizeSpreadsheetCell(mov.seal || ''),
        sanitizeSpreadsheetCell(mov.auditUser || '')
      ];

      if (mov.items && mov.items.length > 0) {
        mov.items.forEach((it, idx) => {
          lines.push([
            ...baseInfo,
            getProductName(it.productId),
            it.temperature != null ? it.temperature : '',
            it.qtyUnits || 0,
            it.qtyPounds || 0,
            it.qtyBaskets || 0,
            idx === 0 ? servicesStr : ''
          ].map(escapeCsvCell).join(','));
        });
      } else {
        lines.push([
          ...baseInfo,
          'Sin productos',
          '',
          0,
          0,
          0,
          servicesStr
        ].map(escapeCsvCell).join(','));
      }
    });

    return downloadCSV(lines, `movimientos_${todayStr}.csv`, { returnFile });
  }
};

/**
 * EXPORTADOR ESPECIALIZADO: CATALOGO DE PRODUCTOS
 */
export const exportProductos = async ({
  products = [],
  categoryUnits = {},
  format = 'xlsx'
}) => {
  const title = 'CATALOGO DE PRODUCTOS Y EXISTENCIAS ACTUALES';
  const todayStr = toLocalDateISO();

  const totalUnits = products.reduce((acc, p) => acc + Number(p.stockUnits || 0), 0);
  const totalPounds = products.reduce((acc, p) => acc + Number(p.stockPounds || 0), 0);
  const totalBaskets = products.reduce((acc, p) => acc + Number(p.stockBaskets || 0), 0);
  const totalValuation = products.reduce((acc, p) => {
    const unitType = categoryUnits[p.category] || 'units';
    const qty = unitType === 'baskets' ? Number(p.stockBaskets || 0) :
                unitType === 'pounds' ? Number(p.stockPounds || 0) : Number(p.stockUnits || 0);
    return acc + (qty * Number(p.price || 0));
  }, 0);

  if (format === 'xlsx') {
    const XLSX = await getXLSX();
    const wsData = [];
    wsData.push([]);
    wsData.push(['', title]);
    wsData.push(['', 'Fecha de Generación:', formatDate(todayStr)]);
    wsData.push(['', 'Total Productos:', products.length]);
    wsData.push([]);
    wsData.push([
      '',
      'Código (SKU)',
      'Descripción del Producto',
      'Categoría',
      'Unidad de Control',
      'Precio Tarifa ($)',
      'Stock (Unidades)',
      'Stock (Libras)',
      'Stock (Cestas)',
      'Valorización Estimada ($)'
    ]);

    if (products.length > 0) {
      products.forEach(p => {
        const unitType = categoryUnits[p.category] || 'units';
        const unitLabel = unitType === 'units' ? 'Unidades' : unitType === 'pounds' ? 'Libras' : 'Cestas';
        const qty = unitType === 'baskets' ? Number(p.stockBaskets || 0) :
                    unitType === 'pounds' ? Number(p.stockPounds || 0) : Number(p.stockUnits || 0);
        const val = qty * Number(p.price || 0);

        wsData.push([
          '',
          sanitizeSpreadsheetCell(p.sku != null ? String(p.sku) : ''),
          sanitizeSpreadsheetCell(p.description != null ? String(p.description) : ''),
          sanitizeSpreadsheetCell(p.category != null ? String(p.category) : ''),
          unitLabel,
          Number(p.price || 0),
          Number(p.stockUnits || 0),
          Number(p.stockPounds || 0),
          Number(p.stockBaskets || 0),
          val
        ]);
      });
    }

    wsData.push([
      '',
      '',
      'TOTAL GENERAL',
      '',
      '',
      '',
      totalUnits,
      totalPounds,
      totalBaskets,
      totalValuation
    ]);

    const ws = XLSX.utils.aoa_to_sheet(wsData);
    ws['!cols'] = [
      { wch: 3 },
      { wch: 15 },
      { wch: 40 },
      { wch: 18 },
      { wch: 16 },
      { wch: 15 },
      { wch: 16 },
      { wch: 16 },
      { wch: 16 },
      { wch: 22 }
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Productos');
    await downloadXLSX(wb, `productos_${todayStr}.xlsx`);
  } else {
    const lines = [];
    lines.push(escapeCsvCell(title));
    lines.push(`${escapeCsvCell('Fecha de Generación:')},${escapeCsvCell(formatDate(todayStr))}`);
    lines.push(`${escapeCsvCell('Total Productos:')},${escapeCsvCell(products.length)}`);
    lines.push('');
    lines.push([
      'Código (SKU)',
      'Descripción del Producto',
      'Categoría',
      'Unidad de Control',
      'Precio Tarifa ($)',
      'Stock (Unidades)',
      'Stock (Libras)',
      'Stock (Cestas)',
      'Valorización Estimada ($)'
    ].map(escapeCsvCell).join(','));

    products.forEach(p => {
      const unitType = categoryUnits[p.category] || 'units';
      const unitLabel = unitType === 'units' ? 'Unidades' : unitType === 'pounds' ? 'Libras' : 'Cestas';
      const qty = unitType === 'baskets' ? Number(p.stockBaskets || 0) :
                  unitType === 'pounds' ? Number(p.stockPounds || 0) : Number(p.stockUnits || 0);
      const val = qty * Number(p.price || 0);

      lines.push([
        sanitizeSpreadsheetCell(p.sku != null ? String(p.sku) : ''),
        sanitizeSpreadsheetCell(p.description != null ? String(p.description) : ''),
        sanitizeSpreadsheetCell(p.category != null ? String(p.category) : ''),
        unitLabel,
        p.price || 0,
        p.stockUnits || 0,
        p.stockPounds || 0,
        p.stockBaskets || 0,
        val.toFixed(2)
      ].map(escapeCsvCell).join(','));
    });

    lines.push(['', 'TOTAL GENERAL', '', '', '', totalUnits, totalPounds, totalBaskets, totalValuation.toFixed(2)].map(escapeCsvCell).join(','));

    downloadCSV(lines, `productos_${todayStr}.csv`);
  }
};

/**
 * EXPORTADOR ESPECIALIZADO: BITÁCORA Y AUDITORÍA DEL SISTEMA
 */
export const exportBitacora = async ({
  systemLogs = [],
  format = 'xlsx'
}) => {
  const title = 'BITACORA Y AUDITORIA DE ACCIONES DEL SISTEMA';
  const todayStr = toLocalDateISO();

  if (format === 'xlsx') {
    const XLSX = await getXLSX();
    const wsData = [];
    wsData.push([]);
    wsData.push(['', title]);
    wsData.push(['', 'Fecha de Exportación:', formatDate(todayStr)]);
    wsData.push(['', 'Total Registros:', systemLogs.length]);
    wsData.push([]);
    wsData.push(['', 'Fecha y Hora', 'Usuario', 'Acción', 'Módulo', 'Detalles de la Operación', 'IP Origen']);

    if (systemLogs.length > 0) {
      systemLogs.forEach(l => {
        wsData.push([
          '',
          sanitizeSpreadsheetCell(l.timestamp ? String(l.timestamp) : ''),
          sanitizeSpreadsheetCell(l.username || ''),
          sanitizeSpreadsheetCell(l.action || ''),
          sanitizeSpreadsheetCell(l.module || ''),
          sanitizeSpreadsheetCell(l.details || ''),
          sanitizeSpreadsheetCell(l.ip_address || 'Local')
        ]);
      });
    }

    const ws = XLSX.utils.aoa_to_sheet(wsData);
    ws['!cols'] = [
      { wch: 3 },
      { wch: 20 },
      { wch: 15 },
      { wch: 22 },
      { wch: 15 },
      { wch: 55 },
      { wch: 15 }
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Bitacora');
    await downloadXLSX(wb, `Bitacora_Sistema_${todayStr}.xlsx`);
  } else {
    const lines = [];
    lines.push(escapeCsvCell(title));
    lines.push(`${escapeCsvCell('Fecha de Exportación:')},${escapeCsvCell(formatDate(todayStr))}`);
    lines.push(`${escapeCsvCell('Total Registros:')},${escapeCsvCell(systemLogs.length)}`);
    lines.push('');
    lines.push(['Fecha y Hora', 'Usuario', 'Acción', 'Módulo', 'Detalles de la Operación', 'IP Origen'].map(escapeCsvCell).join(','));

    systemLogs.forEach(l => {
      lines.push([
        sanitizeSpreadsheetCell(l.timestamp ? String(l.timestamp) : ''),
        sanitizeSpreadsheetCell(l.username || ''),
        sanitizeSpreadsheetCell(l.action || ''),
        sanitizeSpreadsheetCell(l.module || ''),
        sanitizeSpreadsheetCell(l.details || ''),
        sanitizeSpreadsheetCell(l.ip_address || 'Local')
      ].map(escapeCsvCell).join(','));
    });

    downloadCSV(lines, `Bitacora_Sistema_${todayStr}.csv`);
  }
};
