/**
 * Motor puro de cálculo e integridad en cascada para Cuadro Cliente Cuarto Frío (Resumen 2).
 */
import { round2 } from './formatUtils.js';

/**
 * Garantiza integridad matemática en cascada:
 * Saldo Inicial (Día N) === Saldo Final (Día N-1), recalculando desde `startIndex`.
 * Si `options.preserveStockFinalAtIndex` es true, conserva el `stockFinal` editado en `startIndex`,
 * recalcula su `totalMonto` y propaga su saldo final como `stockInicial` del día siguiente.
 */
export const ensureCascadingIntegrity = (rows, defaultRate = 0.001, startIndex = 0, options = {}) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const normalized = rows.map(r => ({ ...r }));
  const begin = Math.max(0, Number(startIndex) || 0);
  const preserveStockFinalAtIndex = Boolean(options?.preserveStockFinalAtIndex);

  for (let i = begin; i < normalized.length; i++) {
    if (i > 0) {
      normalized[i].stockInicial = Number(normalized[i - 1].stockFinal) || 0;
    }
    const init = Number(normalized[i].stockInicial) || 0;
    const ent = Number(normalized[i].entradas) || 0;
    const sal = Number(normalized[i].salidas) || 0;
    if ((preserveStockFinalAtIndex && i === begin) || normalized[i]._manualStockFinal) {
      normalized[i].stockFinal = Number(normalized[i].stockFinal) || 0;
    } else {
      normalized[i].stockFinal = init + ent - sal;
    }
    const rawPrecio = normalized[i].precio;
    const parsedPrecio =
      rawPrecio === '' || rawPrecio === null || rawPrecio === undefined
        ? defaultRate
        : Number(rawPrecio);
    const effectivePrecio = Number.isNaN(parsedPrecio) ? defaultRate : parsedPrecio;
    normalized[i].totalMonto = normalized[i].stockFinal * effectivePrecio;
  }
  return normalized;
};

/**
 * Calcula totales acumulados de una serie diaria (Congelados o Preparados).
 * Redondea el monto acumulado del rubro con `round2` para mantener congruencia fiscal exacta.
 */
export const calculateStorageTotals = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { invInicial: 0, entradas: 0, salidas: 0, stockFinal: 0, totalMonto: 0 };
  }
  let invInicial = 0;
  let entradas = 0;
  let salidas = 0;
  let stockFinal = 0;
  let totalMonto = 0;

  for (const r of rows) {
    invInicial += Number(r?.stockInicial) || 0;
    entradas += Number(r?.entradas) || 0;
    salidas += Number(r?.salidas) || 0;
    stockFinal += Number(r?.stockFinal) || 0;
    totalMonto += Number(r?.totalMonto) || 0;
  }

  return { invInicial, entradas, salidas, stockFinal, totalMonto: round2(totalMonto) };
};

/**
 * Calcula los totales financieros consolidados de Summary2 aplicando `round2` canónico por rubro,
 * subtotal, IVA y gran total (elimina discrepancias de $0.01 frente a DTE SIPE).
 */
export const calculateSummary2Financials = ({
  congMonto = 0,
  prepMonto = 0,
  servMonto = 0,
  ivaRate = 0.13
} = {}) => {
  const congeladosMonto = round2(congMonto);
  const preparadosMonto = round2(prepMonto);
  const serviciosMonto = round2(servMonto);
  const totalAlmacenaje = round2(congeladosMonto + preparadosMonto);
  const subtotal = round2(totalAlmacenaje + serviciosMonto);
  const iva = round2(subtotal * Number(ivaRate ?? 0.13));
  const totalGeneral = round2(subtotal + iva);
  return {
    congeladosMonto,
    preparadosMonto,
    serviciosMonto,
    totalAlmacenaje,
    subtotal,
    iva,
    totalGeneral
  };
};
