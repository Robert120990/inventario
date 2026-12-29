import React, { useMemo, useState, useEffect, useRef } from 'react';
import { 
  Download, FileOutput, ShieldCheck, FileSpreadsheet, Snowflake, 
  Lock, Unlock, History, RotateCcw, RefreshCw, Check, Trash2, Search, X, CheckCircle2, AlertCircle, Receipt, Mail, ClipboardCopy
} from 'lucide-react';
import { useInventory } from '../../context/InventoryContext';
import { exportCorteSeguro, exportCorteSeguroPDF } from '../../utils/exportManager';
import { formatCurrency, formatDate, formatPrice, round2 } from '../../utils/formatUtils';
import { CONTRACT_INFO } from '../../utils/contractRates';
import { toast } from 'react-hot-toast';
import { DatePicker, getLocalDateStr } from '../Common/DatePicker';
import { normalizeDateOnly, addDaysToDateStr } from '../../utils/dailyCutDateUtils';
import SipeBillingModal from '../Billing/SipeBillingModal';
import SendDocumentEmailModal from '../Email/SendDocumentEmailModal';
import { buildSummaryTableHtml, copyRichTableToClipboard } from '../../utils/emailHtmlUtils';
import { buildInsuranceCutEmailTables } from '../../utils/emailSystemDataBuilders';
import { confirmAction } from '../Common/ConfirmDialog';

const InsuranceReport = () => {
  const { 
    products, 
    movements, 
    categoryUnits, 
    contractRates,
    canExport,
    canView,
    canCreate,
    canEdit,
    canDelete,
    fetchInsuranceCuts,
    fetchInsuranceCutById,
    createInsuranceCut,
    updateInsuranceCut,
    setInsuranceCutLockStatus,
    deleteInsuranceCut
  } = useInventory();

  const allowExport = canExport('insurance');
  const canSendEmail = Boolean((canView && canView('email')) || (canCreate && canCreate('email')) || (canEdit && canEdit('email')));
  const allowCreateCut = Boolean((canCreate && canCreate('insurance')) || (canEdit && canEdit('insurance')));
  const allowEditCut = Boolean(canEdit && canEdit('insurance'));
  const allowDeleteCut = canDelete ? canDelete('insurance') : false;

  const ivaRate = Number(contractRates?.ivaRate ?? CONTRACT_INFO.ivaRate ?? 0.13);
  const ivaPercent = Math.round(ivaRate * 100);
  const defaultInsuranceRate = Number(contractRates?.insuranceRate ?? CONTRACT_INFO.insuranceRate ?? 0.10);

  // Fechas del período: Fecha Inicio e Inicio del próximo corte
  const [startDate, setStartDate] = useState(() => {
    const d = new Date();
    d.setDate(1);
    return getLocalDateStr(d);
  });
  const [cutoffDate, setCutoffDate] = useState(() => getLocalDateStr(new Date()));
  const [premiumRate, setPremiumRate] = useState(defaultInsuranceRate);
  const [customerName, setCustomerName] = useState('AVICOLA SALVADOREÑA S.A. DE C.V.');
  const [warehouseName, setWarehouseName] = useState('ALMACENADORA LIL');

  // Estados de Corte Congelado
  const [activeCut, setActiveCut] = useState(null); // null = Modo en Vivo, Objeto = Corte Congelado
  const [isLocked, setIsLocked] = useState(true); // Bloqueo de edición
  const [customRows, setCustomRows] = useState(null);

  // Estados de Modales e Historial
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [emailModalOpen, setEmailModalOpen] = useState(false);
  const [cutsList, setCutsList] = useState([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historySearch, setHistorySearch] = useState('');

  const [freezeModalOpen, setFreezeModalOpen] = useState(false);
  const [billingModalOpen, setBillingModalOpen] = useState(false);
  const [freezeTitle, setFreezeTitle] = useState('');
  const [isSavingCut, setIsSavingCut] = useState(false);
  const [saveStatus, setSaveStatus] = useState(null); // 'saving' | 'saved' | null

  const autoSaveTimerRef = useRef(null);
  const saveStatusTimerRef = useRef(null);
  const activeCutRef = useRef(null);
  const isLockedRef = useRef(true);
  const latestStateRef = useRef({
    reportRows: [],
    customRows: null,
    startDate: '',
    cutoffDate: '',
    customerName: '',
    warehouseName: '',
    premiumRate: defaultInsuranceRate
  });

  useEffect(() => {
    activeCutRef.current = activeCut;
  }, [activeCut]);

  useEffect(() => {
    isLockedRef.current = isLocked;
  }, [isLocked]);

  useEffect(() => {
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      if (saveStatusTimerRef.current) {
        clearTimeout(saveStatusTimerRef.current);
        saveStatusTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!historyModalOpen && !freezeModalOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (historyModalOpen) setHistoryModalOpen(false);
        if (freezeModalOpen && !isSavingCut) setFreezeModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [historyModalOpen, freezeModalOpen, isSavingCut]);

  const applyNextInsurancePeriod = (cuts) => {
    const todayStr = getLocalDateStr(new Date());
    if (!Array.isArray(cuts) || cuts.length === 0) {
      const d = new Date();
      d.setDate(1);
      setStartDate(getLocalDateStr(d));
      setCutoffDate(todayStr);
      return;
    }
    const sortedEndDates = cuts
      .map(c => normalizeDateOnly(c.cutoffDate))
      .filter(Boolean)
      .sort((a, b) => b.localeCompare(a));
    if (sortedEndDates.length > 0) {
      const nextDayStr = addDaysToDateStr(sortedEndDates[0], 1);
      setStartDate(nextDayStr);
      setCutoffDate(nextDayStr > todayStr ? nextDayStr : todayStr);
    }
  };

  // Al cargar la página, leer el corte de seguro más reciente y fijar fecha de inicio al día siguiente
  useEffect(() => {
    let cancelled = false;
    fetchInsuranceCuts().then(cuts => {
      if (cancelled || !Array.isArray(cuts)) return;
      setCutsList(cuts);
      if (!activeCutRef.current) {
        applyNextInsurancePeriod(cuts);
      }
    });
    return () => { cancelled = true; };
  }, [fetchInsuranceCuts]);

  // Cálculo puro de existencias y valoración a una fecha de corte (soporta libras, cestas y unidades)
  const computeLiveInsuranceRows = (targetCutoffDate, targetRate) => {
    if (!targetCutoffDate) return [];

    const normalizedCutoff = String(targetCutoffDate || '').split('T')[0];
    if (!normalizedCutoff) return [];

    const deltasByProduct = new Map();
    movements.forEach(movement => {
      const movDateStr = String(movement.date || '').split('T')[0];
      if (!movDateStr || movDateStr <= normalizedCutoff) return;

      const direction = movement.type === 'in' ? -1 : 1;
      (movement.items || []).forEach(item => {
        if (item.productId === undefined || item.productId === null) return;
        const key = String(item.productId);
        let acc = deltasByProduct.get(key);
        if (!acc) {
          acc = { units: 0, pounds: 0, baskets: 0 };
          deltasByProduct.set(key, acc);
        }
        acc.units += Number(item.qtyUnits || 0) * direction;
        acc.pounds += Number(item.qtyPounds || 0) * direction;
        acc.baskets += Number(item.qtyBaskets || 0) * direction;
      });
    });

    const effectiveRatePct = Number(targetRate || 0) / 100;

    return products.map(product => {
      const delta = deltasByProduct.get(String(product.id));
      const units = Number(product.stockUnits || 0) + (delta ? delta.units : 0);
      const pounds = Number(product.stockPounds || 0) + (delta ? delta.pounds : 0);
      const baskets = Number(product.stockBaskets || 0) + (delta ? delta.baskets : 0);

      const configuredMetric = categoryUnits[product.category];
      const valuationMetric =
        configuredMetric === 'baskets'
          ? 'baskets'
          : configuredMetric === 'units'
            ? 'units'
            : 'pounds';
      const rate = Number(product.price || 0);
      const valuationQty =
        valuationMetric === 'baskets'
          ? baskets
          : valuationMetric === 'units'
            ? units
            : pounds;
      const insuredValue = round2(valuationQty * rate);
      const premium = Number((insuredValue * effectiveRatePct).toFixed(4));

      return {
        id: product.id,
        code: product.sku,
        material: product.description,
        units,
        pounds,
        baskets,
        valuationMetric,
        unitRate: valuationMetric === 'units' ? rate : null,
        poundRate: valuationMetric === 'pounds' ? rate : null,
        basketRate: valuationMetric === 'baskets' ? rate : null,
        insuredValue,
        premium
      };
    })
      .filter(row => {
        const rate = row.valuationMetric === 'units'
          ? row.unitRate
          : (row.poundRate ?? row.basketRate);
        const valuationQty =
          row.valuationMetric === 'baskets'
            ? row.baskets
            : row.valuationMetric === 'units'
              ? row.units
              : row.pounds;
        return Number(rate || 0) > 0 && valuationQty > 0;
      })
      .sort((a, b) => String(a.code).localeCompare(String(b.code)));
  };

  // Cálculo en vivo de existencias y valoración a la fecha de corte
  const liveRows = useMemo(
    () => computeLiveInsuranceRows(cutoffDate, premiumRate),
    [products, movements, categoryUnits, cutoffDate, premiumRate]
  );

  // Filas activas: Si hay un corte cargado y tiene datos personalizados/editados, usamos esos
  const reportRows = useMemo(() => {
    if (activeCut && customRows) {
      return customRows;
    }
    return liveRows;
  }, [activeCut, customRows, liveRows]);

  useEffect(() => {
    latestStateRef.current = {
      reportRows,
      customRows,
      startDate,
      cutoffDate,
      customerName,
      warehouseName,
      premiumRate
    };
  }, [reportRows, customRows, startDate, cutoffDate, customerName, warehouseName, premiumRate]);

  const totalUnits = reportRows.reduce((total, row) => total + Number(row.units || 0), 0);
  const totalInsuredValue = round2(
    reportRows.reduce((total, row) => total + Number(row.insuredValue || 0), 0)
  );
  const totalPremium = round2(
    reportRows.reduce((total, row) => total + Number(row.premium || 0), 0)
  );
  const totalIva = round2(totalPremium * ivaRate);
  const totalWithIva = round2(totalPremium + totalIva);
  const totalPounds = reportRows.reduce((total, row) => total + Number(row.pounds || 0), 0);
  const totalBaskets = reportRows.reduce((total, row) => total + Number(row.baskets || 0), 0);

  const billingCutData = useMemo(() => {
    if (!activeCut) return null;
    const totalsObj = {
      ...(activeCut.totalsData || activeCut.totals || {}),
      totalUnits,
      totalPounds,
      totalBaskets,
      totalInsuredValue,
      totalPremium,
      totalIva,
      totalWithIva
    };
    return {
      ...activeCut,
      startDate,
      cutoffDate,
      customerName,
      warehouseName,
      premiumRate,
      rowsData: customRows || activeCut.rowsData,
      totals: totalsObj,
      totalsData: totalsObj
    };
  }, [
    activeCut,
    startDate,
    cutoffDate,
    customerName,
    warehouseName,
    premiumRate,
    customRows,
    totalUnits,
    totalPounds,
    totalBaskets,
    totalInsuredValue,
    totalPremium,
    totalIva,
    totalWithIva
  ]);

  const periodLabel = useMemo(() => {
    if (!cutoffDate) return '';
    const cleanCutoff = String(cutoffDate || '').split('T')[0];
    return new Date(`${cleanCutoff}T12:00:00`).toLocaleDateString('es-SV', {
      month: 'long',
      year: 'numeric'
    });
  }, [cutoffDate]);

  // Autoguardado debounced cuando el corte está desbloqueado
  const triggerAutoSave = (updatedRows = null, newStartDate = null, newCutoffDate = null, newCustomer = null, newWarehouse = null, newRate = null) => {
    if (!activeCut || isLocked || isLockedRef.current) return;

    if (updatedRows) {
      latestStateRef.current.customRows = updatedRows;
      latestStateRef.current.reportRows = updatedRows;
    }
    if (newStartDate !== null) latestStateRef.current.startDate = newStartDate;
    if (newCutoffDate !== null) latestStateRef.current.cutoffDate = newCutoffDate;
    if (newCustomer !== null) latestStateRef.current.customerName = newCustomer;
    if (newWarehouse !== null) latestStateRef.current.warehouseName = newWarehouse;
    if (newRate !== null) latestStateRef.current.premiumRate = newRate;

    setSaveStatus('saving');
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);

    autoSaveTimerRef.current = setTimeout(async () => {
      autoSaveTimerRef.current = null;
      if (isLockedRef.current) {
        setSaveStatus(null);
        return;
      }
      const currentCut = activeCutRef.current;
      if (!currentCut) return;

      const stateSnap = latestStateRef.current;
      const rowsPayload = stateSnap.customRows || stateSnap.reportRows;
      const effectiveStart = stateSnap.startDate;
      const effectiveCutoff = stateSnap.cutoffDate;
      const effectiveCustomer = stateSnap.customerName;
      const effectiveWarehouse = stateSnap.warehouseName;
      const effectiveRate = stateSnap.premiumRate;

      const calcUnits = rowsPayload.reduce((acc, r) => acc + (Number(r.units) || 0), 0);
      const calcInsured = round2(rowsPayload.reduce((acc, r) => acc + (Number(r.insuredValue) || 0), 0));
      const calcPremium = round2(rowsPayload.reduce((acc, r) => acc + (Number(r.premium) || 0), 0));
      const calcIva = round2(calcPremium * ivaRate);
      const calcTotalWithIva = round2(calcPremium + calcIva);
      const calcPounds = rowsPayload.reduce((acc, r) => acc + (Number(r.pounds) || 0), 0);
      const calcBaskets = rowsPayload.reduce((acc, r) => acc + (Number(r.baskets) || 0), 0);

      const totalsPayload = {
        totalUnits: calcUnits,
        totalPounds: calcPounds,
        totalBaskets: calcBaskets,
        totalInsuredValue: calcInsured,
        totalPremium: calcPremium,
        totalIva: calcIva,
        totalWithIva: calcTotalWithIva
      };

      const res = await updateInsuranceCut(currentCut.id, {
        startDate: effectiveStart,
        cutoffDate: effectiveCutoff,
        customerName: effectiveCustomer,
        warehouseName: effectiveWarehouse,
        premiumRate: effectiveRate,
        rowsData: rowsPayload,
        totalsData: totalsPayload
      });

      if (res.success) {
        setSaveStatus('saved');
        setActiveCut(prev => (prev && String(prev.id) === String(currentCut.id)) ? ({
          ...prev,
          startDate: effectiveStart,
          cutoffDate: effectiveCutoff,
          customerName: effectiveCustomer,
          warehouseName: effectiveWarehouse,
          premiumRate: effectiveRate,
          rowsData: rowsPayload,
          totalsData: totalsPayload
        }) : prev);
        fetchInsuranceCuts().then(cuts => setCutsList(Array.isArray(cuts) ? cuts : []));
        if (saveStatusTimerRef.current) clearTimeout(saveStatusTimerRef.current);
        saveStatusTimerRef.current = setTimeout(() => {
          saveStatusTimerRef.current = null;
          setSaveStatus(null);
        }, 3000);
      } else {
        setSaveStatus(null);
        toast.error('Error al autoguardar cambios en el corte de seguro');
      }
    }, 600);
  };

  // Edición en línea de celdas en el reporte cuando está desbloqueado
  const handleCellEdit = (index, field, rawValue) => {
    if (isLocked && activeCut) {
      toast('Desbloquea el corte para poder editar las cantidades o tarifas.', { icon: '🔒' });
      return;
    }

    const numVal = rawValue === '' ? 0 : Number(rawValue);
    const newRows = [...reportRows];
    const row = { ...newRows[index] };
    row[field] = numVal;

    // Recalcular valor asegurado y prima (4 decimales por fila para no truncar ítems < $5)
    const rate = row.valuationMetric === 'baskets'
      ? (field === 'basketRate' ? numVal : (row.basketRate || 0))
      : row.valuationMetric === 'units'
        ? (field === 'unitRate' ? numVal : (row.unitRate || 0))
        : (field === 'poundRate' ? numVal : (row.poundRate || 0));

    const qty = row.valuationMetric === 'baskets'
      ? (field === 'baskets' ? numVal : (row.baskets || 0))
      : row.valuationMetric === 'units'
        ? (field === 'units' ? numVal : (row.units || 0))
        : (field === 'pounds' ? numVal : (row.pounds || 0));

    row.insuredValue = round2(qty * rate);
    row.premium = Number((row.insuredValue * (Number(premiumRate || 0) / 100)).toFixed(4));

    newRows[index] = row;
    setCustomRows(newRows);
    triggerAutoSave(newRows);
  };

  // Manejadores de cambios de cabecera
  const handleStartDateChange = (newStart) => {
    if (activeCut && isLocked) return;
    setStartDate(newStart);
    if (cutoffDate && newStart && newStart > cutoffDate) {
      setCutoffDate(newStart);
      if (activeCut && !isLocked) {
        triggerAutoSave(null, newStart, newStart);
      }
      return;
    }
    if (activeCut && !isLocked) {
      triggerAutoSave(null, newStart, null);
    }
  };

  const handleCutoffDateChange = async (newCutoff) => {
    if (activeCut && isLocked) return;
    setCutoffDate(newCutoff);
    let adjustedStart = null;
    if (startDate && newCutoff && newCutoff < startDate) {
      setStartDate(newCutoff);
      adjustedStart = newCutoff;
    }
    if (activeCut && !isLocked) {
      const shouldRecalculate = await confirmAction({
        title: 'Recalcular existencias a la nueva fecha de corte',
        message: `Cambiaste la fecha de corte a ${formatDate(newCutoff)}. ¿Deseas recalcular automáticamente las existencias y valores asegurados desde los movimientos en vivo a esa fecha?`,
        confirmLabel: 'Recalcular desde movimientos',
        cancelLabel: 'Conservar filas actuales',
        variant: 'primary'
      });
      if (shouldRecalculate) {
        const recalculatedRows = computeLiveInsuranceRows(newCutoff, premiumRate);
        setCustomRows(recalculatedRows);
        triggerAutoSave(recalculatedRows, adjustedStart, newCutoff);
        toast.success('Corte recalculado con las existencias a la nueva fecha de corte.');
      } else {
        triggerAutoSave(null, adjustedStart, newCutoff);
      }
    }
  };

  const handleCustomerChange = (val) => {
    if (activeCut && isLocked) return;
    setCustomerName(val);
    if (activeCut && !isLocked) {
      triggerAutoSave(null, null, null, val);
    }
  };

  const handleWarehouseChange = (val) => {
    if (activeCut && isLocked) return;
    setWarehouseName(val);
    if (activeCut && !isLocked) {
      triggerAutoSave(null, null, null, null, val);
    }
  };

  const handlePremiumRateChange = (val) => {
    if (activeCut && isLocked) return;
    const num = Number(val);
    setPremiumRate(num);

    // Recalcular primas con la nueva tasa preservando 4 decimales por fila
    const updated = reportRows.map(r => ({
      ...r,
      premium: Number((Number(r.insuredValue || 0) * (num / 100)).toFixed(4))
    }));
    setCustomRows(updated);

    if (activeCut && !isLocked) {
      triggerAutoSave(updated, null, null, null, null, num);
    }
  };

  // Abrir Modal para Congelar Período
  const handleOpenFreezeModal = () => {
    if (!allowCreateCut) {
      toast.error('No tienes permiso para congelar cortes de seguro.');
      return;
    }
    setFreezeTitle(`Corte de Seguro al ${formatDate(cutoffDate)}`);
    setFreezeModalOpen(true);
  };

  // Guardar y congelar el corte de seguro
  const handleSaveFreezeCut = async (e) => {
    if (e) e.preventDefault();
    if (!allowCreateCut) {
      toast.error('No tienes permiso para congelar cortes de seguro.');
      return;
    }
    if (!freezeTitle.trim()) {
      toast.error('Ingresa un título para identificar el corte.');
      return;
    }

    setIsSavingCut(true);
    try {
      const totalsPayload = {
        totalUnits,
        totalPounds,
        totalBaskets,
        totalInsuredValue,
        totalPremium,
        totalIva,
        totalWithIva
      };

      const res = await createInsuranceCut({
        title: freezeTitle.trim(),
        customerName,
        warehouseName,
        startDate,
        cutoffDate,
        premiumRate,
        isLocked: 1,
        rowsData: reportRows,
        totalsData: totalsPayload
      });

      if (res.success) {
        toast.success('¡Corte de seguro congelado y guardado con éxito!');
        setFreezeModalOpen(false);
        const cuts = await fetchInsuranceCuts();
        if (Array.isArray(cuts)) setCutsList(cuts);

        // Cargar el corte como corte activo
        const fullCut = await fetchInsuranceCutById(res.id);
        if (fullCut) {
          setActiveCut(fullCut);
          setCustomRows(fullCut.rowsData);
          setIsLocked(true);
        }
      } else {
        toast.error(res.message || 'No se pudo guardar el corte.');
      }
    } catch (err) {
      console.error(err);
      toast.error('Error al congelar el corte: ' + err.message);
    } finally {
      setIsSavingCut(false);
    }
  };

  // Alternar Bloqueo / Desbloqueo del corte activo mediante /lock-status (exige conexión online + auditoría)
  const handleToggleLock = async () => {
    if (!activeCut) return;
    if (!allowEditCut) {
      toast.error('No tienes permiso para bloquear o desbloquear cortes de seguro.');
      return;
    }

    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
      setSaveStatus(null);
    }

    const prevLockState = isLocked;
    const nextLocked = !prevLockState;

    try {
      // Desbloquear: requiere conexión online directa vía /lock-status
      if (!nextLocked) {
        const unlockRes = await setInsuranceCutLockStatus(activeCut.id, false);
        if (unlockRes.success) {
          setIsLocked(false);
          setActiveCut(prev => prev ? ({ ...prev, isLocked: false }) : prev);
          fetchInsuranceCuts().then(cuts => {
            if (Array.isArray(cuts)) setCutsList(cuts);
          });
          toast('Corte desbloqueado. Ahora puedes editar valores y tarifas.', { icon: '🔓' });
        } else {
          toast.error(unlockRes.message || 'No se pudo desbloquear el corte de seguro.');
        }
        return;
      }

      // Bloquear: guardar cambios primero y solo si tiene éxito bloquear vía /lock-status
      const stateSnap = latestStateRef.current;
      const rowsPayload = stateSnap.customRows || stateSnap.reportRows || reportRows;
      const calcUnits = rowsPayload.reduce((acc, r) => acc + Number(r.units || 0), 0);
      const calcPounds = rowsPayload.reduce((acc, r) => acc + Number(r.pounds || 0), 0);
      const calcBaskets = rowsPayload.reduce((acc, r) => acc + Number(r.baskets || 0), 0);
      const calcInsured = round2(rowsPayload.reduce((acc, r) => acc + Number(r.insuredValue || 0), 0));
      const calcPremium = round2(rowsPayload.reduce((acc, r) => acc + Number(r.premium || 0), 0));
      const calcIva = round2(calcPremium * ivaRate);
      const calcTotalWithIva = round2(calcPremium + calcIva);

      const totalsPayload = {
        totalUnits: calcUnits,
        totalPounds: calcPounds,
        totalBaskets: calcBaskets,
        totalInsuredValue: calcInsured,
        totalPremium: calcPremium,
        totalIva: calcIva,
        totalWithIva: calcTotalWithIva
      };

      const saveRes = await updateInsuranceCut(activeCut.id, {
        title: activeCut.title,
        startDate: stateSnap.startDate || startDate,
        cutoffDate: stateSnap.cutoffDate || cutoffDate,
        customerName: stateSnap.customerName || customerName,
        warehouseName: stateSnap.warehouseName || warehouseName,
        premiumRate: stateSnap.premiumRate ?? premiumRate,
        rowsData: rowsPayload,
        totalsData: totalsPayload
      });

      if (!saveRes.success) {
        toast.error(saveRes.message || 'No se pudieron guardar los cambios antes de bloquear el corte.');
        return;
      }

      if (saveRes.offlineQueued) {
        toast.error('Los cambios se guardaron offline, pero bloquear un corte de seguro requiere conexión activa.');
        return;
      }

      const lockRes = await setInsuranceCutLockStatus(activeCut.id, true);
      if (lockRes.success) {
        setIsLocked(true);
        setActiveCut(prev => prev ? ({
          ...prev,
          isLocked: true,
          startDate: stateSnap.startDate || startDate,
          cutoffDate: stateSnap.cutoffDate || cutoffDate,
          customerName: stateSnap.customerName || customerName,
          warehouseName: stateSnap.warehouseName || warehouseName,
          premiumRate: stateSnap.premiumRate ?? premiumRate,
          rowsData: rowsPayload,
          totalsData: totalsPayload
        }) : prev);

        fetchInsuranceCuts().then(cuts => {
          if (Array.isArray(cuts)) setCutsList(cuts);
        });

        toast.success('Corte de seguro cerrado y bloqueado.');
      } else {
        toast.error(lockRes.message || 'Cambios guardados, pero no se pudo bloquear el corte de seguro.');
      }
    } catch {
      setIsLocked(prevLockState);
      toast.error('Error al actualizar estado de bloqueo');
    }
  };

  // Volver a Modo en Vivo (Cálculo dinámico en tiempo real)
  const handleBackToLive = (overrideCutsList = null) => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    activeCutRef.current = null;
    setActiveCut(null);
    setCustomRows(null);
    setIsLocked(false);
    setSaveStatus(null);
    applyNextInsurancePeriod(Array.isArray(overrideCutsList) ? overrideCutsList : cutsList);
    toast.success('Has regresado al Modo en Vivo (Tiempo Real).');
  };

  // Cargar lista del historial
  const loadHistory = async () => {
    setLoadingHistory(true);
    try {
      const cuts = await fetchInsuranceCuts();
      setCutsList(Array.isArray(cuts) ? cuts : []);
    } catch {
      toast.error('Error al cargar historial de cortes');
    } finally {
      setLoadingHistory(false);
    }
  };

  const handleOpenHistory = () => {
    setHistoryModalOpen(true);
    loadHistory();
  };

  // Cargar un corte guardado desde el historial
  const handleSelectCutFromHistory = async (cutSummary) => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
      setSaveStatus(null);
    }
    try {
      const fullCut = await fetchInsuranceCutById(cutSummary.id);
      if (fullCut) {
        activeCutRef.current = fullCut;
        const normalizedCutoff = normalizeDateOnly(fullCut.cutoffDate);
        setStartDate(fullCut.startDate ? normalizeDateOnly(fullCut.startDate) : normalizedCutoff);
        setCutoffDate(normalizedCutoff);
        setCustomerName(fullCut.customerName || 'AVICOLA SALVADOREÑA S.A. DE C.V.');
        setWarehouseName(fullCut.warehouseName || 'ALMACENADORA LIL');
        setPremiumRate(
          (fullCut.premiumRate !== null && fullCut.premiumRate !== undefined && fullCut.premiumRate !== '')
            ? Number(fullCut.premiumRate)
            : defaultInsuranceRate
        );
        setActiveCut(fullCut);
        setCustomRows(fullCut.rowsData || []);
        setIsLocked(Boolean(fullCut.isLocked));
        setHistoryModalOpen(false);
        toast.success(`Corte "${fullCut.title}" cargado con éxito.`);
      }
    } catch {
      toast.error('Error al cargar el corte seleccionado');
    }
  };

  // Eliminar un corte desde el historial
  const handleDeleteCutFromHistory = async (e, cut) => {
    e.stopPropagation();
    const confirmed = await confirmAction({
      title: 'Eliminar corte de seguro',
      message: `¿Estás seguro de eliminar el corte "${cut.title}"? Esta acción no se puede deshacer.`,
      confirmLabel: 'Eliminar',
      variant: 'danger'
    });
    if (!confirmed) {
      return;
    }

    try {
      const res = await deleteInsuranceCut(cut.id);
      if (res.success) {
        toast.success('Corte de seguro eliminado');
        const remainingCuts = cutsList.filter((c) => String(c.id) !== String(cut.id));
        setCutsList(remainingCuts);
        if (activeCut && String(activeCut.id) === String(cut.id)) {
          handleBackToLive(remainingCuts);
        }
        loadHistory();
      } else {
        toast.error(res.message || 'No se pudo eliminar el corte');
      }
    } catch {
      toast.error('Error al eliminar');
    }
  };

  const handleExportXlsx = async () => {
    try {
      await exportCorteSeguro({
        customerName,
        warehouseName,
        cutoffDate,
        premiumRate,
        reportRows,
        totals: {
          totalUnits,
          totalPounds,
          totalBaskets,
          totalInsuredValue,
          totalPremium,
          totalIva,
          totalWithIva
        },
        format: 'xlsx'
      });
      toast.success('Corte de seguro descargado en Excel (.xlsx)');
    } catch (err) {
      console.error(err);
      toast.error('Error al exportar a Excel: ' + err.message);
    }
  };

  const handleExportCsv = async () => {
    try {
      await exportCorteSeguro({
        customerName,
        warehouseName,
        cutoffDate,
        premiumRate,
        reportRows,
        totals: {
          totalUnits,
          totalPounds,
          totalBaskets,
          totalInsuredValue,
          totalPremium,
          totalIva,
          totalWithIva
        },
        format: 'csv'
      });
      toast.success('Corte de seguro descargado en CSV');
    } catch (err) {
      console.error(err);
      toast.error('Error al exportar a CSV: ' + err.message);
    }
  };

  const handleExportPdf = async () => {
    try {
      await exportCorteSeguroPDF({
        customerName,
        warehouseName,
        cutoffDate,
        periodLabel,
        premiumRate,
        reportRows,
        totalUnits,
        totalPounds,
        totalBaskets,
        totalInsuredValue,
        totalPremium,
        totalIva,
        totalWithIva,
        ivaRate,
        returnFile: false
      });
      toast.success('Corte de seguro descargado en PDF');
    } catch (err) {
      console.error('Error al generar PDF:', err);
      toast.error('Error al generar PDF: ' + err.message);
    }
  };

  const emailAttachmentOptions = useMemo(() => {
    const sharedExcelParams = {
      customerName,
      warehouseName,
      cutoffDate,
      premiumRate,
      reportRows,
      totals: {
        totalUnits,
        totalPounds,
        totalBaskets,
        totalInsuredValue,
        totalPremium,
        totalIva,
        totalWithIva
      }
    };
    const sharedPdfParams = {
      customerName,
      warehouseName,
      cutoffDate,
      periodLabel,
      premiumRate,
      reportRows,
      totalUnits,
      totalPounds,
      totalBaskets,
      totalInsuredValue,
      totalPremium,
      totalIva,
      totalWithIva,
      ivaRate
    };
    return [
      {
        id: 'pdf',
        label: 'Reporte PDF (.pdf)',
        defaultChecked: true,
        generator: () => exportCorteSeguroPDF({ ...sharedPdfParams, returnFile: true })
      },
      {
        id: 'xlsx',
        label: 'Excel (.xlsx)',
        defaultChecked: true,
        generator: () => exportCorteSeguro({ ...sharedExcelParams, format: 'xlsx', returnFile: true })
      },
      {
        id: 'csv',
        label: 'CSV (.csv)',
        defaultChecked: false,
        generator: () => exportCorteSeguro({ ...sharedExcelParams, format: 'csv', returnFile: true })
      }
    ];
  }, [
    customerName,
    warehouseName,
    cutoffDate,
    periodLabel,
    premiumRate,
    reportRows,
    totalUnits,
    totalPounds,
    totalBaskets,
    totalInsuredValue,
    totalPremium,
    totalIva,
    totalWithIva,
    ivaRate
  ]);

  const emailSubject = activeCut?.title
    ? `Corte de Seguro: ${activeCut.title} (${formatDate(cutoffDate)})`
    : `Corte de Seguro ${periodLabel} - ${warehouseName}`;

  const emailTemplateVariables = useMemo(() => ({
    cliente: customerName,
    titulo: activeCut?.title || `Corte de Seguro ${periodLabel}`,
    periodo: periodLabel,
    fecha_corte: formatDate(cutoffDate),
    almacen: warehouseName,
    valor_asegurado: `$${formatCurrency(totalInsuredValue)}`,
    prima: `$${formatCurrency(totalPremium)}`,
    iva: `$${formatCurrency(totalIva)}`,
    total: `$${formatCurrency(totalWithIva)}`
  }), [customerName, activeCut, periodLabel, cutoffDate, warehouseName, totalInsuredValue, totalPremium, totalIva, totalWithIva]);

  const emailBody = `Estimados,\n\nSe adjunta el cierre de inventario para póliza de seguro correspondiente a ${periodLabel} (${warehouseName}), cliente ${customerName}.\n\nResumen:\n- Valor asegurado: $${formatCurrency(totalInsuredValue)}\n- Prima (${premiumRate}%): $${formatCurrency(totalPremium)}\n- IVA (${ivaPercent}%): $${formatCurrency(totalIva)}\n- Total con IVA: $${formatCurrency(totalWithIva)}\n\nSaludos cordiales.`;

  const emailDocumentTableHtml = useMemo(() => buildSummaryTableHtml({
    title: activeCut?.title ? `Corte de Seguro: ${activeCut.title}` : `Resumen Corte de Seguro — ${periodLabel}`,
    subtitle: `${customerName} · ${warehouseName} · Corte al ${formatDate(cutoffDate)}`,
    columns: [
      { label: 'Concepto', align: 'left' },
      { label: 'Valor', align: 'right' }
    ],
    rows: [
      ['Total Libras', totalPounds.toLocaleString('en-US', { maximumFractionDigits: 2 })],
      ['Total Cestas', totalBaskets.toLocaleString('en-US', { maximumFractionDigits: 2 })],
      ['Productos incluidos', String(reportRows.length)],
      ['Valor Asegurado', `$${formatCurrency(totalInsuredValue)}`],
      [`Prima Neta (${premiumRate}%)`, `$${formatCurrency(totalPremium)}`],
      [`IVA (${ivaPercent}%)`, `$${formatCurrency(totalIva)}`]
    ],
    footerRows: [['TOTAL A FACTURAR CON IVA', `$${formatCurrency(totalWithIva)}`]]
  }), [
    activeCut,
    periodLabel,
    customerName,
    warehouseName,
    cutoffDate,
    totalPounds,
    totalBaskets,
    reportRows.length,
    totalInsuredValue,
    premiumRate,
    totalPremium,
    ivaPercent,
    totalIva,
    totalWithIva
  ]);

  const filteredCuts = cutsList.filter(c => {
    const q = historySearch.toLowerCase();
    return (
      (c.title || '').toLowerCase().includes(q) ||
      (c.customerName || '').toLowerCase().includes(q) ||
      (c.warehouseName || '').toLowerCase().includes(q) ||
      (c.cutoffDate || '').includes(q)
    );
  });

  return (
    <div>
      {/* Topbar Principal */}
      <div className="topbar">
        <div>
          <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <ShieldCheck size={24} style={{ color: 'var(--color-primary)' }} /> Corte de Seguro
          </h1>
          <p style={{ color: 'var(--color-text-light)', fontSize: '0.875rem', margin: 0 }}>
            Valoración y liquidación mensual de póliza de seguro sobre existencias de producto congelado.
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
                title="Congelar y guardar el estado de este corte en la base de datos"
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
                  title={isLocked ? 'Desbloquear corte para editar cantidades o tarifas' : 'Bloquear y cerrar corte guardando cambios'}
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
            onClick={handleOpenHistory}
            title="Ver historial de cortes de seguro congelados"
          >
            <History size={18} /> Historial Cortes
          </button>

          {allowExport && (
            <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-outline" onClick={handleExportXlsx} title="Descargar en Excel (.xlsx)">
                <FileSpreadsheet size={16} /> Excel
              </button>
              <button type="button" className="btn btn-outline" onClick={handleExportCsv} title="Descargar en CSV">
                <Download size={16} /> CSV
              </button>
              <button type="button" className="btn btn-outline" onClick={handleExportPdf} title="Descargar reporte en PDF">
                <FileOutput size={16} /> PDF
              </button>
              <button
                type="button"
                className="btn btn-outline"
                onClick={async () => {
                  const built = buildInsuranceCutEmailTables(
                    {
                      id: activeCut?.id || null,
                      title: activeCut?.title || `Corte de Seguro — ${periodLabel}`,
                      customerName,
                      warehouseName,
                      cutoffDate,
                      premiumRate,
                      rowsData: reportRows,
                      totals: {
                        totalUnits,
                        totalPounds,
                        totalBaskets,
                        totalInsuredValue,
                        totalPremium,
                        totalIva,
                        totalWithIva
                      }
                    },
                    { includeDetail: true, contractRates }
                  );
                  const cp = await copyRichTableToClipboard({ html: built.html });
                  if (cp.ok) toast.success('Datos del corte de seguro copiados (listos para pegar en Excel o Correo).');
                  else toast.error(cp.error);
                }}
                title="Copiar tablas completas del corte de seguro para pegar en Excel o Correo"
              >
                <ClipboardCopy size={16} /> Copiar Datos
              </button>
              {canSendEmail && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setEmailModalOpen(true)}
                  title="Enviar corte de seguro por correo electrónico (SMTP)"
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
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flex: '1 1 min(100%, 240px)', minWidth: 0 }}>
            <div style={{
              width: '36px',
              height: '36px',
              borderRadius: '50%',
              backgroundColor: isLocked ? 'rgba(79, 70, 229, 0.2)' : 'rgba(245, 158, 11, 0.2)',
              color: isLocked ? '#4f46e5' : '#f59e0b',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0
            }}>
              {isLocked ? <Lock size={18} /> : <Unlock size={18} />}
            </div>

            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <strong style={{ fontSize: '0.95rem', color: 'var(--color-text)' }}>
                  Corte Congelado: {activeCut.title}
                </strong>
                <span className={`badge ${isLocked ? 'badge-primary' : 'badge-warning'}`} style={{ fontSize: '0.7rem' }}>
                  {isLocked ? '🔒 Bloqueado (Solo lectura)' : '🔓 Desbloqueado (Modo edición)'}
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
                Corte al {formatDate(cutoffDate)} · Creado por {activeCut.created_by || 'admin'}
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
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
              onClick={handleBackToLive}
              title="Salir de la vista del corte guardado y volver al cálculo en tiempo real"
            >
              <RotateCcw size={14} /> Volver a Modo en Vivo
            </button>
          </div>
        </div>
      )}

      {/* Configuración del Período y Parámetros */}
      <div className="card" style={{ marginBottom: '1.5rem', padding: '1.25rem' }}>
        <div className="grid grid-cols-4" style={{ alignItems: 'end', gap: '1rem' }}>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <DatePicker
              label="Fecha Inicio (Período)"
              value={startDate}
              onChange={handleStartDateChange}
              max={cutoffDate}
              disabled={Boolean(activeCut && isLocked)}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <DatePicker
              label="Fecha de Corte (Fin)"
              value={cutoffDate}
              onChange={handleCutoffDateChange}
              min={startDate}
              disabled={Boolean(activeCut && isLocked)}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Porcentaje del seguro (%)</label>
            <input
              type="number"
              min="0"
              step="0.01"
              className="form-input"
              value={premiumRate}
              onChange={(e) => handlePremiumRateChange(e.target.value)}
              disabled={Boolean(activeCut && isLocked)}
            />
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: '0.8rem', color: 'var(--color-text-light)' }}>Prima Neta (antes de IVA)</div>
            <div style={{ fontSize: '1.65rem', fontWeight: 'bold', color: 'var(--color-primary)' }}>
              ${totalPremium.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <div style={{ fontSize: '0.75rem', color: 'var(--color-text-light)', marginTop: '0.15rem' }}>
              IVA ({ivaPercent}%): <strong>${formatCurrency(totalIva)}</strong> · Total con IVA: <strong style={{ color: 'var(--color-text)' }}>${formatCurrency(totalWithIva)}</strong>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2" style={{ marginTop: '1.25rem', gap: '1rem' }}>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Cliente</label>
            <input
              type="text"
              className="form-input"
              value={customerName}
              onChange={(e) => handleCustomerChange(e.target.value)}
              disabled={Boolean(activeCut && isLocked)}
            />
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label">Almacenadora / póliza</label>
            <input
              type="text"
              className="form-input"
              value={warehouseName}
              onChange={(e) => handleWarehouseChange(e.target.value)}
              disabled={Boolean(activeCut && isLocked)}
            />
          </div>
        </div>

        <p style={{ marginTop: '1rem', marginBottom: 0, fontSize: '0.8rem', color: 'var(--color-text-light)' }}>
          La tarifa usa el precio del producto. La métrica configurada para su categoría determina si se valora por libra o por cesta.
          {activeCut && !isLocked && (
            <strong style={{ color: '#f59e0b', marginLeft: '0.5rem' }}>
              (Modo edición activo: puedes modificar cantidades y precios directamente en la tabla)
            </strong>
          )}
        </p>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-3" style={{ marginBottom: '1.5rem', gap: '1rem' }}>
        <div className="card stat-card">
          <div className="stat-content">
            <h3>Productos en el corte</h3>
            <p>{reportRows.length}</p>
          </div>
        </div>
        <div className="card stat-card">
          <div className="stat-content">
            <h3>Valor asegurado</h3>
            <p>${totalInsuredValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
          </div>
        </div>
        <div className="card stat-card">
          <div className="stat-content">
            <h3>Prima Neta ({premiumRate}%, antes de IVA)</h3>
            <p>${totalPremium.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
            <div style={{ fontSize: '0.75rem', color: 'var(--color-text-light)', marginTop: '0.2rem' }}>
              IVA ({ivaPercent}%): ${formatCurrency(totalIva)} · Total: <strong>${formatCurrency(totalWithIva)}</strong>
            </div>
          </div>
        </div>
      </div>

      {/* Tabla Principal */}
      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {reportRows.length > 0 && (
          <div
            className="show-on-mobile"
            style={{
              padding: '0.45rem 0.9rem',
              fontSize: '0.73rem',
              fontWeight: 600,
              color: 'var(--color-primary)',
              backgroundColor: 'rgba(0, 103, 192, 0.06)',
              borderBottom: '1px solid var(--color-border)'
            }}
          >
            Desliza horizontalmente la tabla para revisar todas las columnas y primas ↔
          </div>
        )}
        <div className="table-container table-scroll-both" style={{ border: 'none', boxShadow: 'none' }}>
          <table style={{ width: '100%', minWidth: '780px' }}>
            <thead>
              <tr>
                <th>Código</th>
                <th>Material</th>
                <th style={{ textAlign: 'right' }}>Unidades</th>
                <th style={{ textAlign: 'right' }}>Total LB</th>
                <th style={{ textAlign: 'right' }}>Total Cesta</th>
                <th style={{ textAlign: 'right' }}>Valor por LB $</th>
                <th style={{ textAlign: 'right' }}>Valor por Cestas $</th>
                <th style={{ textAlign: 'right' }}>Total $</th>
                <th style={{ textAlign: 'right' }}>{premiumRate}%</th>
              </tr>
            </thead>
            <tbody>
              {reportRows.length === 0 ? (
                <tr>
                  <td colSpan="9" style={{ textAlign: 'center', padding: '2rem' }}>
                    No hay existencias para la fecha seleccionada.
                  </td>
                </tr>
              ) : reportRows.map((row, idx) => {
                const canEditCell = Boolean(activeCut && !isLocked && allowEditCut);

                return (
                  <tr key={row.id || idx}>
                    <td style={{ fontWeight: 500 }}>{row.code}</td>
                    <td>{row.material}</td>
                    
                    {/* Unidades */}
                    <td style={{ textAlign: 'right' }}>
                      {canEditCell ? (
                        <input
                          type="number"
                          className="form-input"
                          style={{ width: '80px', padding: '0.2rem 0.4rem', textAlign: 'right', fontSize: '0.85rem' }}
                          value={row.units}
                          onChange={(e) => handleCellEdit(idx, 'units', e.target.value)}
                        />
                      ) : (
                        row.units.toLocaleString('en-US')
                      )}
                    </td>

                    {/* Total LB */}
                    <td style={{ textAlign: 'right' }}>
                      {canEditCell ? (
                        <input
                          type="number"
                          step="0.01"
                          className="form-input"
                          style={{ width: '95px', padding: '0.2rem 0.4rem', textAlign: 'right', fontSize: '0.85rem' }}
                          value={row.pounds}
                          onChange={(e) => handleCellEdit(idx, 'pounds', e.target.value)}
                        />
                      ) : (
                        row.pounds.toLocaleString('en-US', { maximumFractionDigits: 2 })
                      )}
                    </td>

                    {/* Total Cesta */}
                    <td style={{ textAlign: 'right' }}>
                      {canEditCell ? (
                        <input
                          type="number"
                          step="0.01"
                          className="form-input"
                          style={{ width: '90px', padding: '0.2rem 0.4rem', textAlign: 'right', fontSize: '0.85rem' }}
                          value={row.baskets}
                          onChange={(e) => handleCellEdit(idx, 'baskets', e.target.value)}
                        />
                      ) : (
                        row.baskets.toLocaleString('en-US', { maximumFractionDigits: 2 })
                      )}
                    </td>

                    {/* Valor por LB / Unidad */}
                    <td style={{ textAlign: 'right' }}>
                      {canEditCell && row.valuationMetric === 'pounds' ? (
                        <input
                          type="number"
                          step="0.0001"
                          className="form-input"
                          style={{ width: '85px', padding: '0.2rem 0.4rem', textAlign: 'right', fontSize: '0.85rem' }}
                          value={row.poundRate ?? ''}
                          onChange={(e) => handleCellEdit(idx, 'poundRate', e.target.value)}
                        />
                      ) : canEditCell && row.valuationMetric === 'units' ? (
                        <input
                          type="number"
                          step="0.0001"
                          className="form-input"
                          title="Tarifa por unidad ($)"
                          style={{ width: '85px', padding: '0.2rem 0.4rem', textAlign: 'right', fontSize: '0.85rem' }}
                          value={row.unitRate ?? ''}
                          onChange={(e) => handleCellEdit(idx, 'unitRate', e.target.value)}
                        />
                      ) : row.valuationMetric === 'units' ? (
                        row.unitRate == null ? '' : `$${formatPrice(row.unitRate)} /u`
                      ) : (
                        row.poundRate == null ? '' : `$${formatPrice(row.poundRate)}`
                      )}
                    </td>

                    {/* Valor por Cestas */}
                    <td style={{ textAlign: 'right' }}>
                      {canEditCell && row.valuationMetric === 'baskets' ? (
                        <input
                          type="number"
                          step="0.0001"
                          className="form-input"
                          style={{ width: '85px', padding: '0.2rem 0.4rem', textAlign: 'right', fontSize: '0.85rem' }}
                          value={row.basketRate ?? ''}
                          onChange={(e) => handleCellEdit(idx, 'basketRate', e.target.value)}
                        />
                      ) : (
                        row.basketRate == null ? '' : `$${formatPrice(row.basketRate)}`
                      )}
                    </td>

                    {/* Total $ Asegurado */}
                    <td style={{ textAlign: 'right', fontWeight: 500 }}>
                      ${formatCurrency(row.insuredValue)}
                    </td>

                    {/* Prima */}
                    <td style={{ textAlign: 'right', fontWeight: 600, color: 'var(--color-primary)' }}>
                      ${formatCurrency(row.premium)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            {reportRows.length > 0 && (
              <tfoot>
                <tr style={{ fontWeight: 'bold', backgroundColor: 'var(--color-surface)' }}>
                  <td></td>
                  <td>TOTAL</td>
                  <td style={{ textAlign: 'right' }}>{totalUnits.toLocaleString('en-US')}</td>
                  <td style={{ textAlign: 'right' }}>{totalPounds.toLocaleString('en-US', { maximumFractionDigits: 2 })}</td>
                  <td style={{ textAlign: 'right' }}>{totalBaskets.toLocaleString('en-US', { maximumFractionDigits: 2 })}</td>
                  <td></td>
                  <td></td>
                  <td style={{ textAlign: 'right' }}>${formatCurrency(totalInsuredValue)}</td>
                  <td style={{ textAlign: 'right', color: 'var(--color-primary)' }}>${formatCurrency(totalPremium)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      {/* MODAL PARA CONGELAR CORTE */}
      {freezeModalOpen && (
        <div
          className="modal-overlay"
          onClick={() => !isSavingCut && setFreezeModalOpen(false)}
          style={{ zIndex: 1100 }}
        >
          <div
            className="modal-content modal-shell-flex"
            role="dialog"
            aria-modal="true"
            aria-labelledby="insurance-freeze-modal-title"
            style={{ maxWidth: '520px', width: '100%' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="modal-shell-header"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '1.1rem 1.35rem',
                borderBottom: '1px solid var(--color-border)',
                background: 'linear-gradient(180deg, var(--color-surface) 0%, var(--color-card) 100%)'
              }}
            >
              <h2
                id="insurance-freeze-modal-title"
                style={{ fontSize: '1.18rem', fontWeight: 700, margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem' }}
              >
                <Snowflake size={20} style={{ color: 'var(--color-primary)' }} /> Congelar Corte de Seguro
              </h2>
              <button 
                type="button" 
                className="btn btn-ghost" 
                aria-label="Cerrar ventana"
                style={{ padding: '0.3rem', borderRadius: '50%' }}
                onClick={() => setFreezeModalOpen(false)}
              >
                <X size={19} />
              </button>
            </div>

            <form
              onSubmit={handleSaveFreezeCut}
              style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0, overflow: 'hidden' }}
            >
              <div className="modal-scroll-body" style={{ padding: '1.15rem 1.35rem' }}>
                <div style={{ marginBottom: '1rem' }}>
                  <label className="form-label" style={{ fontWeight: 600 }}>Título del Corte</label>
                  <input
                    type="text"
                    className="form-input"
                    value={freezeTitle}
                    onChange={(e) => setFreezeTitle(e.target.value)}
                    placeholder="Ej. Corte de Seguro Agosto 2026"
                    required
                    autoFocus={typeof window !== 'undefined' && window.innerWidth > 768}
                  />
                  <span style={{ fontSize: '0.75rem', color: 'var(--color-text-light)' }}>
                    Identificador para ubicarlo fácilmente en el historial.
                  </span>
                </div>

                {/* Resumen del Corte a Congelar */}
                <div style={{
                  backgroundColor: 'var(--color-bg)',
                  borderRadius: 'var(--radius)',
                  padding: '1rem',
                  border: '1px solid var(--color-border)'
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', marginBottom: '0.4rem', fontSize: '0.85rem' }}>
                    <span style={{ color: 'var(--color-text-light)' }}>Período:</span>
                    <strong>{formatDate(startDate)} al {formatDate(cutoffDate)}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', marginBottom: '0.4rem', fontSize: '0.85rem' }}>
                    <span style={{ color: 'var(--color-text-light)' }}>Cliente:</span>
                    <span style={{ textAlign: 'right' }}>{customerName}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', marginBottom: '0.4rem', fontSize: '0.85rem' }}>
                    <span style={{ color: 'var(--color-text-light)' }}>Productos:</span>
                    <strong>{reportRows.length} ítems</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', marginBottom: '0.4rem', fontSize: '0.85rem' }}>
                    <span style={{ color: 'var(--color-text-light)' }}>Valor Asegurado:</span>
                    <strong>${formatCurrency(totalInsuredValue)}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', paddingTop: '0.5rem', borderTop: '1px dashed var(--color-border)', fontSize: '0.9rem' }}>
                    <span style={{ fontWeight: 600 }}>Prima Neta ({premiumRate}%, antes de IVA):</span>
                    <strong style={{ color: 'var(--color-primary)' }}>${formatCurrency(totalPremium)}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', marginTop: '0.35rem', fontSize: '0.85rem' }}>
                    <span style={{ color: 'var(--color-text-light)' }}>IVA ({ivaPercent}%):</span>
                    <span>${formatCurrency(totalIva)}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', marginTop: '0.35rem', paddingTop: '0.35rem', borderTop: '1px solid var(--color-border)', fontSize: '0.95rem' }}>
                    <span style={{ fontWeight: 700 }}>Total con IVA:</span>
                    <strong style={{ color: 'var(--color-primary)' }}>${formatCurrency(totalWithIva)}</strong>
                  </div>
                </div>
              </div>

              <div
                className="modal-shell-footer"
                style={{
                  display: 'flex',
                  justifyContent: 'flex-end',
                  gap: '0.75rem',
                  flexWrap: 'wrap',
                  padding: '0.9rem 1.35rem',
                  borderTop: '1px solid var(--color-border)',
                  backgroundColor: 'var(--color-surface)'
                }}
              >
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setFreezeModalOpen(false)}
                  disabled={isSavingCut}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isSavingCut}
                >
                  {isSavingCut ? (
                    <>
                      <RefreshCw size={16} className="spin" /> Guardando...
                    </>
                  ) : (
                    <>
                      <Snowflake size={16} /> Congelar Período
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL DE HISTORIAL DE CORTES */}
      {historyModalOpen && (
        <div
          className="modal-overlay"
          onClick={() => setHistoryModalOpen(false)}
          style={{ zIndex: 1100 }}
        >
          <div
            className="modal-content large modal-shell-flex"
            role="dialog"
            aria-modal="true"
            aria-labelledby="insurance-history-modal-title"
            style={{ maxWidth: '900px', width: '100%' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="modal-shell-header"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '0.75rem',
                padding: '1.1rem 1.35rem',
                borderBottom: '1px solid var(--color-border)',
                background: 'linear-gradient(180deg, var(--color-surface) 0%, var(--color-card) 100%)'
              }}
            >
              <div style={{ minWidth: 0 }}>
                <h2
                  id="insurance-history-modal-title"
                  style={{ fontSize: '1.18rem', fontWeight: 700, margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                >
                  <History size={21} style={{ color: 'var(--color-primary)', flexShrink: 0 }} /> Historial de Cortes de Seguro
                </h2>
                <p className="hide-on-mobile" style={{ margin: '0.15rem 0 0 0', fontSize: '0.8rem', color: 'var(--color-text-light)' }}>
                  Consulta o recupera cortes de póliza de seguro congelados anteriormente.
                </p>
              </div>
              <button 
                type="button" 
                className="btn btn-ghost" 
                aria-label="Cerrar historial"
                style={{
                  borderRadius: '50%',
                  width: '36px',
                  height: '36px',
                  padding: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  border: '1px solid var(--color-border)',
                  flexShrink: 0
                }}
                onClick={() => setHistoryModalOpen(false)}
              >
                <X size={18} />
              </button>
            </div>

            <div className="modal-scroll-body">
              {/* Buscador */}
              <div style={{
                padding: '0.8rem 1.25rem',
                borderBottom: '1px solid var(--color-border)',
                backgroundColor: 'var(--color-surface)'
              }}>
                <div style={{ position: 'relative' }}>
                  <Search size={16} style={{ position: 'absolute', left: '11px', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-light)' }} />
                  <input
                    type="text"
                    className="form-input"
                    style={{ paddingLeft: '2.25rem', marginBottom: 0 }}
                    placeholder="Buscar por título, cliente o fecha..."
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                  />
                </div>
              </div>

              {/* Lista / Tabla de Cortes */}
              {loadingHistory && cutsList.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '3rem 1rem' }}>
                  <RefreshCw size={28} className="spin" style={{ color: 'var(--color-primary)', margin: '0 auto 0.5rem' }} />
                  <p style={{ color: 'var(--color-text-light)', margin: 0 }}>Cargando cortes guardados...</p>
                </div>
              ) : filteredCuts.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '3rem 1rem' }}>
                  <AlertCircle size={32} style={{ color: 'var(--color-text-light)', margin: '0 auto 0.5rem' }} />
                  <p style={{ fontWeight: 600, margin: 0 }}>No hay cortes registrados</p>
                  <p style={{ fontSize: '0.8rem', color: 'var(--color-text-light)', marginTop: '0.25rem' }}>
                    Congela un período usando el botón "Congelar Período" para almacenarlo aquí.
                  </p>
                </div>
              ) : (
                <>
                  <div
                    className="show-on-mobile"
                    style={{
                      padding: '0.45rem 0.95rem',
                      fontSize: '0.73rem',
                      fontWeight: 600,
                      color: 'var(--color-primary)',
                      backgroundColor: 'rgba(0, 103, 192, 0.06)',
                      borderBottom: '1px solid var(--color-border)'
                    }}
                  >
                    Desliza horizontalmente la tabla para ver todos los montos y acciones ↔
                  </div>
                  <div
                    className="table-container table-scroll-both"
                    style={{ border: 'none', borderRadius: 0, margin: 0, boxShadow: 'none' }}
                  >
                    <table style={{ width: '100%', minWidth: '740px', fontSize: '0.85rem', borderCollapse: 'collapse' }}>
                      <thead style={{ backgroundColor: 'var(--color-surface)' }}>
                        <tr>
                          <th style={{ minWidth: '185px' }}>Título</th>
                          <th style={{ minWidth: '105px' }}>Fecha Corte</th>
                          <th style={{ minWidth: '140px' }}>Cliente</th>
                          <th style={{ textAlign: 'right', minWidth: '115px' }}>Valor Asegurado</th>
                          <th style={{ textAlign: 'right', minWidth: '95px' }}>Prima</th>
                          <th style={{ minWidth: '80px' }}>Autor</th>
                          <th style={{ textAlign: 'center', minWidth: '115px' }}>Acciones</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredCuts.map((cut) => {
                          const isActive = activeCut && activeCut.id === cut.id;
                          const totals = cut.totals || {};

                          return (
                            <tr 
                              key={cut.id}
                              style={{
                                backgroundColor: isActive ? 'rgba(79, 70, 229, 0.08)' : 'inherit',
                                cursor: 'pointer'
                              }}
                              onClick={() => handleSelectCutFromHistory(cut)}
                            >
                              <td>
                                <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                                  {cut.title}
                                  {cut.isLocked && <Lock size={12} style={{ color: 'var(--color-text-light)' }} />}
                                  {isActive && <span className="badge badge-primary" style={{ fontSize: '0.65rem' }}>Activo</span>}
                                  {((cut.dteStatus && cut.dteStatus !== 'UNBILLED') ||
                                    (cut.dte_status && cut.dte_status !== 'UNBILLED') ||
                                    cut.dteNumeroControl ||
                                    cut.dte_numero_control) && (
                                    <span
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '0.2rem',
                                        fontSize: '0.65rem',
                                        padding: '0.15rem 0.45rem',
                                        borderRadius: '999px',
                                        fontWeight: 700,
                                        backgroundColor: 'rgba(16, 185, 129, 0.15)',
                                        color: '#059669',
                                        border: '1px solid rgba(16, 185, 129, 0.35)',
                                        whiteSpace: 'nowrap'
                                      }}
                                      title={cut.dteNumeroControl || cut.dte_numero_control || 'DTE-03 Emitido en SIPE'}
                                    >
                                      <CheckCircle2 size={10} /> Facturado DTE
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td style={{ whiteSpace: 'nowrap' }}>{formatDate(cut.cutoffDate)}</td>
                              <td>{cut.customerName}</td>
                              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>${formatCurrency(totals.totalInsuredValue || 0)}</td>
                              <td style={{ textAlign: 'right', fontWeight: 600, color: 'var(--color-primary)', whiteSpace: 'nowrap' }}>
                                ${formatCurrency(totals.totalPremium || 0)}
                              </td>
                              <td style={{ fontSize: '0.75rem', color: 'var(--color-text-light)', whiteSpace: 'nowrap' }}>
                                {cut.created_by || 'admin'}
                              </td>
                              <td style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                                <div style={{ display: 'flex', gap: '0.35rem', justifyContent: 'center', alignItems: 'center' }}>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-primary"
                                    style={{ padding: '0.25rem 0.6rem', fontSize: '0.75rem' }}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleSelectCutFromHistory(cut);
                                    }}
                                    title="Cargar este corte en la vista"
                                  >
                                    Cargar
                                  </button>
                                  {allowDeleteCut && (
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-outline"
                                      style={{ padding: '0.25rem 0.45rem', color: 'var(--color-danger)', borderColor: 'var(--color-danger)' }}
                                      onClick={(e) => handleDeleteCutFromHistory(e, cut)}
                                      title="Eliminar corte"
                                    >
                                      <Trash2 size={13} />
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>

            <div
              className="modal-shell-footer"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '0.5rem',
                padding: '0.85rem 1.35rem',
                borderTop: '1px solid var(--color-border)',
                backgroundColor: 'var(--color-surface)'
              }}
            >
              <span style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>
                Mostrando <strong>{filteredCuts.length}</strong> de <strong>{cutsList.length}</strong> cortes
              </span>
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => setHistoryModalOpen(false)}
              >
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          MODAL: FACTURACIÓN ELECTRÓNICA SIPE (DTE-03 PÓLIZA DE SEGURO)
          ========================================================================= */}
      <SipeBillingModal
        isOpen={billingModalOpen}
        onClose={() => setBillingModalOpen(false)}
        cutType="insurance_cut"
        cutData={billingCutData}
        onBillingSuccess={(updatedCut) => {
          setActiveCut(prev => prev ? ({ ...prev, ...updatedCut }) : prev);
          fetchInsuranceCuts().then(cuts => {
            if (Array.isArray(cuts)) setCutsList(cuts);
          });
        }}
      />

      <SendDocumentEmailModal
        isOpen={emailModalOpen}
        onClose={() => setEmailModalOpen(false)}
        title="Enviar Corte de Seguro por Correo"
        entityType="insurance_cut"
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

export default InsuranceReport;
