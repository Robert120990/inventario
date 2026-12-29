// Tarifas y Reglas del Contrato Almacenadora LIL y Avícola Salvadoreña 2025-2026
import { round2 } from './formatUtils.js';

export const CONTRACT_INFO = {
  clientName: 'Avícola Salvadoreña, S.A. de C.V.',
  contractorName: 'Inversiones LIL, S.A. de C.V.',
  facility: 'Cuarto Frío San Martín (Km 19 Carretera Panamericana)',
  period: '16 de Enero 2025 - 15 de Enero 2026',
  cutoffs: [10, 25], // Días 10 y 25 de cada mes calendario
  defaultStorageRatePounds: 0.001, // $0.001 por libra / día (Producto Crudo)
  defaultStorageRateBaskets: 0.038, // $0.038 por cesta / día (Productos cocinados/patties)
  palletBasketCapacity: 35, // 35 cestas por pallet ($1.33 / pallet / día)
  ivaRate: 0.13, // IVA 13%
  insuranceRate: 0.10 // 0.10% sobre valor CIF
};

// Catálogo de Servicios Especiales / Extraordinarios según Anexo A
export const EXTRA_SERVICE_PRESETS = [
  { id: 'rastra_habil', label: 'Descarga y Carga Rastra (Horas hábiles)', unitPrice: 54.00, unitLabel: 'Servicio' },
  { id: 'rastra_nohabil', label: 'Descarga y Carga Rastra (Horas no hábiles)', unitPrice: 95.00, unitLabel: 'Servicio' },
  { id: 'camion8_habil', label: 'Descarga y Carga Camión 8 Ton (Horas hábiles)', unitPrice: 30.00, unitLabel: 'Servicio' },
  { id: 'camion8_nohabil', label: 'Descarga y Carga Camión 8 Ton (Horas no hábiles)', unitPrice: 60.00, unitLabel: 'Servicio' },
  { id: 'camion5_habil', label: 'Descarga y Carga Camión 5 Ton (Horas hábiles)', unitPrice: 25.00, unitLabel: 'Servicio' },
  { id: 'camion5_nohabil', label: 'Descarga y Carga Camión 5 Ton (Horas no hábiles)', unitPrice: 50.00, unitLabel: 'Servicio' },
  { id: 'hora_extra_normal', label: 'Hora Extra (Día Normal / Horas no hábiles)', unitPrice: 50.00, unitLabel: 'Horas' },
  { id: 'hora_extra_festivo', label: 'Hora Extra (Día Festivo / No hábil)', unitPrice: 60.00, unitLabel: 'Horas' }
];

// Tabla de tarifas por temperatura fuera de rango (-18°C a -20°C)
// Precios por libra recibida según Anexo A
export const TEMPERATURE_RATES = {
  '-13': 0.003,
  '-12': 0.004,
  '-11': 0.005,
  '-10': 0.006,
  '-9': 0.007,
  '-8': 0.008,
  '-7': 0.009,
  '-6': 0.010,
  '-5': 0.012,
  '-4': 0.014,
  '-3': 0.016,
  '-2': 0.018,
  '-1': 0.020,
  '0': 0.022,
  '1': 0.024,
  '2': 0.026,
  '3': 0.028,
  '4': 0.030,
  '5': 0.032,
  '6': 0.034
};

/**
 * Formatea la temperatura para visualización en reportes y descripciones.
 * Si el valor está entre -14.0°C y -13.95°C (ej. -13.97°C), usa 2 decimales para evitar que se redondee a -14.0°C.
 */
export const formatTemperatureDisplay = (tempCelsius) => {
  const num = Number(tempCelsius);
  if (isNaN(num)) return '0.0';

  let formatted = '';
  if (num > -14.0 && num < -13.95) {
    formatted = num.toFixed(2);
  } else if (Number.isInteger(num)) {
    formatted = num.toFixed(1);
  } else {
    const str = num.toFixed(2);
    formatted = str.endsWith('0') ? num.toFixed(1) : str;
  }

  return num > 0 ? `+${formatted}` : formatted;
};

/**
 * Obtiene la tarifa por libra según la temperatura en °C.
 * Si la temperatura es -14.0°C o menor (más fría), la tarifa es $0 (dentro del rango permitido).
 * Si es estrictamente mayor a -14.0°C (ej. -13.999°C, -13.9°C, -13.0°C), aplica el cobro según el contrato.
 * Si es mayor que +6°C, se aplica la tarifa máxima de 6°C ($0.034).
 */
export const getTemperatureRate = (tempCelsius) => {
  if (tempCelsius === null || tempCelsius === undefined || isNaN(Number(tempCelsius))) return 0;
  const num = Number(tempCelsius);
  if (num <= -14.0) return 0; // -14.0 exacto o menor no tiene cobro

  // Para temperaturas fuera de rango (> -14.0°C), se aplica el escalafón del contrato
  // Ej: -13.999°C o -13.0°C caen en -13°C ($0.003), -12.4°C en -12°C ($0.004), etc.
  const tempKey = Math.min(6, Math.max(-13, Math.ceil(num)));
  return TEMPERATURE_RATES[String(tempKey)] || 0;
};

/**
 * Calcula el cobro extraordinario por temperatura fuera de rango (> -14.0°C)
 * @param {number} tempCelsius Temperatura promedio registrada
 * @param {number} pounds Total de libras recibidas en el movimiento
 * @param {boolean} isAverage Indica si es promedio de temperatura
 */
export const calculateTemperatureService = (tempCelsius, pounds, isAverage = true) => {
  const numTemp = Number(tempCelsius);
  const rate = getTemperatureRate(numTemp);
  if (rate <= 0 || !pounds || pounds <= 0) return null;

  const formattedTemp = formatTemperatureDisplay(numTemp);
  const prefix = isAverage ? 'Temperatura Promedio' : 'Temperatura';

  return {
    description: `${prefix} ${formattedTemp}°C (${Number(pounds).toLocaleString('en-US', { maximumFractionDigits: 2 })} lbs)`,
    quantity: Number(pounds),
    unitPrice: rate,
    value: round2(pounds * rate)
  };
};

/**
 * Resuelve y normaliza los detalles de un servicio extraordinario.
 * Únicamente para servicios legados de temperatura (`/^temperatura/i`) registrados con cantidad <= 1,
 * extrae las libras reales desde la descripción (ej. "(1425 lbs)"), calcula el precio unitario por libra
 * y conserva el valor total $.
 */
export const resolveServiceDetails = (s) => {
  if (!s) return { description: '', quantity: 1, unitPrice: 0, value: 0 };
  if (s._manualEdit) {
    const qty = s.quantity === '' ? '' : (s.quantity !== undefined && s.quantity !== null && !isNaN(Number(s.quantity)) ? Number(s.quantity) : 0);
    const price = s.unitPrice === '' ? '' : (s.unitPrice !== undefined && s.unitPrice !== null && !isNaN(Number(s.unitPrice)) ? Number(s.unitPrice) : 0);
    const numQty = Number(qty) || 0;
    const numPrice = Number(price) || 0;
    const val = round2(numQty * numPrice);
    return {
      ...s,
      description: String(s.description || ''),
      quantity: qty,
      unitPrice: price,
      value: val
    };
  }

  let qty = s.quantity === undefined || s.quantity === null || s.quantity === '' ? NaN : Number(s.quantity);
  let price = s.unitPrice === undefined || s.unitPrice === null || s.unitPrice === '' ? NaN : Number(s.unitPrice);
  let val = Number(s.value ?? 0);
  const desc = String(s.description || '');

  // Restringir la inferencia de libras estrictamente a servicios de temperatura (^Temperatura) con qty <= 1
  const isTemperatureService = /^temperatura/i.test(desc.trim());
  if (isTemperatureService && (Number.isNaN(qty) || qty <= 1)) {
    const lbsMatch = desc.match(/([0-9,]+(?:\.[0-9]+)?)\s*lbs/i);
    if (lbsMatch) {
      const extractedLbs = parseFloat(lbsMatch[1].replace(/,/g, ''));
      if (!Number.isNaN(extractedLbs) && extractedLbs > 0) {
        qty = extractedLbs;
        if (val > 0 && (price === val || Number.isNaN(price) || price === 0 || price >= 1)) {
          price = Number((val / extractedLbs).toFixed(5));
        }
      }
    }
  }

  if (Number.isNaN(qty) || qty <= 0) qty = 1;
  if (Number.isNaN(price) || price <= 0) {
    price = qty > 0 && val > 0 ? Number((val / qty).toFixed(5)) : val;
  }
  if (val === 0 && qty > 0 && price > 0) {
    val = round2(qty * price);
  }

  return {
    ...s,
    description: desc,
    quantity: qty,
    unitPrice: price,
    value: val
  };
};

/**
 * Hidrata dinámicamente las tarifas y parámetros del contrato desde el backend (/api/contract-rates)
 * mutando las referencias exportadas en memoria para mantener compatibilidad 100% síncrona.
 */
export const applyDynamicContractRates = (customRates) => {
  if (!customRates || typeof customRates !== 'object') return CONTRACT_INFO;

  const source = customRates.rates && typeof customRates.rates === 'object'
    ? customRates.rates
    : (customRates.contractInfo && typeof customRates.contractInfo === 'object' ? customRates.contractInfo : customRates);

  const stringFields = ['clientName', 'contractorName', 'facility', 'period'];
  stringFields.forEach((key) => {
    if (typeof source[key] === 'string' && source[key].trim()) {
      CONTRACT_INFO[key] = source[key].trim();
    }
  });

  if (Array.isArray(source.cutoffs) && source.cutoffs.length > 0) {
    CONTRACT_INFO.cutoffs = source.cutoffs.map(Number).filter(n => !isNaN(n) && n > 0);
  }

  const numericFields = [
    'defaultStorageRatePounds',
    'defaultStorageRateBaskets',
    'palletBasketCapacity',
    'ivaRate',
    'insuranceRate'
  ];
  numericFields.forEach((key) => {
    if (source[key] !== undefined && source[key] !== null && !isNaN(Number(source[key]))) {
      const val = Number(source[key]);
      if (val >= 0) {
        CONTRACT_INFO[key] = val;
      }
    }
  });

  const presets = source.extraServicePresets || customRates.extraServicePresets;
  if (Array.isArray(presets) && presets.length > 0) {
    EXTRA_SERVICE_PRESETS.splice(0, EXTRA_SERVICE_PRESETS.length, ...presets);
  }

  const tempRates = source.temperatureRates || customRates.temperatureRates;
  if (tempRates && typeof tempRates === 'object') {
    Object.entries(tempRates).forEach(([k, v]) => {
      if (!isNaN(Number(v))) {
        TEMPERATURE_RATES[String(k)] = Number(v);
      }
    });
  }

  return CONTRACT_INFO;
};
