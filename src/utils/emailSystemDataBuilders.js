import { formatDate, formatCurrency, formatPrice } from './formatUtils.js';
import { CONTRACT_INFO, resolveServiceDetails } from './contractRates.js';
import { ensureCascadingIntegrity, calculateStorageTotals } from './summary2Engine.js';
import { calculateSummaryReport } from './summaryReportUtils.js';
import { buildSummaryTableHtml } from './emailHtmlUtils.js';
import {
  buildMovementNoteData,
  formatMovementPounds,
  downloadMovementNotePdf,
  downloadMovementNoteWord,
  downloadMovementsListPdf,
  downloadMovementsListWord
} from './movementNotePrinter.js';
import { exportSummary2PDF, exportSummary2Word } from './summary2Exporters.js';

const round2 = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

const countInclusiveDays = (startDate, endDate) => {
  const s = String(startDate || '').slice(0, 10);
  const e = String(endDate || '').slice(0, 10);
  if (!s || !e) return 0;
  const d1 = new Date(`${s}T12:00:00`);
  const d2 = new Date(`${e}T12:00:00`);
  if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) return 0;
  return Math.max(1, Math.round((d2.getTime() - d1.getTime()) / 86400000) + 1);
};

export const formatCutEmailSubject = (cut = {}) => {
  const startDate = String(cut?.startDate || '').slice(0, 10);
  const endDate = String(cut?.endDate || '').slice(0, 10);
  if (startDate && endDate) {
    return `Corte del día ${formatDate(startDate)} al día ${formatDate(endDate)}`;
  }
  if (startDate || endDate) {
    return `Corte del día ${formatDate(startDate || endDate)}`;
  }
  return cut?.title || 'Corte de Almacenamiento';
};

export const formatInsuranceCutEmailSubject = (cut = {}) => {
  const cutoffDate = String(cut?.cutoffDate || '').slice(0, 10);
  if (cutoffDate) {
    return `Corte de Seguro al día ${formatDate(cutoffDate)}`;
  }
  return cut?.title ? `Corte de Seguro: ${cut.title}` : 'Corte de Seguro';
};

export const formatSingleMovementEmailSubject = (movement = null) => {
  if (!movement) return '';
  const typePrefix = movement.type === 'out' ? 'Salida' : 'Entrada';
  const dateStr = movement.date ? formatDate(movement.date) : '';
  const equipPart = movement.equipment ? `${movement.equipment} · ` : '';
  const refLabel = `${movement.refType || 'Doc.'} #${movement.refNumber || 'S/N'}`;
  if (dateStr) {
    return `${typePrefix} del día ${dateStr} — ${equipPart}${refLabel}`;
  }
  return `${typePrefix} — ${equipPart}${refLabel}`;
};

export const formatMovementsListEmailSubject = ({
  count = 0,
  startDate = '',
  endDate = '',
  typeFilter = 'all'
} = {}) => {
  const typeLabel = typeFilter === 'in'
    ? 'Entradas'
    : (typeFilter === 'out' ? 'Salidas' : 'Movimientos');
  const s = String(startDate || '').slice(0, 10);
  const e = String(endDate || '').slice(0, 10);
  const countSuffix = ` (${count} registro${count === 1 ? '' : 's'})`;
  if (s && e) {
    if (s === e) {
      return `${typeLabel} del día ${formatDate(s)}${countSuffix}`;
    }
    return `${typeLabel} del día ${formatDate(s)} al día ${formatDate(e)}${countSuffix}`;
  }
  if (s) {
    return `${typeLabel} desde el día ${formatDate(s)}${countSuffix}`;
  }
  if (e) {
    return `${typeLabel} hasta el día ${formatDate(e)}${countSuffix}`;
  }
  return `Reporte de ${typeLabel}${countSuffix}`;
};

export const formatUploadedFilesEmailSubject = (files = []) => {
  const list = Array.isArray(files) ? files.filter((f) => f && (f.filename || f.name)) : [];
  if (list.length === 0) return '';

  const describeFile = (file) => {
    const rawName = String(file.filename || file.name || '').trim();
    const ext = (rawName.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
    const baseName = rawName.replace(/\.[^.]+$/, '') || rawName;
    if (ext === 'pdf') return { kind: 'PDF', baseName };
    if (['xlsx', 'xls', 'csv'].includes(ext)) return { kind: 'Excel', baseName };
    if (['doc', 'docx'].includes(ext)) return { kind: 'Word', baseName };
    if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) return { kind: 'imagen', baseName };
    if (['zip', 'rar', '7z'].includes(ext)) return { kind: 'archivo comprimido', baseName };
    return { kind: 'archivo', baseName };
  };

  if (list.length === 1) {
    const { kind, baseName } = describeFile(list[0]);
    return `Envío de ${kind}: ${baseName}`;
  }

  const kinds = Array.from(new Set(list.map((f) => describeFile(f).kind)));
  const firstBase = describeFile(list[0]).baseName;
  return `Envío de ${list.length} archivos (${kinds.slice(0, 3).join(', ')}): ${firstBase}`;
};

export const buildDynamicComposeSubject = ({
  pickerSource = 'movements',
  movementMode = 'single',
  movement = null,
  rangeCount = 0,
  startDate = '',
  endDate = '',
  typeFilter = 'all',
  dailyCut = null,
  insuranceCut = null
} = {}) => {
  if (pickerSource === 'daily_cuts') {
    return dailyCut ? formatCutEmailSubject(dailyCut) : '';
  }
  if (pickerSource === 'insurance_cuts') {
    return insuranceCut ? formatInsuranceCutEmailSubject(insuranceCut) : '';
  }
  if (movementMode === 'range') {
    return formatMovementsListEmailSubject({
      count: rangeCount,
      startDate,
      endDate,
      typeFilter
    });
  }
  return formatSingleMovementEmailSubject(movement);
};

/**
 * Normaliza parámetros completos y genera tablas HTML (resumen + detalle tipo Excel) para un Corte.
 */
export const buildDailyCutEmailTables = (cut = {}, { includeDetail = true, contractRates = CONTRACT_INFO } = {}) => {
  const rates = contractRates || CONTRACT_INFO;
  const ratePounds = Number(rates.defaultStorageRatePounds ?? 0.001);
  const rateBaskets = Number(rates.defaultStorageRateBaskets ?? 0.038);
  const ivaRate = Number(rates.ivaRate ?? 0.13);
  const ivaPercent = Math.round(ivaRate * 100);

  const clientName = cut?.clientName || rates.clientName || CONTRACT_INFO.clientName;
  const startDate = String(cut?.startDate || '').slice(0, 10);
  const endDate = String(cut?.endDate || '').slice(0, 10);
  const daysCount = countInclusiveDays(startDate, endDate) || (Array.isArray(cut?.congeladosData) ? cut.congeladosData.length : 0);

  const rawCongelados = Array.isArray(cut?.congeladosData) ? cut.congeladosData : [];
  const rawPreparados = Array.isArray(cut?.preparadosData) ? cut.preparadosData : [];
  const congeladosRows = cut?.isLocked
    ? rawCongelados.map((r) => ({ ...r }))
    : ensureCascadingIntegrity(rawCongelados, ratePounds);
  const preparadosRows = cut?.isLocked
    ? rawPreparados.map((r) => ({ ...r }))
    : ensureCascadingIntegrity(rawPreparados, rateBaskets);
  const servicesData = (Array.isArray(cut?.servicesData) ? cut.servicesData : []).map(resolveServiceDetails);

  const congTotals = calculateStorageTotals(congeladosRows);
  const prepTotals = calculateStorageTotals(preparadosRows);

  const savedTotals = cut?.totals || cut?.totalsData || {};
  const totalServicios = round2(
    servicesData.length > 0
      ? servicesData.reduce((acc, s) => acc + (Number(s?.value) || 0), 0)
      : Number(savedTotals.totalServicios ?? savedTotals.serviciosMonto ?? savedTotals.servicesTotal ?? 0)
  );
  const totalServiciosQty = servicesData.reduce((acc, s) => acc + (Number(s?.quantity ?? 1) || 0), 0);

  const computedAlmacenaje = round2(congTotals.totalMonto + prepTotals.totalMonto);
  const reportTotalAlmacenaje = round2(
    (congeladosRows.length > 0 || preparadosRows.length > 0)
      ? computedAlmacenaje
      : Number(savedTotals.totalAlmacenaje ?? savedTotals.almacenajeMonto ?? savedTotals.storageTotal ?? 0)
  );
  const reportSubtotal = round2(
    (congeladosRows.length > 0 || preparadosRows.length > 0 || servicesData.length > 0)
      ? (reportTotalAlmacenaje + totalServicios)
      : Number(savedTotals.subtotal ?? (reportTotalAlmacenaje + totalServicios))
  );
  const savedGrandTotal = savedTotals.totalGeneral ?? savedTotals.grandTotal;
  const reportIva = savedTotals.iva !== undefined && congeladosRows.length === 0 && preparadosRows.length === 0
    ? round2(Number(savedTotals.iva))
    : round2(reportSubtotal * ivaRate);
  const reportGrandTotal = savedGrandTotal !== undefined && congeladosRows.length === 0 && preparadosRows.length === 0
    ? round2(Number(savedGrandTotal))
    : round2(reportSubtotal + reportIva);

  const subject = formatCutEmailSubject({ ...cut, startDate, endDate });
  const titleLabel = cut?.title || subject;

  const summaryHtml = buildSummaryTableHtml({
    title: titleLabel,
    subtitle: `${clientName} · Período: ${formatDate(startDate)} al ${formatDate(endDate)} (${daysCount} días)`,
    columns: [
      { label: 'Rubro', align: 'left' },
      { label: 'Detalle Operativo', align: 'right' },
      { label: 'Monto (USD)', align: 'right' }
    ],
    rows: [
      [
        'Almacenamiento Congelados (-18°C)',
        `${Number(congTotals.stockFinal || 0).toLocaleString('en-US')} lbs acum.`,
        `$${formatCurrency(congTotals.totalMonto)}`
      ],
      [
        'Almacenamiento Preparados (Cestas)',
        `${Number(prepTotals.stockFinal || 0).toLocaleString('en-US')} cestas acum.`,
        `$${formatCurrency(prepTotals.totalMonto)}`
      ],
      [
        'Servicios Extraordinarios / Temp.',
        `${servicesData.length} registro(s)`,
        `$${formatCurrency(totalServicios)}`
      ]
    ],
    footerRows: [
      ['SUBTOTAL', '', `$${formatCurrency(reportSubtotal)}`],
      [`IVA (${ivaPercent}%)`, '', `$${formatCurrency(reportIva)}`],
      ['TOTAL GENERAL', '', `$${formatCurrency(reportGrandTotal)}`]
    ]
  });

  let detailHtml = '';
  if (includeDetail) {
    if (congeladosRows.length > 0) {
      detailHtml += buildSummaryTableHtml({
        title: `1. Almacenamiento Producto Congelado (-18°C) — $${formatPrice(ratePounds)} / lb / día`,
        columns: [
          { label: 'Fecha', align: 'left' },
          { label: 'Descripción', align: 'left' },
          { label: 'Inv. Inicial', align: 'right' },
          { label: 'Entradas', align: 'right' },
          { label: 'Salidas', align: 'right' },
          { label: 'Total Lbs', align: 'right' },
          { label: 'Tarifa', align: 'right' },
          { label: 'Total $', align: 'right' }
        ],
        rows: congeladosRows.map((r) => [
          formatDate(r.fecha),
          r.descripcion || 'Almacenamiento Congelado',
          Number(r.stockInicial || 0).toLocaleString('en-US'),
          Number(r.entradas || 0).toLocaleString('en-US'),
          Number(r.salidas || 0).toLocaleString('en-US'),
          Number(r.stockFinal || 0).toLocaleString('en-US'),
          `$${formatPrice(r.precio ?? ratePounds)}`,
          `$${formatCurrency(r.totalMonto)}`
        ]),
        footerRows: [[
          'TOTAL CONGELADOS',
          `${congeladosRows.length} día(s)`,
          Number(congTotals.invInicial || 0).toLocaleString('en-US'),
          Number(congTotals.entradas || 0).toLocaleString('en-US'),
          Number(congTotals.salidas || 0).toLocaleString('en-US'),
          Number(congTotals.stockFinal || 0).toLocaleString('en-US'),
          '',
          `$${formatCurrency(congTotals.totalMonto)}`
        ]]
      });
    }

    if (preparadosRows.length > 0) {
      detailHtml += buildSummaryTableHtml({
        title: `2. Almacenamiento Productos Preparados — $${formatPrice(rateBaskets)} / cesta / día`,
        columns: [
          { label: 'Fecha', align: 'left' },
          { label: 'Descripción', align: 'left' },
          { label: 'Inv. Cestas', align: 'right' },
          { label: 'Entradas', align: 'right' },
          { label: 'Salidas', align: 'right' },
          { label: 'Total Cestas', align: 'right' },
          { label: 'Tarifa', align: 'right' },
          { label: 'Total $', align: 'right' }
        ],
        rows: preparadosRows.map((r) => [
          formatDate(r.fecha),
          r.descripcion || 'Almacenamiento Preparados',
          Number(r.stockInicial || 0).toLocaleString('en-US'),
          Number(r.entradas || 0).toLocaleString('en-US'),
          Number(r.salidas || 0).toLocaleString('en-US'),
          Number(r.stockFinal || 0).toLocaleString('en-US'),
          `$${formatPrice(r.precio ?? rateBaskets)}`,
          `$${formatCurrency(r.totalMonto)}`
        ]),
        footerRows: [[
          'TOTAL PREPARADOS',
          `${preparadosRows.length} día(s)`,
          Number(prepTotals.invInicial || 0).toLocaleString('en-US'),
          Number(prepTotals.entradas || 0).toLocaleString('en-US'),
          Number(prepTotals.salidas || 0).toLocaleString('en-US'),
          Number(prepTotals.stockFinal || 0).toLocaleString('en-US'),
          '',
          `$${formatCurrency(prepTotals.totalMonto)}`
        ]]
      });
    }

    if (servicesData.length > 0) {
      detailHtml += buildSummaryTableHtml({
        title: '3. Servicios Extraordinarios y Cargos por Temperatura',
        columns: [
          { label: 'Fecha', align: 'left' },
          { label: 'Servicio / Concepto', align: 'left' },
          { label: 'Cantidad', align: 'right' },
          { label: 'Precio Unit.', align: 'right' },
          { label: 'Total $', align: 'right' }
        ],
        rows: servicesData.map((s) => [
          s.date ? formatDate(s.date) : '—',
          s.description || 'Servicio',
          Number(s.quantity ?? 1).toLocaleString('en-US', { maximumFractionDigits: 3 }),
          `$${formatPrice(s.unitPrice ?? s.value ?? 0)}`,
          `$${formatCurrency(s.value || 0)}`
        ]),
        footerRows: [[
          'TOTAL SERVICIOS',
          `${servicesData.length} servicio(s)`,
          Number(totalServiciosQty || 0).toLocaleString('en-US', { maximumFractionDigits: 3 }),
          '',
          `$${formatCurrency(totalServicios)}`
        ]]
      });
    }
  }

  const summaryParams = {
    clientName,
    startDate,
    endDate,
    daysCount,
    activeCut: cut,
    showCongelados: congeladosRows.length > 0 || preparadosRows.length === 0,
    showPreparados: preparadosRows.length > 0,
    congeladosRows,
    preparadosRows,
    congTotals,
    prepTotals,
    servicesData,
    totalServicios,
    totalServiciosQty,
    reportSubtotal,
    reportIva,
    reportGrandTotal
  };

  const excelParams = {
    clientName,
    startDate,
    endDate,
    congeladosRows,
    preparadosRows,
    extraServices: servicesData,
    totals: {
      totalAlmacenaje: reportTotalAlmacenaje,
      subtotal: reportSubtotal,
      iva: reportIva,
      totalGeneral: reportGrandTotal
    }
  };

  const templateVariables = {
    cliente: clientName,
    titulo: cut?.title || 'Cuadro Cliente Cuarto Frío',
    fecha_inicio: startDate ? formatDate(startDate) : '',
    fecha_fin: endDate ? formatDate(endDate) : '',
    dias: String(daysCount),
    almacenaje: `$${formatCurrency(reportTotalAlmacenaje)}`,
    servicios: `$${formatCurrency(totalServicios)}`,
    subtotal: `$${formatCurrency(reportSubtotal)}`,
    iva: `$${formatCurrency(reportIva)}`,
    total: `$${formatCurrency(reportGrandTotal)}`
  };

  return {
    html: `${summaryHtml}${detailHtml}`,
    summaryOnlyHtml: summaryHtml,
    subject,
    summaryParams,
    excelParams,
    templateVariables
  };
};

export const buildDailyCutTemplateVariables = (cut, { contractRates = CONTRACT_INFO } = {}) => {
  if (!cut) return null;
  return buildDailyCutEmailTables(cut, { includeDetail: false, contractRates }).templateVariables;
};

export const generateDailyCutAttachmentFile = async (cut, format = 'pdf', options = {}) => {
  const built = buildDailyCutEmailTables(cut, options);
  const fmt = String(format || 'pdf').toLowerCase();
  if (fmt === 'pdf') {
    return exportSummary2PDF({ ...built.summaryParams, returnFile: true });
  }
  if (fmt === 'word' || fmt === 'doc') {
    return exportSummary2Word({ ...built.summaryParams, returnFile: true });
  }
  const { exportCuadroClienteCuartoFrio } = await import('./exportManager.js');
  return exportCuadroClienteCuartoFrio({
    ...built.excelParams,
    format: fmt === 'csv' ? 'csv' : 'xlsx',
    returnFile: true
  });
};

/**
 * Normaliza parámetros y genera tablas HTML (resumen + detalle de inventario asegurado) para un Corte de Seguro.
 */
export const buildInsuranceCutEmailTables = (cut = {}, { includeDetail = true, contractRates = CONTRACT_INFO } = {}) => {
  const rates = contractRates || CONTRACT_INFO;
  const ivaRate = Number(rates.ivaRate ?? 0.13);
  const ivaPercent = Math.round(ivaRate * 100);
  const customerName = cut?.customerName || 'AVICOLA SALVADOREÑA S.A. DE C.V.';
  const warehouseName = cut?.warehouseName || 'ALMACENADORA LIL';
  const cutoffDate = String(cut?.cutoffDate || '').slice(0, 10);
  const premiumRate = Number(cut?.premiumRate ?? rates.insuranceRate ?? 0.10);
  const reportRows = Array.isArray(cut?.rowsData) ? cut.rowsData : [];
  const savedTotals = cut?.totals || cut?.totalsData || {};

  let periodLabel = cutoffDate;
  if (cutoffDate) {
    const dt = new Date(`${cutoffDate}T12:00:00`);
    if (!Number.isNaN(dt.getTime())) {
      periodLabel = dt.toLocaleDateString('es-SV', { month: 'long', year: 'numeric' });
    }
  }

  const totalPounds = reportRows.length > 0
    ? reportRows.reduce((acc, r) => acc + (Number(r?.pounds) || 0), 0)
    : Number(savedTotals.totalPounds || 0);
  const totalBaskets = reportRows.length > 0
    ? reportRows.reduce((acc, r) => acc + (Number(r?.baskets) || 0), 0)
    : Number(savedTotals.totalBaskets || 0);
  const totalUnits = reportRows.reduce((acc, r) => acc + (Number(r?.units) || 0), 0);
  const totalInsuredValue = round2(
    reportRows.length > 0
      ? reportRows.reduce((acc, r) => acc + (Number(r?.insuredValue) || 0), 0)
      : Number(savedTotals.totalInsuredValue || 0)
  );
  const hasRowPremiums = reportRows.some(
    (r) => r?.premium !== undefined && r?.premium !== null && r?.premium !== '' && Number.isFinite(Number(r.premium))
  );
  const summedRowPremiums = hasRowPremiums
    ? round2(reportRows.reduce((acc, r) => acc + (Number(r?.premium) || 0), 0))
    : null;
  const totalPremium = savedTotals.totalPremium !== undefined
    ? round2(Number(savedTotals.totalPremium))
    : (summedRowPremiums !== null
      ? summedRowPremiums
      : round2(totalInsuredValue * (premiumRate / 100)));
  const totalIva = savedTotals.totalIva !== undefined
    ? round2(Number(savedTotals.totalIva))
    : round2(totalPremium * ivaRate);
  const totalWithIva = savedTotals.totalWithIva !== undefined
    ? round2(Number(savedTotals.totalWithIva))
    : round2(totalPremium + totalIva);

  const subject = formatInsuranceCutEmailSubject({ ...cut, cutoffDate });
  const titleLabel = cut?.title || `Corte de Seguro — ${periodLabel}`;

  const summaryHtml = buildSummaryTableHtml({
    title: titleLabel,
    subtitle: `${customerName} · ${warehouseName} · Fecha de corte: ${formatDate(cutoffDate)}`,
    columns: [
      { label: 'Concepto', align: 'left' },
      { label: 'Valor', align: 'right' }
    ],
    rows: [
      ['Total Libras', totalPounds.toLocaleString('en-US', { maximumFractionDigits: 2 })],
      ['Total Cestas', totalBaskets.toLocaleString('en-US', { maximumFractionDigits: 0 })],
      ['Productos Asegurados', String(reportRows.length)],
      ['Valor Total Asegurado', `$${formatCurrency(totalInsuredValue)}`],
      [`Prima Neta (${premiumRate}%)`, `$${formatCurrency(totalPremium)}`],
      [`IVA (${ivaPercent}%)`, `$${formatCurrency(totalIva)}`]
    ],
    footerRows: [
      ['TOTAL CON IVA', `$${formatCurrency(totalWithIva)}`]
    ]
  });

  let detailHtml = '';
  if (includeDetail && reportRows.length > 0) {
    detailHtml = buildSummaryTableHtml({
      title: `Detalle de Inventario Asegurado (${reportRows.length} producto(s))`,
      columns: [
        { label: 'Código / SKU', align: 'left' },
        { label: 'Descripción', align: 'left' },
        { label: 'Unid.', align: 'right' },
        { label: 'Libras', align: 'right' },
        { label: 'Cestas', align: 'right' },
        { label: 'Valor Asegurado', align: 'right' },
        { label: 'Prima $', align: 'right' }
      ],
      rows: reportRows.map((r) => [
        r.code || r.sku || '—',
        r.material || r.description || '—',
        Number(r.units || 0).toLocaleString('en-US'),
        Number(r.pounds || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        Number(r.baskets || 0).toLocaleString('en-US'),
        `$${formatCurrency(r.insuredValue || 0)}`,
        `$${formatCurrency(r.premium || 0)}`
      ]),
      footerRows: [[
        'TOTALES',
        `${reportRows.length} ítem(s)`,
        totalUnits.toLocaleString('en-US'),
        totalPounds.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        totalBaskets.toLocaleString('en-US'),
        `$${formatCurrency(totalInsuredValue)}`,
        `$${formatCurrency(totalPremium)}`
      ]]
    });
  }

  const excelParams = {
    customerName,
    warehouseName,
    cutoffDate,
    premiumRate,
    reportRows,
    totals: {
      totalPounds,
      totalBaskets,
      totalInsuredValue,
      totalPremium,
      totalIva,
      totalWithIva
    }
  };

  const pdfParams = {
    customerName,
    warehouseName,
    cutoffDate,
    periodLabel,
    premiumRate,
    reportRows,
    totalPounds,
    totalBaskets,
    totalInsuredValue,
    totalPremium,
    totalIva,
    totalWithIva,
    ivaRate
  };

  const templateVariables = {
    cliente: customerName,
    titulo: cut?.title || `Corte de Seguro ${periodLabel}`,
    periodo: periodLabel,
    fecha_corte: cutoffDate ? formatDate(cutoffDate) : '',
    almacen: warehouseName,
    valor_asegurado: `$${formatCurrency(totalInsuredValue)}`,
    prima: `$${formatCurrency(totalPremium)}`,
    iva: `$${formatCurrency(totalIva)}`,
    total: `$${formatCurrency(totalWithIva)}`
  };

  return {
    html: `${summaryHtml}${detailHtml}`,
    summaryOnlyHtml: summaryHtml,
    subject,
    excelParams,
    pdfParams,
    templateVariables
  };
};

export const buildInsuranceCutTemplateVariables = (cut, { contractRates = CONTRACT_INFO } = {}) => {
  if (!cut) return null;
  return buildInsuranceCutEmailTables(cut, { includeDetail: false, contractRates }).templateVariables;
};

export const generateInsuranceCutAttachmentFile = async (cut, format = 'pdf', options = {}) => {
  const built = buildInsuranceCutEmailTables(cut, options);
  const fmt = String(format || 'pdf').toLowerCase();
  const { exportCorteSeguro, exportCorteSeguroPDF } = await import('./exportManager.js');
  if (fmt === 'pdf') {
    return exportCorteSeguroPDF({ ...built.pdfParams, returnFile: true });
  }
  return exportCorteSeguro({
    ...built.excelParams,
    format: fmt === 'csv' ? 'csv' : 'xlsx',
    returnFile: true
  });
};

/**
 * Genera tabla HTML completa (encabezado logístico + líneas de productos + servicios) para un Movimiento individual.
 */
export const buildSingleMovementEmailTable = (
  movement,
  { products = [], settings = {}, contractRates = CONTRACT_INFO } = {}
) => {
  if (!movement) return { html: '', subject: '', templateVariables: null };
  const noteData = buildMovementNoteData({
    movement,
    products,
    settings,
    contractRates,
    includeServices: true
  });

  const typeLabel = movement.type === 'out' ? 'SALIDA (Despacho)' : 'ENTRADA (Ingreso)';
  const refLabel = `${movement.refType || 'Doc.'} #${movement.refNumber || 'S/N'}`;
  const subject = formatSingleMovementEmailSubject(movement);

  const metaParts = [
    `Fecha: ${noteData.formattedDate || formatDate(movement.date) || '—'}`,
    movement.timeStart ? `Hora: ${String(movement.timeStart).slice(0, 5)}${movement.timeEnd ? ` a ${String(movement.timeEnd).slice(0, 5)}` : ''}` : '',
    movement.equipment ? `Contenedor / Equipo: ${movement.equipment}` : '',
    movement.carrier ? `Transporte: ${movement.carrier}` : '',
    movement.seal ? `Marchamo: ${movement.seal}` : ''
  ].filter(Boolean);

  const itemsHtml = buildSummaryTableHtml({
    title: `${noteData.noteTitle || typeLabel} — ${refLabel}`,
    subtitle: metaParts.join(' · '),
    columns: [
      { label: 'SKU', align: 'left' },
      { label: 'Descripción', align: 'left' },
      { label: 'Temp. (°C)', align: 'center' },
      { label: 'Unidades', align: 'right' },
      { label: 'Libras', align: 'right' },
      { label: 'Cestas', align: 'right' }
    ],
    rows: (noteData.items || []).map((it) => [
      it.sku || '—',
      it.description || '—',
      it.hasTemp ? it.tempFormatted : (it.temperature !== null && it.temperature !== undefined && it.temperature !== '' ? `${it.temperature} °C` : '—'),
      Number(it.qtyUnits || 0).toLocaleString('en-US'),
      formatMovementPounds(it.qtyPounds || 0),
      Number(it.qtyBaskets || 0).toLocaleString('en-US')
    ]),
    footerRows: [[
      'TOTALES',
      `${(noteData.items || []).length} producto(s)`,
      '',
      Number(noteData.totals?.totalUnits || 0).toLocaleString('en-US'),
      formatMovementPounds(noteData.totals?.totalPounds || 0),
      Number(noteData.totals?.totalBaskets || 0).toLocaleString('en-US')
    ]]
  });

  const services = Array.isArray(movement.services) ? movement.services : [];
  let servicesHtml = '';
  if (services.length > 0) {
    const srvTotal = services.reduce((acc, s) => acc + (Number(s?.value) || 0), 0);
    servicesHtml = buildSummaryTableHtml({
      title: 'Servicios Asociados al Movimiento',
      columns: [
        { label: 'Concepto', align: 'left' },
        { label: 'Cantidad', align: 'right' },
        { label: 'Valor $', align: 'right' }
      ],
      rows: services.map((s) => [
        s.description || 'Servicio',
        Number(s.quantity ?? 1).toLocaleString('en-US', { maximumFractionDigits: 3 }),
        `$${formatCurrency(s.value || 0)}`
      ]),
      footerRows: [['TOTAL SERVICIOS', '', `$${formatCurrency(srvTotal)}`]]
    });
  }

  const templateVariables = {
    tipo_nota: noteData.noteShortLabel || noteData.noteTitle || 'Comprobante',
    referencia: refLabel,
    fecha: noteData.formattedDate || (movement.date ? formatDate(movement.date) : ''),
    unidades: Number(noteData.totals?.totalUnits || 0).toLocaleString('en-US'),
    libras: formatMovementPounds(noteData.totals?.totalPounds || 0),
    cestas: Number(noteData.totals?.totalBaskets || 0).toLocaleString('en-US')
  };

  return {
    html: `${itemsHtml}${servicesHtml}`,
    subject,
    noteParams: {
      movement,
      products,
      settings,
      contractRates,
      includeServices: true
    },
    templateVariables
  };
};

export const buildSingleMovementTemplateVariables = (
  movement,
  { products = [], settings = {}, contractRates = CONTRACT_INFO } = {}
) => {
  if (!movement) return null;
  return buildSingleMovementEmailTable(movement, { products, settings, contractRates }).templateVariables;
};

export const generateSingleMovementAttachmentFile = async (movement, format = 'pdf', ctx = {}) => {
  const built = buildSingleMovementEmailTable(movement, ctx);
  const fmt = String(format || 'pdf').toLowerCase();
  if (fmt === 'pdf') {
    return downloadMovementNotePdf({ ...built.noteParams, returnFile: true });
  }
  if (fmt === 'word' || fmt === 'doc') {
    return downloadMovementNoteWord({ ...built.noteParams, returnFile: true });
  }
  const { exportMovimientos } = await import('./exportManager.js');
  return exportMovimientos({
    movements: [movement],
    products: ctx.products || [],
    format: fmt === 'csv' ? 'csv' : 'xlsx',
    returnFile: true
  });
};

/**
 * Genera tabla HTML estilo Excel para un listado/rango de movimientos.
 */
export const buildMovementsListEmailTable = (
  movementsList = [],
  { products = [], startDate = '', endDate = '', typeFilter = 'all', maxRows = 60 } = {}
) => {
  const list = Array.isArray(movementsList) ? movementsList : [];
  const productMap = new Map((products || []).map((p) => [String(p.id), p]));

  let totalUnits = 0;
  let totalPounds = 0;
  let totalBaskets = 0;

  const rows = list.slice(0, maxRows).map((m) => {
    const items = Array.isArray(m.items) ? m.items : [];
    const mUnits = items.reduce((s, it) => s + (Number(it.qtyUnits) || 0), 0);
    const mPounds = items.reduce((s, it) => s + (Number(it.qtyPounds) || 0), 0);
    const mBaskets = items.reduce((s, it) => s + (Number(it.qtyBaskets) || 0), 0);

    const skuPreview = items
      .slice(0, 3)
      .map((it) => {
        const prod = productMap.get(String(it.productId));
        return prod ? `${prod.sku} (${prod.description || ''})`.trim() : (it.sku || '');
      })
      .filter(Boolean)
      .join(', ');

    return [
      formatDate(m.date),
      m.type === 'out' ? 'SALIDA' : 'ENTRADA',
      m.equipment || '—',
      `${m.refType || 'Doc.'} #${m.refNumber || 'S/N'}`,
      items.length > 3 ? `${skuPreview} (+${items.length - 3} más)` : (skuPreview || `${items.length} ítem(s)`),
      mUnits.toLocaleString('en-US'),
      formatMovementPounds(mPounds),
      mBaskets.toLocaleString('en-US')
    ];
  });

  for (const m of list) {
    for (const it of (m.items || [])) {
      totalUnits += Number(it.qtyUnits) || 0;
      totalPounds += Number(it.qtyPounds) || 0;
      totalBaskets += Number(it.qtyBaskets) || 0;
    }
  }

  const rangeStr = (startDate || endDate)
    ? `${startDate ? formatDate(startDate) : 'Inicio'} al ${endDate ? formatDate(endDate) : 'Actual'}`
    : 'Todos los períodos';
  const typeLabel = typeFilter === 'in' ? 'Solo Entradas' : (typeFilter === 'out' ? 'Solo Salidas' : 'Entradas y Salidas');

  const html = buildSummaryTableHtml({
    title: `Reporte de Movimientos (${list.length} registro${list.length === 1 ? '' : 's'})`,
    subtitle: `Período: ${rangeStr} · Filtro: ${typeLabel}${list.length > maxRows ? ` (mostrando primeros ${maxRows} en tabla)` : ''}`,
    columns: [
      { label: 'Fecha', align: 'left' },
      { label: 'Tipo', align: 'center' },
      { label: 'Contenedor / Equipo', align: 'left' },
      { label: 'Documento', align: 'left' },
      { label: 'Productos', align: 'left' },
      { label: 'Unid.', align: 'right' },
      { label: 'Libras', align: 'right' },
      { label: 'Cestas', align: 'right' }
    ],
    rows,
    footerRows: [[
      'TOTAL GENERAL',
      `${list.length} mov.`,
      '',
      '',
      '',
      totalUnits.toLocaleString('en-US'),
      formatMovementPounds(totalPounds),
      totalBaskets.toLocaleString('en-US')
    ]]
  });

  const templateVariables = {
    cantidad: String(list.length),
    rango: (startDate || endDate)
      ? `${startDate ? formatDate(startDate) : 'Inicio'} al ${endDate ? formatDate(endDate) : 'Actual'}`
      : 'Todos los registros filtrados',
    unidades: totalUnits.toLocaleString('en-US'),
    libras: totalPounds.toLocaleString('en-US', { maximumFractionDigits: 2 }),
    cestas: totalBaskets.toLocaleString('en-US')
  };

  return {
    html,
    subject: formatMovementsListEmailSubject({
      count: list.length,
      startDate,
      endDate,
      typeFilter
    }),
    templateVariables
  };
};

export const buildMovementsListTemplateVariables = (
  movementsList = [],
  { products = [], startDate = '', endDate = '', typeFilter = 'all' } = {}
) => buildMovementsListEmailTable(movementsList, {
  products,
  startDate,
  endDate,
  typeFilter,
  maxRows: 1
}).templateVariables;

const getLocalIsoDate = (dateObj = new Date()) => {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

/**
 * Calcula variables y tabla resumen para la plantilla "Resumen de Actividad" (summary)
 * a partir de productos, movimientos y unidades por categoría.
 */
export const buildSummaryEmailData = ({
  products = [],
  movements = [],
  categoryUnits = {},
  startDate = '',
  endDate = '',
  contractRates = CONTRACT_INFO
} = {}) => {
  const rates = contractRates || CONTRACT_INFO;
  const ivaRate = Number(rates.ivaRate ?? CONTRACT_INFO.ivaRate ?? 0.13);
  const ivaPercent = Math.round(ivaRate * 100);
  const clientName = rates.clientName || CONTRACT_INFO.clientName;

  const today = new Date();
  const firstOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
  let resolvedStart = String(startDate || '').slice(0, 10) || getLocalIsoDate(firstOfMonth);
  let resolvedEnd = String(endDate || '').slice(0, 10) || getLocalIsoDate(today);
  if (resolvedStart > resolvedEnd) {
    const tmp = resolvedStart;
    resolvedStart = resolvedEnd;
    resolvedEnd = tmp;
  }

  const summaryData = calculateSummaryReport({
    products,
    movements,
    categoryUnits,
    startDate: resolvedStart,
    endDate: resolvedEnd
  });

  const groupedData = {};
  summaryData.forEach((item) => {
    if (!groupedData[item.categoria]) {
      groupedData[item.categoria] = { totalStock: 0, totalMonto: 0 };
    }
    groupedData[item.categoria].totalStock += Number(item.stockFinal || 0);
    groupedData[item.categoria].totalMonto = round2(groupedData[item.categoria].totalMonto + round2(item.total));
  });

  const servicesData = [];
  (Array.isArray(movements) ? movements : []).forEach((m) => {
    const mDateStr = String(m?.date || '').slice(0, 10);
    if (mDateStr && mDateStr >= resolvedStart && mDateStr <= resolvedEnd && Array.isArray(m.services)) {
      m.services.forEach((s) => {
        const res = resolveServiceDetails(s);
        servicesData.push({
          date: mDateStr,
          description: res.description,
          quantity: res.quantity,
          unitPrice: res.unitPrice,
          value: Number(res.value || 0),
          ref: m.refNumber
        });
      });
    }
  });

  const totalServicios = round2(servicesData.reduce((acc, curr) => acc + round2(curr.value), 0));
  const invTotal = round2(summaryData.reduce((acc, curr) => acc + round2(curr.total), 0));
  const reportSubtotal = round2(invTotal + totalServicios);
  const reportIva = round2(reportSubtotal * ivaRate);
  const reportGrandTotal = round2(reportSubtotal + reportIva);

  const catRows = Object.keys(groupedData).map((cat) => [
    cat,
    Number(groupedData[cat].totalStock || 0).toLocaleString('en-US', { maximumFractionDigits: 3 }),
    `$${formatCurrency(groupedData[cat].totalMonto)}`
  ]);
  catRows.push(['Valoración Inventario', '—', `$${formatCurrency(invTotal)}`]);
  catRows.push(['Servicios Extraordinarios', `${servicesData.length} reg.`, `$${formatCurrency(totalServicios)}`]);
  catRows.push(['Subtotal', '—', `$${formatCurrency(reportSubtotal)}`]);
  catRows.push([`IVA (${ivaPercent}%)`, '—', `$${formatCurrency(reportIva)}`]);

  const summaryOnlyHtml = buildSummaryTableHtml({
    title: 'Resumen de Actividad por Categoría',
    subtitle: `${clientName} · Del ${formatDate(resolvedStart)} al ${formatDate(resolvedEnd)}`,
    columns: [
      { label: 'Categoría / Concepto', align: 'left' },
      { label: 'Stock Final / Cant.', align: 'right' },
      { label: 'Monto (USD)', align: 'right' }
    ],
    rows: catRows,
    footerRows: [['GRAN TOTAL', '', `$${formatCurrency(reportGrandTotal)}`]]
  });

  const templateVariables = {
    cliente: clientName,
    fecha_inicio: formatDate(resolvedStart),
    fecha_fin: formatDate(resolvedEnd),
    almacenaje: `$${formatCurrency(invTotal)}`,
    servicios: `$${formatCurrency(totalServicios)}`,
    subtotal: `$${formatCurrency(reportSubtotal)}`,
    iva: `$${formatCurrency(reportIva)}`,
    total: `$${formatCurrency(reportGrandTotal)}`
  };

  return {
    startDate: resolvedStart,
    endDate: resolvedEnd,
    summaryOnlyHtml,
    subject: `Resumen de Actividad (${formatDate(resolvedStart)} al ${formatDate(resolvedEnd)})`,
    templateVariables
  };
};

export const buildSummaryTemplateVariables = (params = {}) => buildSummaryEmailData(params).templateVariables;

export const generateMovementsListAttachmentFile = async (movementsList = [], format = 'xlsx', ctx = {}) => {
  const fmt = String(format || 'xlsx').toLowerCase();
  if (fmt === 'pdf') {
    return downloadMovementsListPdf({
      movements: movementsList,
      products: ctx.products || [],
      settings: ctx.settings || {},
      contractRates: ctx.contractRates || CONTRACT_INFO,
      typeFilter: ctx.typeFilter || 'all',
      returnFile: true
    });
  }
  if (fmt === 'word' || fmt === 'doc') {
    return downloadMovementsListWord({
      movements: movementsList,
      products: ctx.products || [],
      settings: ctx.settings || {},
      contractRates: ctx.contractRates || CONTRACT_INFO,
      typeFilter: ctx.typeFilter || 'all',
      returnFile: true
    });
  }
  const { exportMovimientos } = await import('./exportManager.js');
  return exportMovimientos({
    movements: movementsList,
    products: ctx.products || [],
    format: fmt === 'csv' ? 'csv' : 'xlsx',
    returnFile: true
  });
};
