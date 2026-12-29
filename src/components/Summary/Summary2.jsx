import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useInventory } from '../../context/InventoryContext';
import { 
  FileText, Download, FileSpreadsheet, FileOutput, Layers, Package, 
  Snowflake, Lock, Unlock, History, RotateCcw, Save, Receipt,
  CheckCircle2, RefreshCw, Search, X, Check, Eye, Pencil, Plus, Trash2, Zap, Mail, ClipboardCopy
} from 'lucide-react';
import { formatDate, formatCurrency, formatPrice, round2 } from '../../utils/formatUtils';
import { CONTRACT_INFO, EXTRA_SERVICE_PRESETS, resolveServiceDetails } from '../../utils/contractRates';
import { toast } from 'react-hot-toast';
import { DatePicker, DateQuickPresets, getLocalDateStr } from '../Common/DatePicker';
import {
  normalizeDateOnly,
  buildInclusiveDateRange,
  resolveCutPeriod,
  computeNextLiveCutRange
} from '../../utils/dailyCutDateUtils';
import MovementForm from '../Movements/MovementForm';
import SipeBillingModal from '../Billing/SipeBillingModal';
import SendDocumentEmailModal from '../Email/SendDocumentEmailModal';
import { buildSummaryTableHtml, copyRichTableToClipboard } from '../../utils/emailHtmlUtils';
import { buildDailyCutEmailTables } from '../../utils/emailSystemDataBuilders';
import { ensureCascadingIntegrity, calculateStorageTotals } from '../../utils/summary2Engine';
import { exportSummary2PDF, exportSummary2Word } from '../../utils/summary2Exporters';

const AUTO_DAILY_CUT_TITLE_RE = /^Corte\s+\d{2}\/\d{2}\/\d{4}\s+al\s+\d{2}\/\d{2}\/\d{4}$/i;

const attachServiceUids = (rows) => {
  if (!Array.isArray(rows)) return [];
  return rows.map((s, idx) => (
    s && s._uid
      ? s
      : { ...s, _uid: s?.id ? `srv-${s.id}` : `srv-${idx}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` }
  ));
};

const Summary2 = ({ openHistoryOnLoad }) => {
  const { 
    products, 
    movements, 
    categoryUnits, 
    canExport, 
    canView,
    canCreate,
    canEdit,
    dailyCuts,
    contractRates,
    fetchDailyCuts, 
    fetchDailyCutById, 
    createDailyCut, 
    updateDailyCut, 
    setDailyCutLockStatus,
    openCutHistoryModal,
    selectedCutForSummary,
    setSelectedCutForSummary,
    setActiveDailyCutId
  } = useInventory();
  
  const allowExport = canExport('summary2');
  const canSendEmail = Boolean((canView && canView('email')) || (canCreate && canCreate('email')) || (canEdit && canEdit('email')));
  const allowCreateCut = Boolean((canCreate && canCreate('summary2')) || (canEdit && canEdit('summary2')));
  const allowEditCut = Boolean(canEdit && canEdit('summary2'));
  const allowEditMovement = canEdit ? canEdit('movements') : true;

  const ratePounds = Number(contractRates?.defaultStorageRatePounds ?? CONTRACT_INFO.defaultStorageRatePounds ?? 0.001);
  const rateBaskets = Number(contractRates?.defaultStorageRateBaskets ?? CONTRACT_INFO.defaultStorageRateBaskets ?? 0.038);
  const palletCapacity = Number(contractRates?.palletBasketCapacity ?? CONTRACT_INFO.palletBasketCapacity ?? 35);
  const palletDailyRate = Number((rateBaskets * palletCapacity).toFixed(2));
  const ivaRate = Number(contractRates?.ivaRate ?? CONTRACT_INFO.ivaRate ?? 0.13);
  const ivaPercent = Math.round(ivaRate * 100);
  
  // Rango de fechas inicial inteligente:
  // - Si viene cargando un corte desde el historial, adopta de inmediato su período congelado real.
  // - En Modo en Vivo, inicia automáticamente en (último corte + 1 día) hasta hoy.
  const [startDate, setStartDate] = useState(() => {
    if (selectedCutForSummary) {
      return resolveCutPeriod(selectedCutForSummary).startDate;
    }
    return computeNextLiveCutRange(dailyCuts).startDate;
  });
  const [endDate, setEndDate] = useState(() => {
    if (selectedCutForSummary) {
      return resolveCutPeriod(selectedCutForSummary).endDate;
    }
    return computeNextLiveCutRange(dailyCuts).endDate;
  });
  const [clientName, setClientName] = useState(CONTRACT_INFO.clientName);
  const [selectedCategory, setSelectedCategory] = useState('all'); // 'all' | 'Preparados' | 'Congelados'

  // Estados para Cortes Congelados e Historial
  const [activeCut, setActiveCut] = useState(null); // null = Modo en Vivo, Objeto = Corte Congelado
  const [isLocked, setIsLocked] = useState(true); // Bloqueo de edición del corte
  const [customCongelados, setCustomCongelados] = useState(null);
  const [customPreparados, setCustomPreparados] = useState(null);
  const [customServices, setCustomServices] = useState(null);

  // Estados de interfaz y modales
  const [cutsList, setCutsList] = useState(() => (Array.isArray(dailyCuts) ? dailyCuts : []));
  const [freezeModalOpen, setFreezeModalOpen] = useState(false);
  const [billingModalOpen, setBillingModalOpen] = useState(false);
  const [emailModalOpen, setEmailModalOpen] = useState(false);
  const [freezeTitle, setFreezeTitle] = useState('');
  const [isSavingCut, setIsSavingCut] = useState(false);
  const [saveStatus, setSaveStatus] = useState(null); // 'saving' | 'saved' | null
  
  // Estado para el modal de desglose de movimientos vinculados (Doble clic / botón en entradas y salidas)
  const [movementModalParams, setMovementModalParams] = useState(null);
  const [movementSearch, setMovementSearch] = useState('');
  const [editingMovement, setEditingMovement] = useState(null);
  
  const autoSaveTimerRef = useRef(null);
  const saveStatusTimerRef = useRef(null);
  const pendingDateSyncRef = useRef(false);
  const activeCutRef = useRef(selectedCutForSummary || null);
  const isLockedRef = useRef(true);
  const hasInitialCutsRef = useRef(Array.isArray(dailyCuts) && dailyCuts.length > 0);
  const userModifiedLiveDatesRef = useRef(false);
  const isFreezingCutRef = useRef(false);
  const latestStateRef = useRef({
    activeCut: null,
    congeladosRows: [],
    preparadosRows: [],
    servicesData: [],
    startDate: '',
    endDate: '',
    clientName: CONTRACT_INFO.clientName
  });

  useEffect(() => {
    isLockedRef.current = isLocked;
  }, [isLocked]);

  // Sincronizar referencia inmediata del corte activo e identificador global para el modal de historial
  useEffect(() => {
    activeCutRef.current = activeCut;
    if (setActiveDailyCutId) {
      setActiveDailyCutId(activeCut?.id || null);
    }
  }, [activeCut, setActiveDailyCutId]);

  useEffect(() => {
    return () => {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
      if (saveStatusTimerRef.current) clearTimeout(saveStatusTimerRef.current);
      if (setActiveDailyCutId) setActiveDailyCutId(null);
    };
  }, [setActiveDailyCutId]);

  // Accesibilidad: cerrar modales activos con la tecla Escape (del más interno al más externo)
  useEffect(() => {
    if (!editingMovement && !movementModalParams && !freezeModalOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      if (editingMovement) {
        setEditingMovement(null);
      } else if (movementModalParams) {
        setMovementModalParams(null);
      } else if (freezeModalOpen && !isSavingCut) {
        setFreezeModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingMovement, movementModalParams, freezeModalOpen, isSavingCut]);

  // Cargar cortes registrados al iniciar solo si aún no se hidrataron desde el contexto/módulo
  useEffect(() => {
    if (hasInitialCutsRef.current) return undefined;
    let cancelled = false;
    fetchDailyCuts().then(cuts => {
      if (cancelled || !Array.isArray(cuts)) return;
      setCutsList(cuts);
      if (!activeCutRef.current && !isFreezingCutRef.current && !userModifiedLiveDatesRef.current) {
        const nextRange = computeNextLiveCutRange(cuts);
        setStartDate(nextRange.startDate);
        setEndDate(nextRange.endDate);
      }
    });
    return () => { cancelled = true; };
  }, [fetchDailyCuts]);

  // Sincronización reactiva cuando cambia dailyCuts en el contexto (ej. al eliminar un corte o hidratar bootstrap)
  useEffect(() => {
    if (!Array.isArray(dailyCuts)) return;
    setCutsList(dailyCuts);

    // Si el corte que se estaba viendo fue eliminado desde el historial, volver a Modo en Vivo
    if (activeCutRef.current && !isFreezingCutRef.current && !activeCutRef.current.offlinePending) {
      const stillExists = dailyCuts.some(c => String(c.id) === String(activeCutRef.current.id));
      if (!stillExists) {
        if (autoSaveTimerRef.current) {
          clearTimeout(autoSaveTimerRef.current);
          autoSaveTimerRef.current = null;
        }
        pendingDateSyncRef.current = false;
        activeCutRef.current = null;
        userModifiedLiveDatesRef.current = false;
        setActiveCut(null);
        setCustomCongelados(null);
        setCustomPreparados(null);
        setCustomServices(null);
        setIsLocked(false);
        setSaveStatus(null);
        const nextRange = computeNextLiveCutRange(dailyCuts);
        setStartDate(nextRange.startDate);
        setEndDate(nextRange.endDate);
        return;
      }
    }

    if (!activeCutRef.current && !selectedCutForSummary && !isFreezingCutRef.current && !userModifiedLiveDatesRef.current) {
      const nextRange = computeNextLiveCutRange(dailyCuts);
      setStartDate(nextRange.startDate);
      setEndDate(nextRange.endDate);
    }
  }, [dailyCuts, selectedCutForSummary]);

  // Controladores de fecha sincronizados
  const handleStartDateChange = (newStart) => {
    if (activeCut && isLocked) return;
    if (!activeCut) userModifiedLiveDatesRef.current = true;
    setStartDate(newStart);
    let effectiveEnd = endDate;
    if (endDate && newStart > endDate) {
      setEndDate(newStart);
      effectiveEnd = newStart;
    }
    if (activeCut && !isLocked) {
      pendingDateSyncRef.current = { start: newStart, end: effectiveEnd };
    }
  };

  const handleEndDateChange = (newEnd) => {
    if (activeCut && isLocked) return;
    if (!activeCut) userModifiedLiveDatesRef.current = true;
    setEndDate(newEnd);
    let effectiveStart = startDate;
    if (startDate && newEnd < startDate) {
      setStartDate(newEnd);
      effectiveStart = newEnd;
    }
    if (activeCut && !isLocked) {
      pendingDateSyncRef.current = { start: effectiveStart, end: newEnd };
    }
  };

  const handlePresetSelect = (start, end) => {
    if (activeCut && isLocked) return;
    if (!activeCut) userModifiedLiveDatesRef.current = true;
    setStartDate(start);
    setEndDate(end);
    if (activeCut && !isLocked) {
      pendingDateSyncRef.current = { start, end };
    }
  };

  // Cantidad de días en el rango (usando mediodía local para inmunidad ante DST y UTC)
  const daysCount = useMemo(() => {
    if (!startDate || !endDate) return 0;
    const start = new Date(startDate + 'T12:00:00');
    const end = new Date(endDate + 'T12:00:00');
    const diffTime = end.getTime() - start.getTime();
    const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24)) + 1;
    return diffDays > 0 ? diffDays : 0;
  }, [startDate, endDate]);

  // Lista de fechas ordenadas en el período sin desfases por toISOString() UTC
  const dateList = useMemo(() => {
    return buildInclusiveDateRange(startDate, endDate);
  }, [startDate, endDate]);

  // Helper para calcular inventario diario para un grupo de productos y tipo de unidad con cuadre continuo
  const calculateDailySeries = useCallback((targetProducts, unitField, stockField, rate, unitLabel, descText) => {
    if (targetProducts.length === 0 || dateList.length === 0) return [];

    const d0 = dateList[0];
    const dEnd = dateList[dateList.length - 1];
    const unitTypeKey = unitField === 'qtyPounds' ? 'congeladosData' : 'preparadosData';

    // Buscar cortes congelados estrictamente anteriores (cutEnd < d0) para usar su stockFinal como saldo inicial
    const allCuts = (dailyCuts && dailyCuts.length > 0) ? dailyCuts : cutsList;
    const priorCuts = allCuts
      .map(c => {
        const resolved = resolveCutPeriod(c);
        return { ...c, _resolvedEnd: resolved.endDate };
      })
      .filter(c => {
        if (activeCut && String(c.id) === String(activeCut.id)) return false;
        const cutEnd = c._resolvedEnd;
        const rows = c[unitTypeKey];
        const hasRows = Array.isArray(rows) && rows.length > 0;
        const hasClosingStock = c.closingStock && c.closingStock[unitTypeKey] !== null && c.closingStock[unitTypeKey] !== undefined;
        return Boolean(cutEnd && cutEnd < d0 && (hasRows || hasClosingStock));
      })
      .sort((a, b) => b._resolvedEnd.localeCompare(a._resolvedEnd));

    let baselineDate = null;
    let baselineFinalStock = null;

    if (priorCuts.length > 0) {
      const lastCut = priorCuts[0];
      const cutRows = Array.isArray(lastCut[unitTypeKey]) ? lastCut[unitTypeKey] : [];
      const cutEnd = lastCut._resolvedEnd;

      if (cutRows.length > 0) {
        const rowOnEnd = cutRows.find(r => normalizeDateOnly(r.fecha) === cutEnd) || cutRows[cutRows.length - 1];
        if (rowOnEnd && rowOnEnd.stockFinal !== undefined && rowOnEnd.stockFinal !== null) {
          baselineDate = cutEnd;
          baselineFinalStock = Number(rowOnEnd.stockFinal || 0);
        } else if (lastCut.closingStock && lastCut.closingStock[unitTypeKey] !== null && lastCut.closingStock[unitTypeKey] !== undefined) {
          baselineDate = cutEnd;
          baselineFinalStock = Number(lastCut.closingStock[unitTypeKey] || 0);
        }
      } else if (lastCut.closingStock && lastCut.closingStock[unitTypeKey] !== null && lastCut.closingStock[unitTypeKey] !== undefined) {
        baselineDate = cutEnd;
        baselineFinalStock = Number(lastCut.closingStock[unitTypeKey] || 0);
      }
    }

    // Pre-indexar movimientos en una sola pasada O(M) usando un Set de IDs de productos objetivo
    const targetIds = new Set(targetProducts.map(p => String(p.id)));
    const byDate = new Map();
    let betweenBaselineNet = 0;
    let afterD0In = 0;
    let afterD0Out = 0;
    let onD0In = 0;
    let onD0Out = 0;

    for (let i = 0; i < movements.length; i++) {
      const m = movements[i];
      if (!m || !Array.isArray(m.items) || m.items.length === 0) continue;
      if (m.type !== 'in' && m.type !== 'out') continue;

      let movQty = 0;
      for (let j = 0; j < m.items.length; j++) {
        const item = m.items[j];
        if (item && item.productId !== undefined && item.productId !== null && targetIds.has(String(item.productId))) {
          movQty += Number(item[unitField] || 0);
        }
      }
      if (movQty === 0) continue;

      const mDate = String(m.date || '').split('T')[0];
      const isIn = m.type === 'in';

      if (mDate >= d0 && mDate <= dEnd) {
        let bucket = byDate.get(mDate);
        if (!bucket) {
          bucket = { inQty: 0, outQty: 0 };
          byDate.set(mDate, bucket);
        }
        if (isIn) bucket.inQty += movQty;
        else bucket.outQty += movQty;
      }

      if (baselineDate !== null && baselineFinalStock !== null) {
        if (mDate > baselineDate && mDate < d0) {
          betweenBaselineNet += isIn ? movQty : -movQty;
        }
      } else {
        if (mDate > d0) {
          if (isIn) afterD0In += movQty;
          else afterD0Out += movQty;
        } else if (mDate === d0) {
          if (isIn) onD0In += movQty;
          else onD0Out += movQty;
        }
      }
    }

    let startingStockForD0 = 0;

    if (baselineDate !== null && baselineFinalStock !== null) {
      startingStockForD0 = baselineFinalStock + (baselineDate < d0 ? betweenBaselineNet : 0);
    } else {
      // Cálculo hacia atrás desde stock actual de productos
      let currentStockSum = 0;
      for (let i = 0; i < targetProducts.length; i++) {
        currentStockSum += Number(targetProducts[i][stockField] || 0);
      }
      const stockAtD0End = currentStockSum - afterD0In + afterD0Out;
      startingStockForD0 = stockAtD0End - onD0In + onD0Out;
    }

    // Encadenamiento hacia adelante día a día garantizando continuidad
    let runningInitial = startingStockForD0;
    const resultRows = [];

    dateList.forEach(dateStr => {
      const dayBucket = byDate.get(dateStr);
      const dayIn = dayBucket ? dayBucket.inQty : 0;
      const dayOut = dayBucket ? dayBucket.outQty : 0;

      const dayFinal = runningInitial + dayIn - dayOut;
      const dayTotalCost = dayFinal * rate;

      resultRows.push({
        fecha: dateStr,
        descripcion: descText,
        unitLabel,
        unitType: unitField === 'qtyPounds' ? 'pounds' : 'baskets',
        stockInicial: runningInitial,
        entradas: dayIn,
        salidas: dayOut,
        stockFinal: dayFinal,
        precio: rate,
        totalMonto: dayTotalCost
      });

      runningInitial = dayFinal;
    });

    return resultRows;
  }, [dateList, dailyCuts, cutsList, movements, activeCut]);

  // Clasificación mutuamente excluyente: prioriza categoryUnits configurado y hace fallback por nombre
  const classifyStorageBucket = useCallback((product) => {
    if (!product) return null;
    const configuredUnit = categoryUnits?.[product.category];
    if (configuredUnit === 'pounds') return 'congelados';
    if (configuredUnit === 'baskets') return 'preparados';
    const normalizedCat = String(product.category || '').trim().toLowerCase();
    if (normalizedCat === 'congelados') return 'congelados';
    if (normalizedCat === 'preparados') return 'preparados';
    return null;
  }, [categoryUnits]);

  // Cálculo en vivo: 1. PRODUCTOS CONGELADOS
  const liveCongeladosRows = useMemo(() => {
    if (products.length === 0 || dateList.length === 0) return [];
    const congProducts = products.filter(p => classifyStorageBucket(p) === 'congelados');
    return calculateDailySeries(
      congProducts,
      'qtyPounds',
      'stockPounds',
      ratePounds,
      'Lbs',
      'Mantenimiento congelado (-18°)'
    );
  }, [products, dateList, ratePounds, classifyStorageBucket, calculateDailySeries]);

  // Cálculo en vivo: 2. PRODUCTOS PREPARADOS
  const livePreparadosRows = useMemo(() => {
    if (products.length === 0 || dateList.length === 0) return [];
    const prepProducts = products.filter(p => classifyStorageBucket(p) === 'preparados');
    return calculateDailySeries(
      prepProducts,
      'qtyBaskets',
      'stockBaskets',
      rateBaskets,
      'Cst',
      'Mantenimiento congelado (Preparados)'
    );
  }, [products, dateList, rateBaskets, classifyStorageBucket, calculateDailySeries]);


  // Cálculo en vivo: 3. SERVICIOS EXTRAORDINARIOS (Resueltos con libras y tarifas reales)
  const liveServicesData = useMemo(() => {
    if (!startDate || !endDate) return [];
    const services = [];
    movements.forEach(m => {
      const mDateStr = String(m.date || '').split('T')[0];
      if (mDateStr >= startDate && mDateStr <= endDate && m.services && m.services.length > 0) {
        m.services.forEach((s, sIdx) => {
          const res = resolveServiceDetails(s);
          services.push({
            _uid: s.id ? `live-${s.id}` : `live-${m.id || mDateStr}-${sIdx}`,
            date: mDateStr,
            description: res.description,
            quantity: res.quantity,
            unitPrice: res.unitPrice,
            value: round2(res.value),
            ref: m.refNumber ? `${m.refType || 'Doc'} #${m.refNumber}` : ''
          });
        });
      }
    });
    return services;
  }, [movements, startDate, endDate]);

  // Filas activas en pantalla (utiliza datos del corte congelado o cálculo dinámico en vivo)
  const congeladosRows = useMemo(() => (
    customCongelados !== null 
      ? customCongelados 
      : (activeCut ? (activeCut.congeladosData || []) : liveCongeladosRows)
  ), [customCongelados, activeCut, liveCongeladosRows]);

  const preparadosRows = useMemo(() => (
    customPreparados !== null 
      ? customPreparados 
      : (activeCut ? (activeCut.preparadosData || []) : livePreparadosRows)
  ), [customPreparados, activeCut, livePreparadosRows]);

  const rawServicesData = useMemo(() => (
    customServices !== null 
      ? customServices 
      : (activeCut ? (activeCut.servicesData || []) : liveServicesData)
  ), [customServices, activeCut, liveServicesData]);

  const servicesData = useMemo(() => {
    return (rawServicesData || []).map(resolveServiceDetails);
  }, [rawServicesData]);

  // Totales Congelados (Libras)
  const congTotals = useMemo(
    () => calculateStorageTotals(congeladosRows),
    [congeladosRows]
  );

  // Totales Preparados (Cestas)
  const prepTotals = useMemo(
    () => calculateStorageTotals(preparadosRows),
    [preparadosRows]
  );

  // Totales Servicios Extraordinarios (redondeo canónico round2)
  const totalServicios = useMemo(() => {
    return round2(servicesData.reduce((acc, s) => acc + round2(s.value), 0));
  }, [servicesData]);

  const totalServiciosQty = useMemo(() => {
    return servicesData.reduce((acc, s) => {
      const q = s.quantity !== undefined && s.quantity !== null && s.quantity !== '' ? Number(s.quantity) : 1;
      return acc + (Number.isFinite(q) ? q : 0);
    }, 0);
  }, [servicesData]);

  const showCongelados = selectedCategory === 'all' || selectedCategory === 'Congelados';
  const showPreparados = selectedCategory === 'all' || selectedCategory === 'Preparados';

  // Totales visibles (respetan filtro de categoría para pantalla/exportación filtrada)
  const reportTotalAlmacenaje = round2((showCongelados ? congTotals.totalMonto : 0) + (showPreparados ? prepTotals.totalMonto : 0));
  const reportSubtotal = round2(reportTotalAlmacenaje + totalServicios);
  const reportIva = round2(reportSubtotal * ivaRate);
  const reportGrandTotal = round2(reportSubtotal + reportIva);

  // Totales completos del corte (siempre sin filtro para congelar, persistir y facturar en SIPE)
  const fullTotalAlmacenaje = round2(congTotals.totalMonto + prepTotals.totalMonto);
  const fullSubtotal = round2(fullTotalAlmacenaje + totalServicios);
  const fullIva = round2(fullSubtotal * ivaRate);
  const fullGrandTotal = round2(fullSubtotal + fullIva);

  const billingCutData = useMemo(() => {
    if (!activeCut) return null;
    const totalsObj = {
      ...(activeCut.totalsData || activeCut.totals || {}),
      congeladosMonto: congTotals.totalMonto,
      preparadosMonto: prepTotals.totalMonto,
      serviciosMonto: totalServicios,
      totalAlmacenaje: fullTotalAlmacenaje,
      subtotal: fullSubtotal,
      iva: fullIva,
      totalGeneral: fullGrandTotal
    };
    return {
      ...activeCut,
      startDate,
      endDate,
      clientName,
      congeladosData: customCongelados || activeCut.congeladosData,
      preparadosData: customPreparados || activeCut.preparadosData,
      servicesData: customServices || activeCut.servicesData,
      totals: totalsObj,
      totalsData: totalsObj
    };
  }, [
    activeCut,
    startDate,
    endDate,
    clientName,
    customCongelados,
    customPreparados,
    customServices,
    congTotals.totalMonto,
    prepTotals.totalMonto,
    totalServicios,
    fullTotalAlmacenaje,
    fullSubtotal,
    fullIva,
    fullGrandTotal
  ]);

  // Mantener snapshot actualizado de lecturas y fechas para evitar cierres obsoletos (stale closures) en autoguardado
  useEffect(() => {
    latestStateRef.current = {
      activeCut,
      congeladosRows,
      preparadosRows,
      servicesData,
      startDate,
      endDate,
      clientName
    };
  }, [activeCut, congeladosRows, preparadosRows, servicesData, startDate, endDate, clientName]);

  // =========================================================================
  // GESTIÓN DE CORTES CONGELADOS, DESBLOQUEO, EDICIÓN Y AUTO-GUARDADO
  // =========================================================================

  // Disparador de autoguardado con debounce cuando se edita un corte activo
  const triggerAutoSave = useCallback((updatedCong, updatedPrep, updatedServ, customStart, customEnd) => {
    if (isLocked || isLockedRef.current) return;
    const currentCutImmediate = activeCutRef.current || latestStateRef.current.activeCut;
    if (!currentCutImmediate) return;

    if (updatedCong !== null && updatedCong !== undefined) {
      latestStateRef.current.congeladosRows = updatedCong;
    }
    if (updatedPrep !== null && updatedPrep !== undefined) {
      latestStateRef.current.preparadosRows = updatedPrep;
    }
    if (updatedServ !== null && updatedServ !== undefined) {
      latestStateRef.current.servicesData = updatedServ;
    }
    if (customStart) {
      latestStateRef.current.startDate = customStart;
    }
    if (customEnd) {
      latestStateRef.current.endDate = customEnd;
    }

    setSaveStatus('saving');
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
    }

    autoSaveTimerRef.current = setTimeout(async () => {
      autoSaveTimerRef.current = null;
      if (isLockedRef.current) {
        setSaveStatus(null);
        return;
      }
      const snap = latestStateRef.current;
      const targetCut = activeCutRef.current || snap.activeCut;
      if (!targetCut) return;

      const cong = snap.congeladosRows || [];
      const prep = snap.preparadosRows || [];
      const serv = (snap.servicesData || []).map(s => {
        const resolved = resolveServiceDetails(s);
        return {
          ...resolved,
          quantity: Number(resolved.quantity) || 0,
          unitPrice: Number(resolved.unitPrice) || 0,
          value: Number(resolved.value) || 0
        };
      });
      const currentStart = snap.startDate;
      const currentEnd = snap.endDate;
      const currentClient = snap.clientName;

      const periodInfo = resolveCutPeriod({
        startDate: currentStart || targetCut.startDate,
        endDate: currentEnd || targetCut.endDate,
        title: targetCut.title,
        congeladosData: cong,
        preparadosData: prep
      });
      const effectiveStart = currentStart || periodInfo.startDate || normalizeDateOnly(targetCut.startDate);
      const effectiveEnd = currentEnd || periodInfo.endDate || normalizeDateOnly(targetCut.endDate);

      const calcCongTotal = round2(cong.reduce((acc, r) => acc + (Number(r.totalMonto) || 0), 0));
      const calcPrepTotal = round2(prep.reduce((acc, r) => acc + (Number(r.totalMonto) || 0), 0));
      const calcServTotal = round2(serv.reduce((acc, s) => acc + round2(s.value), 0));
      const calcTotalAlmacenaje = round2(calcCongTotal + calcPrepTotal);
      const calcSub = round2(calcTotalAlmacenaje + calcServTotal);
      const calcIva = round2(calcSub * ivaRate);
      const calcGrand = round2(calcSub + calcIva);

      const totalsPayload = {
        totalAlmacenaje: calcTotalAlmacenaje,
        subtotal: calcSub,
        iva: calcIva,
        totalGeneral: calcGrand,
        congeladosMonto: calcCongTotal,
        preparadosMonto: calcPrepTotal,
        serviciosMonto: calcServTotal
      };

      const trimmedTitle = String(targetCut.title || '').trim();
      const newTitle = (!trimmedTitle || AUTO_DAILY_CUT_TITLE_RE.test(trimmedTitle))
        ? `Corte ${formatDate(effectiveStart)} al ${formatDate(effectiveEnd)}`
        : trimmedTitle;

      const res = await updateDailyCut(targetCut.id, {
        title: newTitle,
        startDate: effectiveStart,
        endDate: effectiveEnd,
        congeladosData: cong,
        preparadosData: prep,
        servicesData: serv,
        totalsData: totalsPayload,
        clientName: currentClient
      });

      if (res.success) {
        setSaveStatus('saved');
        setActiveCut(prev => (prev && String(prev.id) === String(targetCut.id)) ? ({
          ...prev,
          title: newTitle,
          startDate: effectiveStart,
          endDate: effectiveEnd,
          congeladosData: cong,
          preparadosData: prep,
          servicesData: serv,
          totalsData: totalsPayload,
          clientName: currentClient
        }) : prev);
        // Sincronizar lista de cortes en memoria
        fetchDailyCuts().then(cuts => setCutsList(Array.isArray(cuts) ? cuts : []));
        if (saveStatusTimerRef.current) clearTimeout(saveStatusTimerRef.current);
        saveStatusTimerRef.current = setTimeout(() => {
          saveStatusTimerRef.current = null;
          setSaveStatus(null);
        }, 3000);
      } else {
        setSaveStatus(null);
        toast.error('Error al autoguardar cambios en el corte');
      }
    }, 600);
  }, [isLocked, ivaRate, updateDailyCut, fetchDailyCuts]);

  // Edición en línea de celdas (INV-INICIAL, ENTRADA, SALIDA, TOTAL) con encadenamiento automático
  const handleCellEdit = (tableType, index, field, rawValue) => {
    if (isLocked && activeCut) {
      toast('Desbloquea el corte para poder editar las lecturas.', { icon: '🔒' });
      return;
    }

    const numVal = rawValue === '' ? 0 : Number(rawValue);
    const isManualStockFinal = field === 'stockFinal';
    const cascadeOptions = isManualStockFinal ? { preserveStockFinalAtIndex: true } : {};

    if (tableType === 'congelados') {
      const updated = congeladosRows.map(r => ({ ...r }));
      updated[index][field] = numVal;
      if (isManualStockFinal) {
        updated[index]._manualStockFinal = true;
      } else {
        delete updated[index]._manualStockFinal;
      }
      const newRows = ensureCascadingIntegrity(updated, ratePounds, index, cascadeOptions);
      setCustomCongelados(newRows);
      triggerAutoSave(newRows, null, null);
    } else if (tableType === 'preparados') {
      const updated = preparadosRows.map(r => ({ ...r }));
      updated[index][field] = numVal;
      if (isManualStockFinal) {
        updated[index]._manualStockFinal = true;
      } else {
        delete updated[index]._manualStockFinal;
      }
      const newRows = ensureCascadingIntegrity(updated, rateBaskets, index, cascadeOptions);
      setCustomPreparados(newRows);
      triggerAutoSave(null, newRows, null);
    }
  };

  // Edición en línea para Servicios Extraordinarios (CANTIDAD y PRECIO calculan automáticamente el VALOR total)
  const handleServiceCellEdit = (index, field, rawValue) => {
    if (isLocked && activeCut) {
      toast('Desbloquea el corte para poder editar los servicios.', { icon: '🔒' });
      return;
    }

    const newServices = attachServiceUids(servicesData.map(s => ({ ...s })));
    const item = { ...newServices[index], _manualEdit: true };

    if (field === 'date') {
      item.date = rawValue;
    } else if (field === 'description') {
      item.description = rawValue;
    } else {
      const numVal = rawValue === '' ? '' : Number(rawValue);
      item[field] = numVal;

      const q = Number(field === 'quantity' ? numVal : item.quantity) || 0;
      const p = Number(field === 'unitPrice' ? numVal : item.unitPrice) || 0;
      item.value = round2(q * p);
    }

    newServices[index] = item;
    setCustomServices(newServices);
    triggerAutoSave(null, null, newServices);
  };

  // Agregar nuevo servicio extraordinario en corte desbloqueado
  const handleAddExtraService = (preset = null) => {
    if (isLocked && activeCut) {
      toast('Desbloquea el corte para poder agregar servicios extraordinarios.', { icon: '🔒' });
      return;
    }

    const lastDate = servicesData.length > 0 && servicesData[servicesData.length - 1]?.date
      ? String(servicesData[servicesData.length - 1].date).split('T')[0]
      : (endDate || startDate || getLocalDateStr(new Date()));

    const uid = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? `srv-${crypto.randomUUID()}`
      : `srv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const newItem = preset
      ? {
          _uid: uid,
          date: lastDate,
          description: preset.description,
          quantity: preset.quantity ?? 1,
          unitPrice: preset.unitPrice ?? 0,
          value: round2((preset.quantity ?? 1) * (preset.unitPrice ?? 0)),
          _manualEdit: true
        }
      : {
          _uid: uid,
          date: lastDate,
          description: '',
          quantity: 1,
          unitPrice: 0,
          value: 0,
          _manualEdit: true
        };

    const newServices = [...attachServiceUids(servicesData.map(s => ({ ...s }))), newItem];
    setCustomServices(newServices);
    triggerAutoSave(null, null, newServices);
    toast.success(
      preset
        ? `Servicio "${preset.description}" agregado al corte.`
        : 'Nuevo servicio extraordinario agregado. Completa la descripción y tarifa.'
    );
  };

  // Eliminar servicio extraordinario en corte desbloqueado
  const handleRemoveExtraService = (index) => {
    if (isLocked && activeCut) {
      toast('Desbloquea el corte para poder eliminar servicios extraordinarios.', { icon: '🔒' });
      return;
    }

    const newServices = attachServiceUids(servicesData.filter((_, idx) => idx !== index).map(s => ({ ...s })));
    setCustomServices(newServices);
    triggerAutoSave(null, null, newServices);
    toast.success('Servicio extraordinario eliminado del corte.');
  };

  // Abrir desglose detallado de movimientos vinculados a una sumatoria de Entrada o Salida
  const handleOpenMovementDetails = (dateStr, type, category, expectedTotal) => {
    if (!dateStr) return;
    setMovementSearch('');
    setMovementModalParams({
      dateStr,
      type, // 'in' | 'out'
      category, // 'congelados' | 'preparados'
      expectedTotal: Number(expectedTotal || 0)
    });
  };

  // Desglose reactivo de movimientos vinculados (se recalcula automáticamente si se edita un movimiento)
  const movementModalData = useMemo(() => {
    if (!movementModalParams) return null;
    const { dateStr, type, category, expectedTotal } = movementModalParams;

    const relevantMovements = [];
    const itemRows = [];

    const isAll = dateStr === 'ALL';
    const isCong = category === 'congelados';

    movements.forEach(m => {
      const mDateStr = String(m.date || '').split('T')[0];
      if (!isAll && mDateStr !== dateStr) return;
      if (isAll && (mDateStr < startDate || mDateStr > endDate)) return;
      if (m.type !== type) return;

      if (m.items && Array.isArray(m.items)) {
        m.items.forEach(it => {
          // Búsqueda exhaustiva del producto por ID o SKU
          const prod = products.find(p => 
            (it.productId && (String(p.id) === String(it.productId) || String(p.sku) === String(it.productId))) ||
            (it.sku && (String(p.sku) === String(it.sku) || String(p.id) === String(it.sku)))
          );

          const configuredUnit = prod ? categoryUnits?.[prod.category] : null;
          const bucket = classifyStorageBucket(prod);
          let belongs = false;

          if (bucket) {
            belongs = isCong ? bucket === 'congelados' : bucket === 'preparados';
          } else if (configuredUnit === 'units' || prod) {
            // Productos de categoría 'units' u otras categorías catalogadas fuera de Congelados/Preparados no se mezclan
            belongs = false;
          } else if (isCong) {
            belongs = Number(it.qtyPounds) > 0 && !Number(it.qtyBaskets);
          } else {
            belongs = Number(it.qtyBaskets) > 0 && !Number(it.qtyPounds);
          }

          if (belongs) {
            relevantMovements.push(m);
            const resolvedSku = it.sku || prod?.sku || (it.productId && !String(it.productId).includes('-') ? it.productId : '-');
            const resolvedName = (it.productName && it.productName !== 'Producto sin nombre')
              ? it.productName
              : (prod?.description || prod?.name || (resolvedSku !== '-' ? `SKU: ${resolvedSku}` : 'Producto sin nombre'));

            itemRows.push({
              movementId: m.id,
              ref: m.refNumber ? `${m.refType || 'Doc'} #${m.refNumber}` : `#${m.id}`,
              date: mDateStr,
              time: m.time || m.timeStart || (m.date?.includes('T') ? m.date.split('T')[1]?.slice(0, 5) : ''),
              type: m.type,
              productId: it.productId,
              productName: resolvedName,
              sku: resolvedSku,
              category: prod?.category || (isCong ? 'Congelados' : 'Preparados'),
              quantity: Number(it.qtyUnits ?? it.quantity ?? 0),
              qtyPounds: Number(it.qtyPounds || 0),
              qtyBaskets: Number(it.qtyBaskets || 0),
              batch: it.batch || it.lote || m.batch || '-',
              client: m.clientName || m.client || m.supplier || m.carrier || m.entityName || '-',
              reason: m.reason || m.comments || m.notes || '-',
              user: m.auditUser || m.userName || m.user || m.author || m.createdBy || 'Sistema'
            });
          }
        });
      }
    });

    return {
      dateTitle: isAll ? `Período Completo (${formatDate(startDate)} al ${formatDate(endDate)})` : formatDate(dateStr),
      rawDate: dateStr,
      type, // 'in' | 'out'
      category, // 'congelados' | 'preparados'
      expectedTotal,
      items: itemRows,
      movementCount: new Set(relevantMovements.map(m => m.id)).size
    };
  }, [movementModalParams, movements, products, categoryUnits, classifyStorageBucket, startDate, endDate]);

  // Abrir edición del movimiento vinculado desde el visor
  const handleEditMovementById = (movementId) => {
    if (!movementId) {
      toast.error('Identificador de movimiento no válido.');
      return;
    }
    const mov = movements.find(m => String(m.id) === String(movementId));
    if (!mov) {
      toast.error('No se encontró el movimiento original en los registros activos.');
      return;
    }
    setEditingMovement(mov);
  };

  // Filtrado reactivo de ítems dentro del modal de movimientos
  const filteredMovementItems = useMemo(() => {
    if (!movementModalData) return [];
    const term = movementSearch.toLowerCase().trim();
    if (!term) return movementModalData.items;

    return movementModalData.items.filter(it => 
      it.productName.toLowerCase().includes(term) ||
      it.sku.toLowerCase().includes(term) ||
      it.ref.toLowerCase().includes(term) ||
      it.client.toLowerCase().includes(term) ||
      it.reason.toLowerCase().includes(term) ||
      it.user.toLowerCase().includes(term) ||
      it.date.toLowerCase().includes(term)
    );
  }, [movementModalData, movementSearch]);

  // Abrir modal para congelar corte actual
  const handleOpenFreezeModal = () => {
    if (!allowCreateCut) {
      toast.error('No tienes permiso para congelar cortes.');
      return;
    }
    setFreezeTitle(`Corte ${formatDate(startDate)} al ${formatDate(endDate)}`);
    setFreezeModalOpen(true);
  };

  // Confirmar y congelar el período actual (siempre con totales completos sin filtro de categoría)
  const handleConfirmFreeze = async (e) => {
    e.preventDefault();
    if (!allowCreateCut) {
      toast.error('No tienes permiso para congelar cortes.');
      return;
    }
    if (!freezeTitle.trim()) {
      toast.error('Ingresa un título o identificador para el corte.');
      return;
    }

    setIsSavingCut(true);
    isFreezingCutRef.current = true;
    try {
      const totalsPayload = {
        totalAlmacenaje: fullTotalAlmacenaje,
        subtotal: fullSubtotal,
        iva: fullIva,
        totalGeneral: fullGrandTotal,
        congeladosMonto: congTotals.totalMonto,
        preparadosMonto: prepTotals.totalMonto,
        serviciosMonto: totalServicios
      };

      const resolvedServs = servicesData.map(resolveServiceDetails);

      const res = await createDailyCut({
        title: freezeTitle.trim(),
        clientName,
        startDate,
        endDate,
        isLocked: 1,
        congeladosData: congeladosRows,
        preparadosData: preparadosRows,
        servicesData: resolvedServs,
        totalsData: totalsPayload
      });

      if (res.success) {
        toast.success('¡Corte diario congelado y guardado con éxito!');
        setFreezeModalOpen(false);
        // Actualizar lista en historial
        const cuts = await fetchDailyCuts();
        if (Array.isArray(cuts)) setCutsList(cuts);

        // Cargar el corte recién creado como corte activo conservando sus fechas exactas
        const fullCut = await fetchDailyCutById(res.id);
        if (fullCut) {
          const resolved = resolveCutPeriod(fullCut);
          const normalizedCut = {
            ...fullCut,
            title: resolved.title || fullCut.title,
            startDate: resolved.startDate || normalizeDateOnly(fullCut.startDate),
            endDate: resolved.endDate || normalizeDateOnly(fullCut.endDate)
          };
          activeCutRef.current = normalizedCut;
          setStartDate(normalizedCut.startDate);
          setEndDate(normalizedCut.endDate);
          setActiveCut(normalizedCut);
          // Corte recién creado y bloqueado: preservar saldos congelados verbatim sin re-cascadear
          setCustomCongelados(Array.isArray(normalizedCut.congeladosData) ? normalizedCut.congeladosData : []);
          setCustomPreparados(Array.isArray(normalizedCut.preparadosData) ? normalizedCut.preparadosData : []);
          setCustomServices(attachServiceUids(normalizedCut.servicesData));
          setIsLocked(true);
        }
      } else {
        toast.error(res.message || 'No se pudo guardar el corte.');
      }
    } catch (err) {
      console.error(err);
      toast.error('Error al congelar el período: ' + err.message);
    } finally {
      isFreezingCutRef.current = false;
      setIsSavingCut(false);
    }
  };

  // Alternar Bloqueo / Desbloqueo del corte activo mediante /lock-status (exige conexión online + auditoría)
  const handleToggleLock = async () => {
    if (!activeCut) return;
    if (!allowEditCut) {
      toast.error('No tienes permiso para bloquear o desbloquear cortes.');
      return;
    }

    // Cancelar cualquier autoguardado pendiente para evitar condición de carrera
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    setSaveStatus(null);

    const prevLockState = isLocked;
    const nextLocked = !prevLockState;

    try {
      // Al DESBLOQUEAR: llamar directamente a setDailyCutLockStatus(activeCut.id, false)
      if (!nextLocked) {
        const unlockRes = await setDailyCutLockStatus(activeCut.id, false);
        if (unlockRes.success) {
          setIsLocked(false);
          setActiveCut(prev => prev ? ({ ...prev, isLocked: false }) : prev);
          fetchDailyCuts().then(cuts => {
            if (Array.isArray(cuts)) setCutsList(cuts);
          });
          toast('Corte desbloqueado. Ahora puedes editar fechas y lecturas.', { icon: '🔓' });
        } else {
          toast.error(unlockRes.message || 'No se pudo desbloquear el corte.');
        }
        return;
      }

      // Al BLOQUEAR: primero persistir los cambios pendientes y solo si tiene éxito bloquear en servidor
      const snap = latestStateRef.current;
      const cong = snap.congeladosRows?.length ? snap.congeladosRows : congeladosRows;
      const prep = snap.preparadosRows?.length ? snap.preparadosRows : preparadosRows;
      const rawServ = snap.servicesData ?? servicesData;
      const serv = (rawServ || []).map(resolveServiceDetails);
      const currentStart = snap.startDate || startDate;
      const currentEnd = snap.endDate || endDate;
      const currentClient = snap.clientName || clientName;

      const calcCongTotal = round2(cong.reduce((acc, r) => acc + (Number(r.totalMonto) || 0), 0));
      const calcPrepTotal = round2(prep.reduce((acc, r) => acc + (Number(r.totalMonto) || 0), 0));
      const calcServTotal = round2(serv.reduce((acc, s) => acc + round2(s.value), 0));
      const calcTotalAlmacenaje = round2(calcCongTotal + calcPrepTotal);
      const calcSub = round2(calcTotalAlmacenaje + calcServTotal);
      const calcIva = round2(calcSub * ivaRate);
      const calcGrand = round2(calcSub + calcIva);

      const totalsPayload = {
        totalAlmacenaje: calcTotalAlmacenaje,
        subtotal: calcSub,
        iva: calcIva,
        totalGeneral: calcGrand,
        congeladosMonto: calcCongTotal,
        preparadosMonto: calcPrepTotal,
        serviciosMonto: calcServTotal
      };

      const periodInfo = resolveCutPeriod({
        startDate: currentStart || activeCut.startDate,
        endDate: currentEnd || activeCut.endDate,
        title: activeCut.title,
        congeladosData: cong,
        preparadosData: prep
      });
      const effectiveStart = currentStart || periodInfo.startDate || normalizeDateOnly(activeCut.startDate);
      const effectiveEnd = currentEnd || periodInfo.endDate || normalizeDateOnly(activeCut.endDate);

      const trimmedTitle = String(activeCut.title || '').trim();
      const newTitle = (!trimmedTitle || AUTO_DAILY_CUT_TITLE_RE.test(trimmedTitle))
        ? `Corte ${formatDate(effectiveStart)} al ${formatDate(effectiveEnd)}`
        : trimmedTitle;

      const saveRes = await updateDailyCut(activeCut.id, {
        title: newTitle,
        startDate: effectiveStart,
        endDate: effectiveEnd,
        clientName: currentClient,
        congeladosData: cong,
        preparadosData: prep,
        servicesData: serv,
        totalsData: totalsPayload
      });

      if (!saveRes.success) {
        toast.error(saveRes.message || 'No se pudieron guardar los cambios antes de bloquear el corte.');
        return;
      }

      if (saveRes.offlineQueued) {
        toast.error('Los cambios se guardaron offline, pero bloquear un corte requiere conexión activa con el servidor.');
        return;
      }

      const lockRes = await setDailyCutLockStatus(activeCut.id, true);
      if (lockRes.success) {
        setIsLocked(true);
        setStartDate(effectiveStart);
        setEndDate(effectiveEnd);
        setActiveCut(prev => prev ? ({
          ...prev,
          isLocked: true,
          title: newTitle,
          startDate: effectiveStart,
          endDate: effectiveEnd,
          clientName: currentClient,
          congeladosData: cong,
          preparadosData: prep,
          servicesData: serv,
          totalsData: totalsPayload
        }) : prev);

        fetchDailyCuts().then(cuts => {
          if (Array.isArray(cuts)) setCutsList(cuts);
        });

        toast.success('Corte cerrado y bloqueado. Fechas y datos sincronizados con éxito.');
      } else {
        toast.error(lockRes.message || 'Cambios guardados, pero no se pudo bloquear el corte.');
      }
    } catch {
      setIsLocked(prevLockState);
      toast.error('Error al actualizar estado de bloqueo');
    }
  };

  // Volver al Modo en Vivo (tiempo real), restaurando como Fecha Inicio el día siguiente al último corte
  const handleBackToLive = useCallback((silent = false) => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    pendingDateSyncRef.current = false;
    activeCutRef.current = null;
    userModifiedLiveDatesRef.current = false;
    setActiveCut(null);
    setCustomCongelados(null);
    setCustomPreparados(null);
    setCustomServices(null);
    setIsLocked(false);
    setSaveStatus(null);

    const availableCuts = (Array.isArray(dailyCuts) && dailyCuts.length > 0) ? dailyCuts : cutsList;
    const nextRange = computeNextLiveCutRange(availableCuts);
    setStartDate(nextRange.startDate);
    setEndDate(nextRange.endDate);

    if (!silent) {
      toast.success('Has regresado al Modo en Tiempo Real.');
    }
  }, [dailyCuts, cutsList]);

  // Permitir regresar a Modo en Vivo al hacer clic en "Resumen Diario" desde la barra lateral
  useEffect(() => {
    const onReturnToLive = () => {
      if (activeCutRef.current) {
        handleBackToLive(false);
      }
    };
    window.addEventListener('summary2:return-to-live', onReturnToLive);
    return () => window.removeEventListener('summary2:return-to-live', onReturnToLive);
  }, [handleBackToLive]);

  // Sincronizar Servicios Extraordinarios del corte con los movimientos reales del período
  const handleSyncServicesFromLive = () => {
    if (!activeCut || isLocked) return;
    const syncedServices = liveServicesData.map(resolveServiceDetails);
    setCustomServices(syncedServices);
    triggerAutoSave(null, null, syncedServices);
    toast.success(`Servicios extraordinarios actualizados (${syncedServices.length} registros sincronizados).`);
  };

  // Sincronizar todo el corte (lecturas diarias + servicios extraordinarios) con los movimientos reales
  const handleSyncCutFromLive = () => {
    if (!activeCut || isLocked) return;
    const syncedCong = ensureCascadingIntegrity(liveCongeladosRows, ratePounds);
    const syncedPrep = ensureCascadingIntegrity(livePreparadosRows, rateBaskets);
    const syncedServ = liveServicesData.map(resolveServiceDetails);
    setCustomCongelados(syncedCong);
    setCustomPreparados(syncedPrep);
    setCustomServices(syncedServ);
    triggerAutoSave(syncedCong, syncedPrep, syncedServ);
    toast.success('Corte y servicios extraordinarios sincronizados al 100% con los movimientos del período.');
  };

  // Cuando el corte está desbloqueado y cambian las fechas, recalcular lecturas y servicios extraordinarios automáticamente
  useEffect(() => {
    if (activeCut && !isLocked && pendingDateSyncRef.current) {
      const { start, end } = pendingDateSyncRef.current;
      pendingDateSyncRef.current = false;
      const syncedCong = ensureCascadingIntegrity(liveCongeladosRows, ratePounds);
      const syncedPrep = ensureCascadingIntegrity(livePreparadosRows, rateBaskets);
      const syncedServ = liveServicesData.map(resolveServiceDetails);
      setCustomCongelados(syncedCong);
      setCustomPreparados(syncedPrep);
      setCustomServices(syncedServ);
      triggerAutoSave(syncedCong, syncedPrep, syncedServ, start, end);
    }
  }, [startDate, endDate, liveCongeladosRows, livePreparadosRows, liveServicesData, activeCut, isLocked, ratePounds, rateBaskets, triggerAutoSave]);

  useEffect(() => {
    if (selectedCutForSummary) {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      pendingDateSyncRef.current = false;
      const resolved = resolveCutPeriod(selectedCutForSummary);
      const normalizedCut = {
        ...selectedCutForSummary,
        title: resolved.title || selectedCutForSummary.title,
        startDate: resolved.startDate || normalizeDateOnly(selectedCutForSummary.startDate),
        endDate: resolved.endDate || normalizeDateOnly(selectedCutForSummary.endDate)
      };
      const cutIsLocked = Boolean(normalizedCut.isLocked);
      activeCutRef.current = normalizedCut;
      setStartDate(normalizedCut.startDate);
      setEndDate(normalizedCut.endDate);
      setClientName(normalizedCut.clientName || CONTRACT_INFO.clientName);
      setActiveCut(normalizedCut);
      // Nunca ejecutar ensureCascadingIntegrity en cortes bloqueados: preservar instantánea congelada verbatim
      setCustomCongelados(
        cutIsLocked
          ? (Array.isArray(normalizedCut.congeladosData) ? normalizedCut.congeladosData : [])
          : ensureCascadingIntegrity(normalizedCut.congeladosData, ratePounds)
      );
      setCustomPreparados(
        cutIsLocked
          ? (Array.isArray(normalizedCut.preparadosData) ? normalizedCut.preparadosData : [])
          : ensureCascadingIntegrity(normalizedCut.preparadosData, rateBaskets)
      );
      setCustomServices(attachServiceUids(normalizedCut.servicesData));
      setIsLocked(cutIsLocked);
      setSaveStatus(null);
      toast.success(`Corte '${normalizedCut.title}' cargado.`);
      setSelectedCutForSummary(null);
    }
  }, [selectedCutForSummary, setSelectedCutForSummary, ratePounds, rateBaskets]);

  useEffect(() => {
    if (openHistoryOnLoad) {
      openCutHistoryModal();
    }
  }, [openHistoryOnLoad, openCutHistoryModal]);

  // =========================================================================
  // EXPORTACIONES
  // =========================================================================

  // Exportar Excel XLSX
  const handleExportXLSX = async () => {
    try {
      const { exportCuadroClienteCuartoFrio } = await import('../../utils/exportManager');
      await exportCuadroClienteCuartoFrio({
        clientName,
        startDate,
        endDate,
        congeladosRows: showCongelados ? congeladosRows : [],
        preparadosRows: showPreparados ? preparadosRows : [],
        showCongelados,
        showPreparados,
        extraServices: servicesData,
        totals: {
          totalAlmacenaje: reportTotalAlmacenaje,
          subtotal: reportSubtotal,
          iva: reportIva,
          totalGeneral: reportGrandTotal
        },
        format: 'xlsx'
      });
      toast.success('Reporte Excel descargado exitosamente');
    } catch (err) {
      console.error(err);
      toast.error('Error al exportar Excel: ' + err.message);
    }
  };

  // Exportar CSV
  const handleExportCSV = async () => {
    try {
      const { exportCuadroClienteCuartoFrio } = await import('../../utils/exportManager');
      await exportCuadroClienteCuartoFrio({
        clientName,
        startDate,
        endDate,
        congeladosRows: showCongelados ? congeladosRows : [],
        preparadosRows: showPreparados ? preparadosRows : [],
        showCongelados,
        showPreparados,
        extraServices: servicesData,
        totals: {
          totalAlmacenaje: reportTotalAlmacenaje,
          subtotal: reportSubtotal,
          iva: reportIva,
          totalGeneral: reportGrandTotal
        },
        format: 'csv'
      });
      toast.success('Archivo CSV descargado exitosamente');
    } catch (err) {
      console.error(err);
      toast.error('Error al exportar CSV: ' + err.message);
    }
  };

  // Exportar PDF
  const handleExportPDF = async () => {
    try {
      await exportSummary2PDF({
        clientName,
        startDate,
        endDate,
        daysCount,
        activeCut,
        showCongelados,
        showPreparados,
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
      });
    } catch (err) {
      console.error('Error al exportar PDF:', err);
      toast.error('Error al exportar PDF: ' + err.message);
    }
  };

  const handleExportWord = () => {
    exportSummary2Word({
      clientName,
      startDate,
      endDate,
      daysCount,
      activeCut,
      showCongelados,
      showPreparados,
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
    });
  };

  const emailAttachmentOptions = useMemo(() => {
    const sharedSummaryParams = {
      clientName,
      startDate,
      endDate,
      daysCount,
      activeCut,
      showCongelados,
      showPreparados,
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
    const sharedExcelParams = {
      clientName,
      startDate,
      endDate,
      congeladosRows: showCongelados ? congeladosRows : [],
      preparadosRows: showPreparados ? preparadosRows : [],
      showCongelados,
      showPreparados,
      extraServices: servicesData,
      totals: {
        totalAlmacenaje: reportTotalAlmacenaje,
        subtotal: reportSubtotal,
        iva: reportIva,
        totalGeneral: reportGrandTotal
      }
    };
    return [
      {
        id: 'pdf',
        label: 'Reporte PDF (.pdf)',
        defaultChecked: true,
        generator: () => exportSummary2PDF({ ...sharedSummaryParams, returnFile: true })
      },
      {
        id: 'xlsx',
        label: 'Excel (.xlsx)',
        defaultChecked: true,
        generator: async () => {
          const { exportCuadroClienteCuartoFrio } = await import('../../utils/exportManager');
          return exportCuadroClienteCuartoFrio({ ...sharedExcelParams, format: 'xlsx', returnFile: true });
        }
      },
      {
        id: 'word',
        label: 'Word (.doc)',
        defaultChecked: false,
        generator: () => exportSummary2Word({ ...sharedSummaryParams, returnFile: true })
      },
      {
        id: 'csv',
        label: 'CSV (.csv)',
        defaultChecked: false,
        generator: async () => {
          const { exportCuadroClienteCuartoFrio } = await import('../../utils/exportManager');
          return exportCuadroClienteCuartoFrio({ ...sharedExcelParams, format: 'csv', returnFile: true });
        }
      }
    ];
  }, [
    clientName,
    startDate,
    endDate,
    daysCount,
    activeCut,
    showCongelados,
    showPreparados,
    congeladosRows,
    preparadosRows,
    congTotals,
    prepTotals,
    servicesData,
    totalServicios,
    totalServiciosQty,
    reportTotalAlmacenaje,
    reportSubtotal,
    reportIva,
    reportGrandTotal
  ]);

  const emailSubject = (startDate && endDate)
    ? `Corte del día ${formatDate(startDate)} al día ${formatDate(endDate)}`
    : (activeCut?.title || 'Corte de Almacenamiento');

  const emailTemplateVariables = useMemo(() => ({
    cliente: clientName,
    titulo: activeCut?.title || 'Cuadro Cliente Cuarto Frío',
    fecha_inicio: formatDate(startDate),
    fecha_fin: formatDate(endDate),
    dias: String(daysCount),
    almacenaje: `$${formatCurrency(reportTotalAlmacenaje)}`,
    servicios: `$${formatCurrency(totalServicios)}`,
    subtotal: `$${formatCurrency(reportSubtotal)}`,
    iva: `$${formatCurrency(reportIva)}`,
    total: `$${formatCurrency(reportGrandTotal)}`
  }), [clientName, activeCut, startDate, endDate, daysCount, reportTotalAlmacenaje, totalServicios, reportSubtotal, reportIva, reportGrandTotal]);

  const emailBody = `Estimados,\n\nSe adjunta el reporte de Cuadro Cliente Cuarto Frío (${clientName}) correspondiente al período del ${formatDate(startDate)} al ${formatDate(endDate)} (${daysCount} días).\n\nResumen financiero:\n- Almacenaje: $${formatCurrency(reportTotalAlmacenaje)}\n- Servicios extraordinarios: $${formatCurrency(totalServicios)}\n- Subtotal: $${formatCurrency(reportSubtotal)}\n- IVA (${ivaPercent}%): $${formatCurrency(reportIva)}\n- Total General: $${formatCurrency(reportGrandTotal)}\n\nSaludos cordiales.`;

  const emailDocumentTableHtml = useMemo(() => {
    const rows = [];
    if (showCongelados) {
      rows.push([
        'Almacenaje Congelados (Libras)',
        Number(congTotals?.stockFinal || 0).toLocaleString('en-US', { maximumFractionDigits: 2 }),
        `$${formatCurrency(congTotals?.totalMonto || 0)}`
      ]);
    }
    if (showPreparados) {
      rows.push([
        'Almacenaje Preparados (Cestas)',
        Number(prepTotals?.stockFinal || 0).toLocaleString('en-US', { maximumFractionDigits: 2 }),
        `$${formatCurrency(prepTotals?.totalMonto || 0)}`
      ]);
    }
    rows.push(['Total Almacenaje', '—', `$${formatCurrency(reportTotalAlmacenaje)}`]);
    rows.push(['Servicios Extraordinarios', `${servicesData.length} reg.`, `$${formatCurrency(totalServicios)}`]);
    rows.push(['Subtotal', '—', `$${formatCurrency(reportSubtotal)}`]);
    rows.push([`IVA (${ivaPercent}%)`, '—', `$${formatCurrency(reportIva)}`]);
    return buildSummaryTableHtml({
      title: activeCut?.title ? `Resumen Corte Diario: ${activeCut.title}` : 'Resumen Cuadro Cliente Cuarto Frío',
      subtitle: `${clientName} · Período: ${formatDate(startDate)} al ${formatDate(endDate)} (${daysCount} días)`,
      columns: [
        { label: 'Concepto', align: 'left' },
        { label: 'Saldo / Cant.', align: 'right' },
        { label: 'Monto (USD)', align: 'right' }
      ],
      rows,
      footerRows: [['TOTAL GENERAL', '', `$${formatCurrency(reportGrandTotal)}`]]
    });
  }, [
    showCongelados,
    showPreparados,
    congTotals,
    prepTotals,
    servicesData.length,
    reportTotalAlmacenaje,
    totalServicios,
    reportSubtotal,
    ivaPercent,
    reportIva,
    reportGrandTotal,
    activeCut,
    clientName,
    startDate,
    endDate,
    daysCount
  ]);

  return (
    <div>
      {/* Topbar Principal */}
      <div className="topbar">
        <div>
          <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <FileSpreadsheet size={24} style={{ color: 'var(--color-primary)' }} /> 
            Cuadro Cliente Cuarto Frío (Resumen Diario)
          </h1>
          <p style={{ color: 'var(--color-text-light)', fontSize: '0.875rem' }}>
            Liquidación diaria por almacenamiento congelado (-18°C) con tarifas oficiales: <strong>Preparados (${formatPrice(rateBaskets)} / cesta)</strong> y <strong>Congelados (${formatPrice(ratePounds)} / libra)</strong> más servicios extraordinarios.
          </p>
        </div>

        {/* Acciones de Cabecera: Congelar, Desbloquear, Facturar SIPE, Historial, Exportar */}
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
          {!activeCut ? (
            allowCreateCut && (
              <button 
                type="button"
                className="btn btn-primary" 
                onClick={handleOpenFreezeModal}
                title="Congelar y guardar el estado de este período en la base de datos"
              >
                <Snowflake size={18} /> Congelar Período
              </button>
            )
          ) : (
            <>
              {allowEditCut && (
                <button 
                  type="button"
                  className={`btn ${isLocked ? 'btn-outline' : 'btn-primary'}`}
                  onClick={handleToggleLock}
                  title={isLocked ? 'Desbloquear corte para editar fechas o lecturas' : 'Bloquear y cerrar corte guardando fechas y datos'}
                >
                  {isLocked ? <Unlock size={18} /> : <Lock size={18} />}
                  {isLocked ? 'Desbloquear Corte' : 'Bloquear / Cerrar Corte'}
                </button>
              )}

              {(() => {
                const isBilled = Boolean(
                  (activeCut.dteStatus && activeCut.dteStatus !== 'UNBILLED') ||
                  (activeCut.dte_status && activeCut.dte_status !== 'UNBILLED') ||
                  activeCut.dteNumeroControl ||
                  activeCut.dte_numero_control
                );
                if (!isBilled && !allowEditCut) return null;
                const billingDisabled = !isBilled && (!isLocked || saveStatus === 'saving');
                const billingTooltip = isBilled
                  ? 'Consultar comprobante DTE-03 emitido en SIPE'
                  : saveStatus === 'saving'
                    ? 'Espera a que finalice el autoguardado antes de facturar en SIPE'
                    : !isLocked
                      ? 'Debes bloquear y cerrar el corte antes de emitir el DTE en SIPE'
                      : 'Emitir Comprobante de Crédito Fiscal (DTE-03) en SIPE como Inversiones LIL';
                return (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={billingDisabled}
                    style={{
                      backgroundColor: billingDisabled ? '#64748b' : (isBilled ? '#059669' : '#10b981'),
                      borderColor: billingDisabled ? '#64748b' : (isBilled ? '#059669' : '#10b981'),
                      color: '#ffffff',
                      opacity: billingDisabled ? 0.65 : 1
                    }}
                    onClick={() => setBillingModalOpen(true)}
                    title={billingTooltip}
                  >
                    <Receipt size={18} />
                    {isBilled ? 'Ver DTE Emitido' : 'Facturar en SIPE (LIL)'}
                  </button>
                );
              })()}
            </>
          )}

          {/* Botón Historial de Cortes */}
          <button 
            type="button"
            className="btn btn-outline" 
            onClick={openCutHistoryModal}
            title="Ver historial de cortes diarios congelados"
          >
            <History size={18} /> Historial Cortes
          </button>

          {allowExport && (
            <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-outline" onClick={handleExportXLSX} title="Descargar en Excel (.xlsx)">
                <FileSpreadsheet size={16} /> Excel
              </button>
              <button type="button" className="btn btn-outline" onClick={handleExportCSV} title="Descargar en CSV">
                <Download size={16} /> CSV
              </button>
              <button type="button" className="btn btn-outline" onClick={handleExportPDF} title="Descargar reporte en PDF">
                <FileOutput size={16} /> PDF
              </button>
              <button type="button" className="btn btn-outline" onClick={handleExportWord} title="Descargar reporte en Word">
                <FileText size={16} /> Word
              </button>
              <button
                type="button"
                className="btn btn-outline"
                onClick={async () => {
                  const built = buildDailyCutEmailTables(
                    {
                      id: activeCut?.id || null,
                      title: activeCut?.title || `Cuadro Cliente Cuarto Frío (${formatDate(startDate)} al ${formatDate(endDate)})`,
                      clientName,
                      startDate,
                      endDate,
                      congeladosData: showCongelados ? congeladosRows : [],
                      preparadosData: showPreparados ? preparadosRows : [],
                      servicesData,
                      totals: {
                        totalAlmacenaje: reportTotalAlmacenaje,
                        totalServicios,
                        subtotal: reportSubtotal,
                        iva: reportIva,
                        grandTotal: reportGrandTotal
                      }
                    },
                    { includeDetail: true }
                  );
                  const cp = await copyRichTableToClipboard({ html: built.html });
                  if (cp.ok) toast.success('Datos del corte copiados al portapapeles (listos para pegar en Excel o Correo).');
                  else toast.error(cp.error);
                }}
                title="Copiar tablas completas del corte para pegar en Excel o en un correo"
              >
                <ClipboardCopy size={16} /> Copiar Datos
              </button>
              {canSendEmail && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setEmailModalOpen(true)}
                  title="Enviar corte diario por correo electrónico (SMTP)"
                >
                  <Mail size={16} /> Enviar Correo
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Banner de Estado del Corte (Solo cuando se visualiza un Corte Congelado) */}
      {activeCut && (
        <div style={{
          marginBottom: '1.25rem',
          padding: '0.85rem 1.25rem',
          borderRadius: 'var(--radius-lg)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '0.75rem',
          backgroundColor: 'rgba(79, 70, 229, 0.08)',
          border: '1px solid rgba(79, 70, 229, 0.3)'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <div style={{
              width: '36px',
              height: '36px',
              borderRadius: '50%',
              backgroundColor: isLocked ? 'rgba(79, 70, 229, 0.2)' : 'rgba(245, 158, 11, 0.2)',
              color: isLocked ? '#4f46e5' : '#f59e0b',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}>
              {isLocked ? <Lock size={18} /> : <Unlock size={18} />}
            </div>

            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <strong style={{ fontSize: '0.95rem', color: 'var(--color-text)' }}>
                  Corte Congelado: {activeCut.title}
                </strong>
                <span className={`badge ${isLocked ? 'badge-primary' : 'badge-warning'}`} style={{ fontSize: '0.7rem' }}>
                  {isLocked ? '🔒 Bloqueado (Solo lectura)' : '🔓 Desbloqueado (Modo edición y ajuste de fechas)'}
                </span>
                {((activeCut.dteStatus && activeCut.dteStatus !== 'UNBILLED') ||
                  (activeCut.dte_status && activeCut.dte_status !== 'UNBILLED') ||
                  activeCut.dteNumeroControl ||
                  activeCut.dte_numero_control) && (
                  <button
                    type="button"
                    onClick={() => setBillingModalOpen(true)}
                    style={{
                      fontSize: '0.7rem',
                      fontWeight: 700,
                      padding: '0.2rem 0.65rem',
                      borderRadius: '999px',
                      backgroundColor: 'rgba(16, 185, 129, 0.15)',
                      color: '#059669',
                      border: '1px solid rgba(16, 185, 129, 0.35)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.3rem',
                      cursor: 'pointer'
                    }}
                    title="Clic para abrir el detalle del DTE emitido en SIPE"
                  >
                    <CheckCircle2 size={12} />
                    Facturado DTE: {activeCut.dteNumeroControl || activeCut.dte_numero_control || activeCut.dteStatus || activeCut.dte_status}
                  </button>
                )}
                {saveStatus === 'saving' && (
                  <span className="badge badge-warning" style={{ fontSize: '0.7rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                    <RefreshCw size={11} className="spin" /> Guardando cambios...
                  </span>
                )}
                {saveStatus === 'saved' && (
                  <span className="badge badge-success" style={{ fontSize: '0.7rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                    <Check size={11} /> Autoguardado
                  </span>
                )}
              </div>
              <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--color-text-light)', marginTop: '0.15rem' }}>
                Período oficial del {formatDate(startDate)} al {formatDate(endDate)} · Creado por {activeCut.created_by || 'admin'}
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
            {!isLocked && allowEditCut && (
              <button
                type="button"
                className="btn btn-outline"
                style={{
                  fontSize: '0.8rem',
                  padding: '0.4rem 0.75rem',
                  borderColor: 'rgba(245, 158, 11, 0.5)',
                  color: '#d97706'
                }}
                onClick={handleSyncCutFromLive}
                title="Recalcular lecturas y servicios extraordinarios del corte con los movimientos reales del período"
              >
                <RefreshCw size={14} /> Sincronizar con Movimientos
              </button>
            )}
            {(() => {
              const isBilled = Boolean(
                (activeCut.dteStatus && activeCut.dteStatus !== 'UNBILLED') ||
                (activeCut.dte_status && activeCut.dte_status !== 'UNBILLED') ||
                activeCut.dteNumeroControl ||
                activeCut.dte_numero_control
              );
              if (!allowEditCut && !isBilled) return null;
              const billingDisabled = !isBilled && (!isLocked || saveStatus === 'saving');
              return (
                <button
                  type="button"
                  className="btn btn-outline"
                  disabled={billingDisabled}
                  style={{
                    fontSize: '0.8rem',
                    padding: '0.4rem 0.75rem',
                    borderColor: billingDisabled ? 'var(--color-border)' : 'rgba(16, 185, 129, 0.45)',
                    color: billingDisabled ? 'var(--color-text-muted)' : '#059669',
                    opacity: billingDisabled ? 0.6 : 1
                  }}
                  onClick={() => setBillingModalOpen(true)}
                  title={
                    billingDisabled
                      ? (saveStatus === 'saving'
                          ? 'Espera a que finalice el autoguardado antes de facturar en SIPE'
                          : 'Debes bloquear y cerrar el corte antes de emitir el DTE en SIPE')
                      : 'Abrir módulo de Facturación Electrónica SIPE (DTE-03)'
                  }
                >
                  <Receipt size={14} /> Facturación SIPE
                </button>
              );
            })()}
            <button 
              type="button"
              className="btn btn-outline" 
              style={{ fontSize: '0.8rem', padding: '0.4rem 0.75rem' }} 
              onClick={() => handleBackToLive(false)}
              title="Salir de la vista del corte guardado y volver al cálculo dinámico en tiempo real"
            >
              <RotateCcw size={14} /> Volver a Tiempo Real
            </button>
          </div>
        </div>
      )}

      {/* Panel de Filtros y Configuración del Período */}
      <div className="card" style={{ marginBottom: '1.5rem', padding: '1.25rem' }}>
        <div style={{ marginBottom: '1rem', paddingBottom: '0.85rem', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
          <DateQuickPresets
            startDate={startDate}
            endDate={endDate}
            onSelectRange={handlePresetSelect}
            disabled={Boolean(activeCut && isLocked)}
          />
          {daysCount > 0 && (
            <span className="badge badge-primary" style={{ fontSize: '0.75rem', fontWeight: 600 }}>
              {daysCount} {daysCount === 1 ? 'día seleccionado' : 'días en período'}
            </span>
          )}
        </div>

        <div className="grid grid-cols-4" style={{ alignItems: 'end', gap: '1rem' }}>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <DatePicker
              label="Fecha Inicio"
              value={startDate}
              onChange={handleStartDateChange}
              max={endDate}
              disabled={Boolean(activeCut && isLocked)}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <DatePicker
              label="Fecha Fin"
              value={endDate}
              onChange={handleEndDateChange}
              min={startDate}
              disabled={Boolean(activeCut && isLocked)}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Cliente Facturación</label>
            <input
              type="text"
              className="form-input"
              value={clientName}
              onChange={(e) => {
                const nextClient = e.target.value;
                setClientName(nextClient);
                latestStateRef.current.clientName = nextClient;
                if (activeCut && !isLocked) {
                  triggerAutoSave(null, null, null);
                }
              }}
              placeholder="Nombre del Cliente"
              disabled={Boolean(activeCut && isLocked)}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Filtrar Categoría</label>
            <select
              className="form-select"
              value={selectedCategory}
              onChange={(e) => setSelectedCategory(e.target.value)}
            >
              <option value="all">Todas las Categorías</option>
              <option value="Congelados">Solo Congelados (Libras)</option>
              <option value="Preparados">Solo Preparados (Cestas)</option>
            </select>
          </div>
        </div>
      </div>

      {/* KPI Cards del Período */}
      <div className="grid grid-cols-4" style={{ marginBottom: '1.5rem', gap: '1rem' }}>
        <div className="card" style={{ padding: '1.25rem', borderLeft: '4px solid #2980b9' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
            <span style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', fontWeight: 600 }}>CONGELADOS (LBS)</span>
            <Snowflake size={16} style={{ color: '#2980b9' }} />
          </div>
          <div style={{ fontSize: '1.35rem', fontWeight: 'bold', color: 'var(--color-text)' }}>
            {congTotals.stockFinal.toLocaleString('en-US')} lbs
          </div>
          <div style={{ fontSize: '0.8rem', color: '#2980b9', marginTop: '0.25rem', fontWeight: '600' }}>
            ${formatCurrency(congTotals.totalMonto)} acumulado
          </div>
        </div>

        <div className="card" style={{ padding: '1.25rem', borderLeft: '4px solid #27ae60' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
            <span style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', fontWeight: 600 }}>PREPARADOS (CESTAS)</span>
            <Package size={16} style={{ color: '#27ae60' }} />
          </div>
          <div style={{ fontSize: '1.35rem', fontWeight: 'bold', color: 'var(--color-text)' }}>
            {prepTotals.stockFinal.toLocaleString('en-US')} cestas
          </div>
          <div style={{ fontSize: '0.8rem', color: '#27ae60', marginTop: '0.25rem', fontWeight: '600' }}>
            ${formatCurrency(prepTotals.totalMonto)} acumulado
          </div>
        </div>

        <div className="card" style={{ padding: '1.25rem', borderLeft: '4px solid #e67e22' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
            <span style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', fontWeight: 600 }}>SERVICIOS EXTRA</span>
            <Layers size={16} style={{ color: '#e67e22' }} />
          </div>
          <div style={{ fontSize: '1.35rem', fontWeight: 'bold', color: 'var(--color-text)' }}>
            ${formatCurrency(totalServicios)}
          </div>
          <div style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', marginTop: '0.25rem' }}>
            {servicesData.length} actividades ({totalServiciosQty.toLocaleString('en-US')} cant/lbs)
          </div>
        </div>

        <div className="card" style={{ padding: '1.25rem', borderLeft: '4px solid var(--color-primary)', backgroundColor: 'rgba(79, 70, 229, 0.03)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
            <span style={{ fontSize: '0.8rem', color: 'var(--color-primary)', fontWeight: 700 }}>TOTAL + IVA ({ivaPercent}%)</span>
            <CheckCircle2 size={16} style={{ color: 'var(--color-primary)' }} />
          </div>
          <div style={{ fontSize: '1.45rem', fontWeight: 'bold', color: 'var(--color-primary)' }}>
            ${formatCurrency(reportGrandTotal)}
          </div>
          <div style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', marginTop: '0.25rem' }}>
            Subtotal: ${formatCurrency(reportSubtotal)}
          </div>
        </div>
      </div>

      {/* =========================================================================
          TABLA 1: PRODUCTOS CONGELADOS (LIBRAS - $0.001 / LB / DIA)
          ========================================================================= */}
      {showCongelados && (
        <div style={{ marginBottom: '2.5rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.75rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <div style={{ width: '12px', height: '12px', borderRadius: '3px', backgroundColor: '#2980b9', flexShrink: 0 }}></div>
              <h2 style={{ fontSize: '1.1rem', fontWeight: 'bold', color: 'var(--color-text)', margin: 0 }}>
                ALMACENAMIENTO PRODUCTO CONGELADO (-18°C)
              </h2>
              <span className="badge badge-outline" style={{ fontSize: '0.75rem', borderColor: '#2980b9', color: '#2980b9' }}>
                Tarifa: ${formatPrice(ratePounds)} / libra / día
              </span>
              {activeCut && !isLocked && (
                <span className="badge badge-warning" style={{ fontSize: '0.7rem' }}>
                  ✍️ Celdas Editables (Autoguardado)
                </span>
              )}
            </div>
            <div style={{ fontSize: '0.85rem', color: 'var(--color-text-light)' }}>
              Subtotal Congelados: <strong style={{ color: '#2980b9' }}>${formatCurrency(congTotals.totalMonto)}</strong>
            </div>
          </div>

          <div className="card" style={{ padding: 0 }}>
            {congeladosRows.length > 0 && (
              <div className="show-on-mobile" style={{ padding: '0.4rem 0.85rem', fontSize: '0.72rem', color: 'var(--color-text-muted)', backgroundColor: 'var(--color-surface)', borderBottom: '1px solid var(--color-border-subtle)' }}>
                Desliza horizontalmente la tabla para ver todos los saldos y montos ↔
              </div>
            )}
            <div className="table-container table-scroll-both" style={{ border: 'none', boxShadow: 'none' }}>
              <table style={{ width: '100%', minWidth: '740px' }}>
                <thead>
                  <tr style={{ backgroundColor: 'var(--color-bg)' }}>
                    <th>FECHA</th>
                    <th>DESCRIPCION</th>
                    <th style={{ textAlign: 'right' }}>INV-INICIAL</th>
                    <th style={{ textAlign: 'right' }}>ENTRADA LB</th>
                    <th style={{ textAlign: 'right' }}>SALIDA LB</th>
                    <th style={{ textAlign: 'right' }}>TOTAL LIBRAS</th>
                    <th style={{ textAlign: 'center' }}>PRECIO</th>
                    <th style={{ textAlign: 'right' }}>Total $</th>
                  </tr>
                </thead>
                <tbody>
                  {congeladosRows.length === 0 ? (
                    <tr>
                      <td colSpan="8" style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--color-text-light)' }}>
                        No hay movimientos de productos congelados en el período seleccionado.
                      </td>
                    </tr>
                  ) : (
                    congeladosRows.map((r, idx) => (
                      <tr key={idx}>
                        <td style={{ fontWeight: '500' }}>{formatDate(r.fecha)}</td>
                        <td>{r.descripcion}</td>
                        <td style={{ textAlign: 'right' }}>
                          {activeCut && !isLocked && idx === 0 ? (
                            <input
                              type="number"
                              className="form-input"
                              style={{ width: '100px', textAlign: 'right', margin: 0, padding: '0.35rem 0.5rem', border: '1px solid #3b82f6' }}
                              value={r.stockInicial ?? ''}
                              onChange={(e) => handleCellEdit('congelados', idx, 'stockInicial', e.target.value)}
                              title="Saldo inicial del corte (editable)"
                            />
                          ) : (
                            <span title={idx > 0 ? "Arrastrado automáticamente del Total del día anterior" : ""}>
                              {Number(r.stockInicial || 0).toLocaleString('en-US')}
                            </span>
                          )}
                        </td>
                        <td 
                          style={{ textAlign: 'right', cursor: activeCut && !isLocked ? 'default' : 'pointer' }}
                          onDoubleClick={() => {
                            if (!activeCut || isLocked) {
                              handleOpenMovementDetails(r.fecha, 'in', 'congelados', r.entradas);
                            }
                          }}
                          title={!activeCut || isLocked ? "Doble clic para ver los movimientos de entrada" : ""}
                        >
                          {activeCut && !isLocked ? (
                            <input
                              type="number"
                              className="form-input"
                              style={{ width: '100px', textAlign: 'right', margin: 0, padding: '0.35rem 0.5rem', color: 'var(--color-success)' }}
                              value={r.entradas ?? ''}
                              onChange={(e) => handleCellEdit('congelados', idx, 'entradas', e.target.value)}
                            />
                          ) : (
                            <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.35rem' }}>
                              <span style={{ color: Number(r.entradas) > 0 ? 'var(--color-success)' : 'inherit', fontWeight: Number(r.entradas) > 0 ? '600' : 'normal' }}>
                                {Number(r.entradas || 0).toLocaleString('en-US')}
                              </span>
                              {Number(r.entradas) > 0 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleOpenMovementDetails(r.fecha, 'in', 'congelados', r.entradas);
                                  }}
                                  className="btn-icon-subtle"
                                  style={{
                                    border: 'none',
                                    background: 'transparent',
                                    color: 'var(--color-text-muted)',
                                    cursor: 'pointer',
                                    padding: '2px',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    borderRadius: '4px',
                                    opacity: 0.75
                                  }}
                                  title="Ver movimientos vinculados"
                                >
                                  <Eye size={13} />
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td 
                          style={{ textAlign: 'right', cursor: activeCut && !isLocked ? 'default' : 'pointer' }}
                          onDoubleClick={() => {
                            if (!activeCut || isLocked) {
                              handleOpenMovementDetails(r.fecha, 'out', 'congelados', r.salidas);
                            }
                          }}
                          title={!activeCut || isLocked ? "Doble clic para ver los movimientos de salida" : ""}
                        >
                          {activeCut && !isLocked ? (
                            <input
                              type="number"
                              className="form-input"
                              style={{ width: '100px', textAlign: 'right', margin: 0, padding: '0.35rem 0.5rem', color: 'var(--color-danger)' }}
                              value={r.salidas ?? ''}
                              onChange={(e) => handleCellEdit('congelados', idx, 'salidas', e.target.value)}
                            />
                          ) : (
                            <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.35rem' }}>
                              <span style={{ color: Number(r.salidas) > 0 ? 'var(--color-danger)' : 'inherit', fontWeight: Number(r.salidas) > 0 ? '600' : 'normal' }}>
                                {Number(r.salidas || 0).toLocaleString('en-US')}
                              </span>
                              {Number(r.salidas) > 0 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleOpenMovementDetails(r.fecha, 'out', 'congelados', r.salidas);
                                  }}
                                  className="btn-icon-subtle"
                                  style={{
                                    border: 'none',
                                    background: 'transparent',
                                    color: 'var(--color-text-muted)',
                                    cursor: 'pointer',
                                    padding: '2px',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    borderRadius: '4px',
                                    opacity: 0.75
                                  }}
                                  title="Ver movimientos vinculados"
                                >
                                  <Eye size={13} />
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold' }}>
                          {activeCut && !isLocked ? (
                            <input
                              type="number"
                              className="form-input"
                              style={{ width: '110px', textAlign: 'right', margin: 0, padding: '0.35rem 0.5rem', fontWeight: 'bold' }}
                              value={r.stockFinal ?? ''}
                              onChange={(e) => handleCellEdit('congelados', idx, 'stockFinal', e.target.value)}
                            />
                          ) : (
                            Number(r.stockFinal || 0).toLocaleString('en-US')
                          )}
                        </td>
                        <td style={{ textAlign: 'center', color: 'var(--color-text-muted)', fontSize: '0.8rem' }}>
                          ${formatPrice(r.precio)}
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold', color: '#2980b9' }}>
                          ${formatCurrency(r.totalMonto)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
                {congeladosRows.length > 0 && (
                  <tfoot>
                    <tr style={{ backgroundColor: 'var(--color-surface)', fontWeight: 'bold' }}>
                      <td></td>
                      <td>Totales</td>
                      <td style={{ textAlign: 'right' }}>{congTotals.invInicial.toLocaleString('en-US')}</td>
                      <td 
                        style={{ textAlign: 'right', color: 'var(--color-success)', cursor: 'pointer' }}
                        onDoubleClick={() => handleOpenMovementDetails('ALL', 'in', 'congelados', congTotals.entradas)}
                        title="Doble clic para ver todas las entradas de congelados del período"
                      >
                        <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.35rem' }}>
                          <span>{congTotals.entradas.toLocaleString('en-US')}</span>
                          {congTotals.entradas > 0 && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenMovementDetails('ALL', 'in', 'congelados', congTotals.entradas);
                              }}
                              className="btn-icon-subtle"
                              style={{ border: 'none', background: 'transparent', color: 'var(--color-text-muted)', cursor: 'pointer', padding: '2px', display: 'inline-flex', alignItems: 'center', opacity: 0.75 }}
                              title="Ver todas las entradas del período"
                            >
                              <Eye size={13} />
                            </button>
                          )}
                        </div>
                      </td>
                      <td 
                        style={{ textAlign: 'right', color: 'var(--color-danger)', cursor: 'pointer' }}
                        onDoubleClick={() => handleOpenMovementDetails('ALL', 'out', 'congelados', congTotals.salidas)}
                        title="Doble clic para ver todas las salidas de congelados del período"
                      >
                        <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.35rem' }}>
                          <span>{congTotals.salidas.toLocaleString('en-US')}</span>
                          {congTotals.salidas > 0 && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenMovementDetails('ALL', 'out', 'congelados', congTotals.salidas);
                              }}
                              className="btn-icon-subtle"
                              style={{ border: 'none', background: 'transparent', color: 'var(--color-text-muted)', cursor: 'pointer', padding: '2px', display: 'inline-flex', alignItems: 'center', opacity: 0.75 }}
                              title="Ver todas las salidas del período"
                            >
                              <Eye size={13} />
                            </button>
                          )}
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>{congTotals.stockFinal.toLocaleString('en-US')}</td>
                      <td></td>
                      <td style={{ textAlign: 'right', color: '#2980b9' }}>${formatCurrency(congTotals.totalMonto)}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          TABLA 2: PRODUCTOS PREPARADOS (CESTAS - $0.038 / CESTA / DIA)
          ========================================================================= */}
      {showPreparados && (
        <div style={{ marginBottom: '2.5rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.75rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <div style={{ width: '12px', height: '12px', borderRadius: '3px', backgroundColor: '#27ae60', flexShrink: 0 }}></div>
              <h2 style={{ fontSize: '1.1rem', fontWeight: 'bold', color: 'var(--color-text)', margin: 0 }}>
                ALMACENAMIENTO PRODUCTOS PREPARADOS
              </h2>
              <span className="badge badge-outline" style={{ fontSize: '0.75rem', borderColor: '#27ae60', color: '#27ae60' }}>
                Tarifa: ${formatPrice(rateBaskets)} / cesta / día (${formatCurrency(palletDailyRate)} / pallet / día)
              </span>
              {activeCut && !isLocked && (
                <span className="badge badge-warning" style={{ fontSize: '0.7rem' }}>
                  ✍️ Celdas Editables (Autoguardado)
                </span>
              )}
            </div>
            <div style={{ fontSize: '0.85rem', color: 'var(--color-text-light)' }}>
              Subtotal Preparados: <strong style={{ color: '#27ae60' }}>${formatCurrency(prepTotals.totalMonto)}</strong>
            </div>
          </div>

          <div className="card" style={{ padding: 0 }}>
            {preparadosRows.length > 0 && (
              <div className="show-on-mobile" style={{ padding: '0.4rem 0.85rem', fontSize: '0.72rem', color: 'var(--color-text-muted)', backgroundColor: 'var(--color-surface)', borderBottom: '1px solid var(--color-border-subtle)' }}>
                Desliza horizontalmente la tabla para ver todos los saldos y montos ↔
              </div>
            )}
            <div className="table-container table-scroll-both" style={{ border: 'none', boxShadow: 'none' }}>
              <table style={{ width: '100%', minWidth: '740px' }}>
                <thead>
                  <tr style={{ backgroundColor: 'var(--color-bg)' }}>
                    <th>FECHA</th>
                    <th>DESCRIPCION</th>
                    <th style={{ textAlign: 'right' }}>INV CESTAS</th>
                    <th style={{ textAlign: 'right' }}>ENTRADA CESTAS</th>
                    <th style={{ textAlign: 'right' }}>SALIDA CESTAS</th>
                    <th style={{ textAlign: 'right' }}>TOTAL CESTA</th>
                    <th style={{ textAlign: 'center' }}>PRECIO CESTA</th>
                    <th style={{ textAlign: 'right' }}>Total $</th>
                  </tr>
                </thead>
                <tbody>
                  {preparadosRows.length === 0 ? (
                    <tr>
                      <td colSpan="8" style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--color-text-light)' }}>
                        No hay movimientos de productos preparados en el período seleccionado.
                      </td>
                    </tr>
                  ) : (
                    preparadosRows.map((r, idx) => (
                      <tr key={idx}>
                        <td style={{ fontWeight: '500' }}>{formatDate(r.fecha)}</td>
                        <td>{r.descripcion}</td>
                        <td style={{ textAlign: 'right' }}>
                          {activeCut && !isLocked && idx === 0 ? (
                            <input
                              type="number"
                              className="form-input"
                              style={{ width: '100px', textAlign: 'right', margin: 0, padding: '0.35rem 0.5rem', border: '1px solid #3b82f6' }}
                              value={r.stockInicial ?? ''}
                              onChange={(e) => handleCellEdit('preparados', idx, 'stockInicial', e.target.value)}
                              title="Saldo inicial del corte (editable)"
                            />
                          ) : (
                            <span title={idx > 0 ? "Arrastrado automáticamente del Total del día anterior" : ""}>
                              {Number(r.stockInicial || 0).toLocaleString('en-US')}
                            </span>
                          )}
                        </td>
                        <td 
                          style={{ textAlign: 'right', cursor: activeCut && !isLocked ? 'default' : 'pointer' }}
                          onDoubleClick={() => {
                            if (!activeCut || isLocked) {
                              handleOpenMovementDetails(r.fecha, 'in', 'preparados', r.entradas);
                            }
                          }}
                          title={!activeCut || isLocked ? "Doble clic para ver los movimientos de entrada" : ""}
                        >
                          {activeCut && !isLocked ? (
                            <input
                              type="number"
                              className="form-input"
                              style={{ width: '100px', textAlign: 'right', margin: 0, padding: '0.35rem 0.5rem', color: 'var(--color-success)' }}
                              value={r.entradas ?? ''}
                              onChange={(e) => handleCellEdit('preparados', idx, 'entradas', e.target.value)}
                            />
                          ) : (
                            <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.35rem' }}>
                              <span style={{ color: Number(r.entradas) > 0 ? 'var(--color-success)' : 'inherit', fontWeight: Number(r.entradas) > 0 ? '600' : 'normal' }}>
                                {Number(r.entradas || 0).toLocaleString('en-US')}
                              </span>
                              {Number(r.entradas) > 0 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleOpenMovementDetails(r.fecha, 'in', 'preparados', r.entradas);
                                  }}
                                  className="btn-icon-subtle"
                                  style={{
                                    border: 'none',
                                    background: 'transparent',
                                    color: 'var(--color-text-muted)',
                                    cursor: 'pointer',
                                    padding: '2px',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    borderRadius: '4px',
                                    opacity: 0.75
                                  }}
                                  title="Ver movimientos vinculados"
                                >
                                  <Eye size={13} />
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td 
                          style={{ textAlign: 'right', cursor: activeCut && !isLocked ? 'default' : 'pointer' }}
                          onDoubleClick={() => {
                            if (!activeCut || isLocked) {
                              handleOpenMovementDetails(r.fecha, 'out', 'preparados', r.salidas);
                            }
                          }}
                          title={!activeCut || isLocked ? "Doble clic para ver los movimientos de salida" : ""}
                        >
                          {activeCut && !isLocked ? (
                            <input
                              type="number"
                              className="form-input"
                              style={{ width: '100px', textAlign: 'right', margin: 0, padding: '0.35rem 0.5rem', color: 'var(--color-danger)' }}
                              value={r.salidas ?? ''}
                              onChange={(e) => handleCellEdit('preparados', idx, 'salidas', e.target.value)}
                            />
                          ) : (
                            <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.35rem' }}>
                              <span style={{ color: Number(r.salidas) > 0 ? 'var(--color-danger)' : 'inherit', fontWeight: Number(r.salidas) > 0 ? '600' : 'normal' }}>
                                {Number(r.salidas || 0).toLocaleString('en-US')}
                              </span>
                              {Number(r.salidas) > 0 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleOpenMovementDetails(r.fecha, 'out', 'preparados', r.salidas);
                                  }}
                                  className="btn-icon-subtle"
                                  style={{
                                    border: 'none',
                                    background: 'transparent',
                                    color: 'var(--color-text-muted)',
                                    cursor: 'pointer',
                                    padding: '2px',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    borderRadius: '4px',
                                    opacity: 0.75
                                  }}
                                  title="Ver movimientos vinculados"
                                >
                                  <Eye size={13} />
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold' }}>
                          {activeCut && !isLocked ? (
                            <input
                              type="number"
                              className="form-input"
                              style={{ width: '110px', textAlign: 'right', margin: 0, padding: '0.35rem 0.5rem', fontWeight: 'bold' }}
                              value={r.stockFinal ?? ''}
                              onChange={(e) => handleCellEdit('preparados', idx, 'stockFinal', e.target.value)}
                            />
                          ) : (
                            Number(r.stockFinal || 0).toLocaleString('en-US')
                          )}
                        </td>
                        <td style={{ textAlign: 'center', color: 'var(--color-text-muted)', fontSize: '0.8rem' }}>
                          ${formatPrice(r.precio)}
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 'bold', color: '#27ae60' }}>
                          ${formatCurrency(r.totalMonto)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
                {preparadosRows.length > 0 && (
                  <tfoot>
                    <tr style={{ backgroundColor: 'var(--color-surface)', fontWeight: 'bold' }}>
                      <td></td>
                      <td>Totales</td>
                      <td style={{ textAlign: 'right' }}>{prepTotals.invInicial.toLocaleString('en-US')}</td>
                      <td 
                        style={{ textAlign: 'right', color: 'var(--color-success)', cursor: 'pointer' }}
                        onDoubleClick={() => handleOpenMovementDetails('ALL', 'in', 'preparados', prepTotals.entradas)}
                        title="Doble clic para ver todas las entradas de preparados del período"
                      >
                        <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.35rem' }}>
                          <span>{prepTotals.entradas.toLocaleString('en-US')}</span>
                          {prepTotals.entradas > 0 && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenMovementDetails('ALL', 'in', 'preparados', prepTotals.entradas);
                              }}
                              className="btn-icon-subtle"
                              style={{ border: 'none', background: 'transparent', color: 'var(--color-text-muted)', cursor: 'pointer', padding: '2px', display: 'inline-flex', alignItems: 'center', opacity: 0.75 }}
                              title="Ver todas las entradas del período"
                            >
                              <Eye size={13} />
                            </button>
                          )}
                        </div>
                      </td>
                      <td 
                        style={{ textAlign: 'right', color: 'var(--color-danger)', cursor: 'pointer' }}
                        onDoubleClick={() => handleOpenMovementDetails('ALL', 'out', 'preparados', prepTotals.salidas)}
                        title="Doble clic para ver todas las salidas de preparados del período"
                      >
                        <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.35rem' }}>
                          <span>{prepTotals.salidas.toLocaleString('en-US')}</span>
                          {prepTotals.salidas > 0 && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenMovementDetails('ALL', 'out', 'preparados', prepTotals.salidas);
                              }}
                              className="btn-icon-subtle"
                              style={{ border: 'none', background: 'transparent', color: 'var(--color-text-muted)', cursor: 'pointer', padding: '2px', display: 'inline-flex', alignItems: 'center', opacity: 0.75 }}
                              title="Ver todas las salidas del período"
                            >
                              <Eye size={13} />
                            </button>
                          )}
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>{prepTotals.stockFinal.toLocaleString('en-US')}</td>
                      <td></td>
                      <td style={{ textAlign: 'right', color: '#27ae60' }}>${formatCurrency(prepTotals.totalMonto)}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          TABLA 3: SERVICIOS EXTRAORDINARIOS (MANIOBRAS, HORAS EXTRAS, TEMPERATURA)
          ========================================================================= */}
      <div style={{ marginBottom: '2.5rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.75rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <div style={{ width: '12px', height: '12px', borderRadius: '3px', backgroundColor: '#e67e22', flexShrink: 0 }}></div>
            <h2 style={{ fontSize: '1.1rem', fontWeight: 'bold', color: 'var(--color-text)', margin: 0 }}>
              SERVICIOS EXTRA-ORDINARIOS
            </h2>
            <span className="badge badge-outline" style={{ fontSize: '0.75rem', borderColor: '#e67e22', color: '#e67e22' }}>
              Tarifas según Contrato Anexo A
            </span>
            {activeCut && !isLocked && (
              <span className="badge badge-warning" style={{ fontSize: '0.7rem' }}>
                ✍️ Celdas Editables (Autoguardado)
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            {activeCut && !isLocked && (
              <button
                type="button"
                className="btn btn-outline"
                style={{ fontSize: '0.75rem', padding: '0.28rem 0.65rem', borderColor: '#e67e22', color: '#e67e22' }}
                onClick={handleSyncServicesFromLive}
                title="Recalcular y actualizar los servicios extraordinarios de este corte a partir de los movimientos del período"
              >
                <RefreshCw size={13} /> Actualizar Servicios Extraordinarios
              </button>
            )}
            <div style={{ fontSize: '0.85rem', color: 'var(--color-text-light)', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              {activeCut && !isLocked && (
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{
                    fontSize: '0.75rem',
                    padding: '0.28rem 0.75rem',
                    backgroundColor: '#e67e22',
                    borderColor: '#e67e22',
                    color: '#ffffff',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.35rem'
                  }}
                  onClick={() => handleAddExtraService()}
                  title="Agregar un nuevo servicio extraordinario a este corte desbloqueado"
                >
                  <Plus size={14} /> Agregar Servicio
                </button>
              )}
              <span>Total Servicios: <strong style={{ color: '#e67e22' }}>${formatCurrency(totalServicios)}</strong></span>
            </div>
          </div>
        </div>

        <div className="card" style={{ padding: 0 }}>
          {servicesData.length > 0 && (
            <div className="show-on-mobile" style={{ padding: '0.4rem 0.85rem', fontSize: '0.72rem', color: 'var(--color-text-muted)', backgroundColor: 'var(--color-surface)', borderBottom: '1px solid var(--color-border-subtle)' }}>
              Desliza horizontalmente la tabla para ver cantidades, tarifas y valores ↔
            </div>
          )}
          <div className="table-container table-scroll-both" style={{ border: 'none', boxShadow: 'none' }}>
            <table style={{ width: '100%', minWidth: '640px' }}>
              <thead>
                <tr style={{ backgroundColor: 'var(--color-bg)' }}>
                  <th>FECHA</th>
                  <th>DESCRIPCION</th>
                  <th style={{ textAlign: 'center' }}>TOTAL (CANT / LBS)</th>
                  <th style={{ textAlign: 'right' }}>PRECIO</th>
                  <th style={{ textAlign: 'right' }}>VALOR</th>
                </tr>
              </thead>
              <tbody>
                {servicesData.length === 0 ? (
                  <tr>
                    <td colSpan="5" style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--color-text-light)' }}>
                      No se registraron servicios extraordinarios en el período seleccionado.
                    </td>
                  </tr>
                ) : (
                  servicesData.map((s, idx) => (
                    <tr key={s._uid || `srv-row-${idx}`}>
                      <td style={{ fontWeight: '500' }}>
                        {activeCut && !isLocked ? (
                          <div style={{ minWidth: '155px' }}>
                            <DatePicker
                              value={String(s.date || endDate || startDate).split('T')[0]}
                              onChange={(val) => handleServiceCellEdit(idx, 'date', val)}
                              min={startDate}
                              max={endDate}
                            />
                          </div>
                        ) : (
                          formatDate(s.date)
                        )}
                      </td>
                      <td>
                        {activeCut && !isLocked ? (
                          <input
                            type="text"
                            className="form-input"
                            style={{ margin: 0, padding: '0.35rem 0.5rem', width: '100%' }}
                            value={s.description || ''}
                            onChange={(e) => handleServiceCellEdit(idx, 'description', e.target.value)}
                            placeholder="Descripción del servicio (ej. Descarga Rastra)"
                            list="extra-service-descriptions-list"
                          />
                        ) : (
                          <>{s.description} {s.ref ? `(${s.ref})` : ''}</>
                        )}
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        {activeCut && !isLocked ? (
                          <input
                            type="number"
                            step="any"
                            className="form-input"
                            style={{ width: '110px', textAlign: 'center', margin: '0 auto', padding: '0.35rem 0.5rem', fontWeight: 'bold' }}
                            value={s.quantity ?? ''}
                            onChange={(e) => handleServiceCellEdit(idx, 'quantity', e.target.value)}
                            title="Cantidad o Libras recibidas"
                          />
                        ) : (
                          Number(s.quantity).toLocaleString('en-US', { maximumFractionDigits: 2 })
                        )}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {activeCut && !isLocked ? (
                          <input
                            type="number"
                            step="any"
                            className="form-input"
                            style={{ width: '90px', textAlign: 'right', margin: 0, padding: '0.35rem 0.5rem' }}
                            value={s.unitPrice ?? ''}
                            onChange={(e) => handleServiceCellEdit(idx, 'unitPrice', e.target.value)}
                            title="Precio unitario o tasa por libra"
                          />
                        ) : (
                          s.unitPrice !== undefined ? `$${formatPrice(s.unitPrice)}` : `$${formatCurrency(s.value)}`
                        )}
                      </td>
                      <td style={{ textAlign: 'right', fontWeight: 'bold', color: '#e67e22' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.5rem' }}>
                          <span>${formatCurrency(s.value)}</span>
                          {activeCut && !isLocked && (
                            <button
                              type="button"
                              onClick={() => handleRemoveExtraService(idx)}
                              style={{
                                background: 'transparent',
                                border: '1px solid rgba(239, 68, 68, 0.35)',
                                color: 'var(--color-danger)',
                                borderRadius: '6px',
                                padding: '0.25rem 0.35rem',
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center'
                              }}
                              title="Eliminar este servicio extraordinario del corte"
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      </td>

                    </tr>
                  ))
                )}
              </tbody>
              {servicesData.length > 0 && (
                <tfoot>
                  <tr style={{ backgroundColor: 'var(--color-surface)', fontWeight: 'bold' }}>
                    <td></td>
                    <td>TOTALES</td>
                    <td style={{ textAlign: 'center' }}>{totalServiciosQty.toLocaleString('en-US')}</td>
                    <td></td>
                    <td style={{ textAlign: 'right', color: '#e67e22' }}>${formatCurrency(totalServicios)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      </div>

      {activeCut && !isLocked && (
        <div
          className="card"
          style={{
            marginTop: '-1.75rem',
            marginBottom: '2.5rem',
            padding: '0.85rem 1.1rem',
            border: '1px dashed rgba(230, 126, 34, 0.45)',
            backgroundColor: 'rgba(230, 126, 34, 0.04)',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.65rem'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.78rem', fontWeight: 600, color: '#e67e22' }}>
              <Zap size={14} /> Agregar Servicio Rápido (Tarifas Anexo A) o Personalizado:
            </div>
            <button
              type="button"
              className="btn btn-primary"
              style={{
                fontSize: '0.75rem',
                padding: '0.32rem 0.8rem',
                backgroundColor: '#e67e22',
                borderColor: '#e67e22',
                color: '#ffffff',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.35rem'
              }}
              onClick={() => handleAddExtraService()}
            >
              <Plus size={14} /> Agregar Servicio Personalizado
            </button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem' }}>
            {[
              { id: 'descarga_rastra', description: 'Descarga Rastra', unitPrice: 54 },
              { id: 'carga_rastra', description: 'Carga Rastra', unitPrice: 54 },
              ...EXTRA_SERVICE_PRESETS.map(p => ({
                id: p.id,
                description: p.label,
                unitPrice: Number(p.unitPrice || 0)
              }))
            ].map(preset => (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleAddExtraService({ description: preset.description, quantity: 1, unitPrice: preset.unitPrice })}
                style={{
                  fontSize: '0.73rem',
                  padding: '0.28rem 0.65rem',
                  borderRadius: '6px',
                  border: '1px solid rgba(230, 126, 34, 0.35)',
                  backgroundColor: 'var(--color-surface)',
                  color: 'var(--color-text)',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.3rem'
                }}
                title={`Agregar "${preset.description}" ($${preset.unitPrice.toFixed(2)})`}
              >
                <Plus size={12} style={{ color: '#e67e22' }} />
                <span>{preset.description}</span>
                <strong style={{ color: '#e67e22' }}>(${preset.unitPrice})</strong>
              </button>
            ))}
          </div>
          <datalist id="extra-service-descriptions-list">
            <option value="Descarga Rastra" />
            <option value="Carga Rastra" />
            {EXTRA_SERVICE_PRESETS.map(p => (
              <option key={p.id} value={p.label} />
            ))}
          </datalist>
        </div>
      )}

      {/* Resumen de Facturación Final */}
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '1.5rem' }}>
        <div className="card" style={{ width: '100%', maxWidth: '460px', padding: '1.5rem', borderLeft: '4px solid var(--color-primary)' }}>
          <h3 style={{ fontSize: '1rem', marginBottom: '1rem', color: 'var(--color-primary)', borderBottom: '1px solid var(--color-border)', paddingBottom: '0.5rem' }}>
            Resumen de Liquidación del Período
          </h3>
          {showCongelados && (
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.6rem' }}>
              <span style={{ color: 'var(--color-text-light)' }}>Almacenamiento Congelados (${formatPrice(ratePounds)}/lb):</span>
              <strong>${formatCurrency(congTotals.totalMonto)}</strong>
            </div>
          )}
          {showPreparados && (
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.6rem' }}>
              <span style={{ color: 'var(--color-text-light)' }}>Almacenamiento Preparados (${formatPrice(rateBaskets)}/cst):</span>
              <strong>${formatCurrency(prepTotals.totalMonto)}</strong>
            </div>
          )}
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.6rem' }}>
            <span style={{ color: 'var(--color-text-light)' }}>Servicios Extraordinarios:</span>
            <strong>${formatCurrency(totalServicios)}</strong>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.6rem', borderTop: '1px solid var(--color-border)', paddingTop: '0.6rem' }}>
            <span style={{ fontWeight: '600' }}>Sub Total:</span>
            <strong>${formatCurrency(reportSubtotal)}</strong>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.6rem' }}>
            <span style={{ color: 'var(--color-text-light)' }}>IVA ({ivaPercent}%):</span>
            <strong>${formatCurrency(reportIva)}</strong>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.85rem', paddingTop: '0.85rem', borderTop: '2px solid var(--color-primary)', fontSize: '1.15rem' }}>
            <span style={{ fontWeight: 'bold', color: 'var(--color-primary)' }}>TOTAL GENERAL:</span>
            <strong style={{ color: 'var(--color-primary)' }}>${formatCurrency(reportGrandTotal)}</strong>
          </div>
        </div>
      </div>

      {/* =========================================================================
          MODAL: CONGELAR CORTE ACTUAL
          ========================================================================= */}
      {freezeModalOpen && (
        <div
          className="modal-overlay"
          style={{ zIndex: 1100 }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !isSavingCut) setFreezeModalOpen(false);
          }}
        >
          <div
            className="modal-content modal-shell-flex"
            role="dialog"
            aria-modal="true"
            aria-labelledby="freeze-cut-modal-title"
            style={{ maxWidth: '520px', width: '95%' }}
          >
            <div
              className="modal-shell-header"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '1rem 1.25rem',
                borderBottom: '1px solid var(--color-border)',
                backgroundColor: 'var(--color-surface)'
              }}
            >
              <h3 id="freeze-cut-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>
                <Snowflake size={20} style={{ color: 'var(--color-primary)' }} />
                Congelar Período de Liquidación
              </h3>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setFreezeModalOpen(false)}
                disabled={isSavingCut}
                aria-label="Cerrar ventana"
              >
                <X size={18} />
              </button>
            </div>

            <div className="modal-scroll-body" style={{ padding: '1.15rem 1.25rem' }}>
              <form id="freeze-cut-form" onSubmit={handleConfirmFreeze} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <p style={{ fontSize: '0.875rem', color: 'var(--color-text-light)', margin: 0 }}>
                  Esta acción guardará una instantánea congelada de todas las lecturas diarias de congelados, preparados y servicios extraordinarios en el rango seleccionado:
                </p>

                <div style={{
                  padding: '0.85rem',
                  backgroundColor: 'var(--color-bg)',
                  borderRadius: 'var(--radius)',
                  border: '1px solid var(--color-border)',
                  fontSize: '0.85rem',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.35rem'
                }}>
                  <div><strong>Período:</strong> {formatDate(startDate)} al {formatDate(endDate)} ({daysCount} días)</div>
                  <div><strong>Cliente:</strong> {clientName}</div>
                  <div><strong>Total Almacenaje (Completo):</strong> ${formatCurrency(fullTotalAlmacenaje)}</div>
                  <div><strong>Servicios:</strong> ${formatCurrency(totalServicios)}</div>
                  <div style={{ marginTop: '0.25rem', paddingTop: '0.25rem', borderTop: '1px dashed var(--color-border)', color: 'var(--color-primary)', fontWeight: 'bold', fontSize: '0.95rem' }}>
                    Total Liquidación (con IVA): ${formatCurrency(fullGrandTotal)}
                  </div>
                </div>

                <div className="form-group" style={{ margin: 0 }}>
                  <label className="form-label">Identificador / Nombre del Corte *</label>
                  <input
                    type="text"
                    className="form-input"
                    value={freezeTitle}
                    onChange={(e) => setFreezeTitle(e.target.value)}
                    placeholder="Ej. Corte Primera Quincena Agosto 2026"
                    required
                    autoFocus={typeof window !== 'undefined' && window.innerWidth > 768}
                  />
                </div>

                <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                  🔒 El corte se guardará en modo bloqueado por seguridad. Podrás desbloquearlo en cualquier momento si necesitas ajustar lecturas o fechas.
                </div>
              </form>
            </div>

            <div
              className="modal-shell-footer"
              style={{
                display: 'flex',
                justifyContent: 'flex-end',
                alignItems: 'center',
                gap: '0.65rem',
                flexWrap: 'wrap',
                padding: '0.85rem 1.25rem',
                borderTop: '1px solid var(--color-border)',
                backgroundColor: 'var(--color-surface)'
              }}
            >
              <button type="button" className="btn btn-outline" onClick={() => setFreezeModalOpen(false)} disabled={isSavingCut}>
                Cancelar
              </button>
              <button type="submit" form="freeze-cut-form" className="btn btn-primary" disabled={isSavingCut}>
                {isSavingCut ? <RefreshCw size={16} className="spin" /> : <Save size={16} />}
                <span>{isSavingCut ? 'Guardando...' : 'Confirmar y Congelar'}</span>
              </button>
            </div>
          </div>
        </div>
      )}



      {/* =========================================================================
          MODAL: DESGLOSE DE MOVIMIENTOS VINCULADOS (DOBLE CLIC EN ENTRADA / SALIDA)
          ========================================================================= */}
      {movementModalData && (
        <div
          className="modal-overlay"
          style={{ zIndex: 1100 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setMovementModalParams(null);
          }}
        >
          <div
            className="modal-content large modal-shell-flex"
            role="dialog"
            aria-modal="true"
            aria-labelledby="linked-movements-modal-title"
            style={{ maxWidth: '980px', width: '95%' }}
          >
            <div
              className="modal-shell-header"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '0.75rem',
                borderBottom: '1px solid var(--color-border)',
                padding: '0.95rem 1.25rem',
                backgroundColor: 'var(--color-surface)'
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                  <span className={`badge ${movementModalData.type === 'in' ? 'badge-success' : 'badge-danger'}`} style={{ fontSize: '0.8rem', padding: '0.25rem 0.7rem', fontWeight: 'bold' }}>
                    {movementModalData.type === 'in' ? '📥 ENTRADAS VINCULADAS' : '📤 SALIDAS VINCULADAS'}
                  </span>
                  <h2 id="linked-movements-modal-title" style={{ fontSize: '1.15rem', fontWeight: 'bold', color: 'var(--color-text)', margin: 0 }}>
                    {movementModalData.dateTitle}
                  </h2>
                </div>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', margin: '0.25rem 0 0 0' }}>
                  {movementModalData.category === 'congelados'
                    ? `Almacenamiento Producto Congelado (-18°C) · Tarifa: $${formatPrice(ratePounds)} / libra / día`
                    : `Almacenamiento Productos Preparados · Tarifa: $${formatPrice(rateBaskets)} / cesta / día`}
                </p>
              </div>
              <button 
                type="button" 
                className="btn btn-ghost" 
                onClick={() => setMovementModalParams(null)}
                style={{ padding: '0.4rem', borderRadius: '50%', flexShrink: 0 }}
                title="Cerrar ventana"
                aria-label="Cerrar ventana"
              >
                <X size={20} />
              </button>
            </div>

            <div className="modal-scroll-body">
              {/* KPI Cards de Resumen */}
              <div className="modal-kpi-grid" style={{ padding: '0.85rem 1.25rem', backgroundColor: 'var(--color-bg)', borderBottom: '1px solid var(--color-border-subtle)' }}>
                <div className="card" style={{ padding: '0.7rem 0.95rem', backgroundColor: 'var(--color-surface)', borderLeft: `4px solid ${movementModalData.type === 'in' ? 'var(--color-success)' : 'var(--color-danger)'}` }}>
                  <span style={{ fontSize: '0.7rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', fontWeight: 600, letterSpacing: '0.04em' }}>
                    Sumatoria en Cuadro
                  </span>
                  <div style={{ fontSize: '1.25rem', fontWeight: 800, color: movementModalData.type === 'in' ? 'var(--color-success)' : 'var(--color-danger)', marginTop: '0.15rem' }}>
                    {movementModalData.expectedTotal.toLocaleString('en-US')} {movementModalData.category === 'congelados' ? 'Lbs' : 'Cst'}
                  </div>
                </div>

                <div className="card" style={{ padding: '0.7rem 0.95rem', backgroundColor: 'var(--color-surface)', borderLeft: '4px solid var(--color-primary)' }}>
                  <span style={{ fontSize: '0.7rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', fontWeight: 600, letterSpacing: '0.04em' }}>
                    Documentos / Registros
                  </span>
                  <div style={{ fontSize: '1.25rem', fontWeight: 800, color: 'var(--color-primary)', marginTop: '0.15rem' }}>
                    {movementModalData.movementCount} {movementModalData.movementCount === 1 ? 'movimiento' : 'movimientos'}
                  </div>
                </div>

                <div className="card" style={{ padding: '0.7rem 0.95rem', backgroundColor: 'var(--color-surface)', borderLeft: '4px solid var(--color-border)' }}>
                  <span style={{ fontSize: '0.7rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', fontWeight: 600, letterSpacing: '0.04em' }}>
                    Productos / Lotes
                  </span>
                  <div style={{ fontSize: '1.25rem', fontWeight: 800, color: 'var(--color-text)', marginTop: '0.15rem' }}>
                    {movementModalData.items.length} {movementModalData.items.length === 1 ? 'línea' : 'líneas'}
                  </div>
                </div>
              </div>

              {/* Buscador dentro del Modal */}
              {movementModalData.items.length > 0 && (
                <div style={{ padding: '0.75rem 1.25rem', borderBottom: '1px solid var(--color-border-subtle)', backgroundColor: 'var(--color-card)' }}>
                  <div style={{ position: 'relative' }}>
                    <Search size={15} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-muted)' }} />
                    <input
                      type="text"
                      className="form-input"
                      placeholder="Filtrar por producto, SKU, # Documento, cliente o motivo..."
                      value={movementSearch}
                      onChange={(e) => setMovementSearch(e.target.value)}
                      style={{ paddingLeft: '2.2rem', marginBottom: 0, fontSize: '0.85rem' }}
                    />
                  </div>
                </div>
              )}

              {/* Tabla Detallada de Movimientos */}
              {movementModalData.items.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '2.5rem 1.25rem', backgroundColor: 'var(--color-bg)' }}>
                  <Layers size={36} style={{ color: 'var(--color-text-muted)', margin: '0 auto 0.5rem', opacity: 0.4 }} />
                  <p style={{ fontWeight: '600', color: 'var(--color-text)', marginBottom: '0.25rem' }}>No se encontraron movimientos registrados en vivo</p>
                  <p style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', maxWidth: '480px', margin: '0 auto' }}>
                    {movementModalData.expectedTotal > 0 
                      ? 'Esta cifra proviene de una edición manual directa o de un balance archivado en el corte.'
                      : 'No hubo movimientos registrados en esta fecha.'}
                  </p>
                </div>
              ) : filteredMovementItems.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '2rem 1.25rem', color: 'var(--color-text-muted)' }}>
                  No se encontraron ítems que coincidan con "{movementSearch}".
                </div>
              ) : (
                <>
                  <div className="show-on-mobile" style={{ padding: '0.4rem 0.9rem', fontSize: '0.72rem', color: 'var(--color-text-muted)', backgroundColor: 'var(--color-surface)', borderBottom: '1px solid var(--color-border-subtle)' }}>
                    Desliza horizontalmente la tabla para ver documentos, lotes, cliente y acciones ↔
                  </div>
                  <div className="table-container table-scroll-both" style={{ margin: 0, border: 'none', borderRadius: 0, boxShadow: 'none' }}>
                    <table style={{ width: '100%', minWidth: '880px' }}>
                    <thead>
                      <tr style={{ backgroundColor: 'var(--color-bg)' }}>
                        <th style={{ width: '110px' }}># DOC / REF</th>
                        <th style={{ width: '70px' }}>HORA</th>
                        <th>PRODUCTO / DESCRIPCIÓN</th>
                        <th style={{ width: '105px' }}>CATEGORÍA</th>
                        <th style={{ textAlign: 'right', width: '90px' }}>UNIDADES</th>
                        <th style={{ textAlign: 'right', width: '115px' }}>
                          {movementModalData.category === 'congelados' ? 'LIBRAS (LB)' : 'CESTAS (CST)'}
                        </th>
                        <th>CLIENTE / DESTINO</th>
                        <th>MOTIVO</th>
                        <th style={{ width: '100px' }}>OPERADOR</th>
                        <th style={{ width: '85px', textAlign: 'center' }}>ACCIONES</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredMovementItems.map((it, idx) => (
                        <tr key={idx}>
                          <td style={{ fontWeight: '600', whiteSpace: 'nowrap' }}>
                            <span className="badge badge-gray" style={{ fontSize: '0.75rem', fontFamily: 'monospace' }}>
                              {it.ref}
                            </span>
                          </td>
                          <td style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', whiteSpace: 'nowrap' }}>
                            {it.time || '-'}
                          </td>
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                              <div>
                                <div style={{ fontWeight: '600', color: 'var(--color-text)' }}>{it.productName}</div>
                                {it.sku && it.sku !== '-' && (
                                  <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)', fontFamily: 'monospace' }}>SKU: {it.sku}</div>
                                )}
                              </div>
                              {allowEditMovement && (
                                <button
                                  type="button"
                                  className="btn btn-ghost"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleEditMovementById(it.movementId);
                                  }}
                                  style={{ padding: '0.3rem', borderRadius: '4px', color: 'var(--color-primary)', flexShrink: 0 }}
                                  title="Editar movimiento vinculado"
                                >
                                  <Pencil size={14} />
                                </button>
                              )}
                            </div>
                          </td>
                          <td>
                            <span className="badge badge-outline" style={{ fontSize: '0.7rem' }}>
                              {it.category}
                            </span>
                          </td>
                          <td style={{ textAlign: 'right', fontWeight: '500' }}>
                            {it.quantity.toLocaleString('en-US')}
                          </td>
                          <td style={{ textAlign: 'right', fontWeight: 'bold', color: movementModalData.type === 'in' ? 'var(--color-success)' : 'var(--color-danger)' }}>
                            {(movementModalData.category === 'congelados' ? it.qtyPounds : it.qtyBaskets).toLocaleString('en-US')}
                          </td>
                          <td style={{ fontSize: '0.825rem' }}>
                            {it.client}
                          </td>
                          <td style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                            {it.reason}
                          </td>
                          <td style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                            {it.user}
                          </td>
                          <td style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                            {allowEditMovement && (
                              <button
                                type="button"
                                className="btn btn-outline"
                                onClick={() => handleEditMovementById(it.movementId)}
                                style={{ 
                                  padding: '0.25rem 0.5rem', 
                                  fontSize: '0.75rem', 
                                  display: 'inline-flex', 
                                  alignItems: 'center', 
                                  gap: '0.3rem',
                                  borderRadius: 'var(--radius)'
                                }}
                                title="Editar este movimiento vinculado"
                              >
                                <Pencil size={13} />
                                <span>Editar</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr style={{ backgroundColor: 'var(--color-surface)', fontWeight: 'bold' }}>
                        <td colSpan={4}>Total de Movimientos Mostrados</td>
                        <td style={{ textAlign: 'right' }}>
                          {filteredMovementItems.reduce((acc, it) => acc + it.quantity, 0).toLocaleString('en-US')}
                        </td>
                        <td style={{ textAlign: 'right', color: movementModalData.type === 'in' ? 'var(--color-success)' : 'var(--color-danger)' }}>
                          {filteredMovementItems.reduce((acc, it) => acc + (movementModalData.category === 'congelados' ? it.qtyPounds : it.qtyBaskets), 0).toLocaleString('en-US')}
                        </td>
                        <td colSpan={4}></td>
                      </tr>
                    </tfoot>
                    </table>
                  </div>
                </>
              )}
            </div>

            {/* Footer del Modal */}
            <div
              className="modal-shell-footer"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '0.75rem',
                flexWrap: 'wrap',
                borderTop: '1px solid var(--color-border)',
                padding: '0.85rem 1.25rem',
                backgroundColor: 'var(--color-surface)'
              }}
            >
              <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                💡 Puedes hacer <strong>doble clic</strong> o clic en el ícono 👁️ sobre cualquier celda de Entrada o Salida para abrir este detalle.
              </div>
              <button 
                type="button" 
                className="btn btn-outline" 
                onClick={() => setMovementModalParams(null)}
              >
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          MODAL: EDITAR MOVIMIENTO VINCULADO (LAPICITO EN EL VISOR)
          ========================================================================= */}
      {editingMovement && (
        <div
          className="modal-overlay"
          style={{ zIndex: 1300 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditingMovement(null);
          }}
        >
          <div 
            className="modal-content large modal-shell-flex"
            role="dialog"
            aria-modal="true"
            aria-label="Editar movimiento vinculado" 
            style={{ 
              maxWidth: '1050px', 
              width: '95%', 
              backgroundColor: 'var(--color-bg)'
            }}
          >
            <div className="modal-scroll-body" style={{ padding: '1.25rem 1.5rem' }}>
              <MovementForm
                initialData={editingMovement}
                onCancel={() => setEditingMovement(null)}
              />
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          MODAL: FACTURACIÓN ELECTRÓNICA SIPE (DTE-03 INVERSIONES LIL)
          ========================================================================= */}
      <SipeBillingModal
        isOpen={billingModalOpen}
        onClose={() => setBillingModalOpen(false)}
        cutType="daily_cut"
        cutData={billingCutData}
        onBillingSuccess={(updatedCut) => {
          setActiveCut(prev => prev ? ({ ...prev, ...updatedCut }) : prev);
          fetchDailyCuts().then(cuts => {
            if (Array.isArray(cuts)) setCutsList(cuts);
          });
        }}
      />

      <SendDocumentEmailModal
        isOpen={emailModalOpen}
        onClose={() => setEmailModalOpen(false)}
        title="Enviar Corte Diario por Correo"
        entityType="daily_cut"
        entityId={activeCut?.id || null}
        defaultSubject={emailSubject}
        defaultBody={emailBody}
        attachmentOptions={emailAttachmentOptions}
        documentTableHtml={emailDocumentTableHtml}
        templateVariables={emailTemplateVariables}
      />
    </div>
  );
};

export default Summary2;
