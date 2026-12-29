import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  X, ShieldCheck, AlertTriangle, RefreshCw, FileCheck2,
  Copy, Download, CheckCircle2, Clock, CreditCard, Layers, Send,
  FileJson, Receipt, Info, WifiOff
} from 'lucide-react';
import { apiFetch, useInventory } from '../../context/InventoryContext';
import { formatDate, formatCurrency, formatPrice, round2 } from '../../utils/formatUtils';
import { CONTRACT_INFO, resolveServiceDetails } from '../../utils/contractRates';
import { toast } from 'react-hot-toast';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

const DEFAULT_ISSUER = {
  id: 1,
  razonSocial: 'Inversiones Lil, S.A. de C.V.',
  nit: '0614-270114-103-3',
  nrc: '230360-6',
  ambiente: 'Producción (01)',
  branchId: 1,
  branchName: 'Puma San Martin II (S001)',
  codigoMh: 'S001'
};

const DEFAULT_RECEPTOR = {
  id: 5038,
  nombre: 'AVICOLA SALVADOREÑA, S.A DE C.V',
  nit: '0614-130571-001-2',
  nrc: '233-0',
  correo: 'FRANCISCO.PORTILLO@SOMOSCMI.COM',
  direccion: 'CANTON EL ROSARIO, GRANJA OMOA'
};

/**
 * Construye una vista previa determinista local del Cuerpo del Documento DTE 03
 * como respaldo inmediato mientras responde el endpoint /api/billing/preview.
 */
function buildLocalPreview(cutType, cutData, options) {
  if (!cutData) {
    return { items: [], subtotalGravado: 0, iva13: 0, totalPagar: 0, dtePayload: null };
  }

  const items = [];
  let numItem = 1;
  const detailMode = options?.detailMode || 'consolidated';
  const servicesMode = options?.servicesMode || (detailMode === 'unitary' ? 'itemized' : 'grouped');

  if (cutType === 'insurance_cut') {
    const totals = cutData.totals || cutData.totalsData || {};
    const rows = Array.isArray(cutData.rowsData) ? cutData.rowsData : [];
    const totalInsured = round2(
      totals.totalInsuredValue ??
      rows.reduce((acc, r) => acc + Number(r.insuredValue || 0), 0)
    );
    const totalPremium = round2(
      totals.totalPremium ??
      rows.reduce((acc, r) => acc + Number(r.premium || 0), 0)
    );
    const rate = (cutData.premiumRate !== null && cutData.premiumRate !== undefined && cutData.premiumRate !== '')
      ? Number(cutData.premiumRate)
      : Number(CONTRACT_INFO.insuranceRate ?? 0.10);
    const startStr = cutData.startDate ? formatDate(cutData.startDate) : 'Inicio de mes';
    const endStr = formatDate(cutData.cutoffDate);

    if (totalPremium > 0) {
      items.push({
        numItem: numItem++,
        tipoItem: 2,
        uniMedida: 99,
        codigo: 'SRV-SEG-MERC',
        descripcion: `COBRO DE PRIMA DE SEGURO DE MERCADERIA EN CUARTO FRIO (PERIODO ${startStr} AL ${endStr} - TASA ${rate}% SOBRE VALOR ASEGURADO $${formatCurrency(totalInsured)})`,
        cantidad: 1,
        precioUni: totalPremium,
        ventaGravada: totalPremium,
        tributos: ['20']
      });
    }
  } else {
    // daily_cut (Summary2)
    const congRows = Array.isArray(cutData.congeladosData) ? cutData.congeladosData : [];
    const prepRows = Array.isArray(cutData.preparadosData) ? cutData.preparadosData : [];
    const servRows = Array.isArray(cutData.servicesData) ? cutData.servicesData : [];
    const totals = cutData.totalsData || cutData.totals || {};

    const totalPounds = congRows.reduce((acc, r) => acc + Number(r.stockFinal || 0), 0);
    const rawRatePounds = congRows[0]?.precio;
    const ratePounds = (rawRatePounds !== null && rawRatePounds !== undefined && rawRatePounds !== '' && Number.isFinite(Number(rawRatePounds)))
      ? Number(rawRatePounds)
      : Number(CONTRACT_INFO.defaultStorageRatePounds ?? 0.001);
    const rawCongMonto = totals.congeladosMonto !== undefined
      ? Number(totals.congeladosMonto)
      : congRows.reduce((acc, r) => acc + Number(r.totalMonto || 0), 0);
    const congSubtotal = round2(rawCongMonto);

    const totalBaskets = prepRows.reduce((acc, r) => acc + Number(r.stockFinal || 0), 0);
    const rawRateBaskets = prepRows[0]?.precio;
    const rateBaskets = (rawRateBaskets !== null && rawRateBaskets !== undefined && rawRateBaskets !== '' && Number.isFinite(Number(rawRateBaskets)))
      ? Number(rawRateBaskets)
      : Number(CONTRACT_INFO.defaultStorageRateBaskets ?? 0.038);
    const rawPrepMonto = totals.preparadosMonto !== undefined
      ? Number(totals.preparadosMonto)
      : prepRows.reduce((acc, r) => acc + Number(r.totalMonto || 0), 0);
    const prepSubtotal = round2(rawPrepMonto);

    const periodText = `PERIODO ${formatDate(cutData.startDate)} AL ${formatDate(cutData.endDate)}`;

    if (congSubtotal > 0) {
      const canUseUnitary = detailMode === 'unitary'
        && totalPounds > 0
        && round2(totalPounds * ratePounds) === congSubtotal;
      if (canUseUnitary) {
        items.push({
          numItem: numItem++,
          tipoItem: 2,
          uniMedida: 99,
          codigo: 'SRV-ALM-CONG',
          descripcion: `SERVICIO DE ALMACENAMIENTO Y FRIO PRODUCTO CONGELADO -18°C (${periodText})`,
          cantidad: Number(totalPounds.toFixed(4)),
          precioUni: ratePounds,
          ventaGravada: congSubtotal,
          tributos: ['20']
        });
      } else {
        items.push({
          numItem: numItem++,
          tipoItem: 2,
          uniMedida: 99,
          codigo: 'SRV-ALM-CONG',
          descripcion: `SERVICIO DE ALMACENAMIENTO Y FRIO PRODUCTO CONGELADO -18°C (${periodText} · ${totalPounds.toLocaleString('en-US', { maximumFractionDigits: 2 })} LBS ACUMULADAS A $${ratePounds}/LB)`,
          cantidad: 1,
          precioUni: congSubtotal,
          ventaGravada: congSubtotal,
          tributos: ['20']
        });
      }
    }

    if (prepSubtotal > 0) {
      const canUseUnitary = detailMode === 'unitary'
        && totalBaskets > 0
        && round2(totalBaskets * rateBaskets) === prepSubtotal;
      if (canUseUnitary) {
        items.push({
          numItem: numItem++,
          tipoItem: 2,
          uniMedida: 99,
          codigo: 'SRV-ALM-PREP',
          descripcion: `SERVICIO DE ALMACENAMIENTO Y FRIO PRODUCTOS PREPARADOS (${periodText})`,
          cantidad: Number(totalBaskets.toFixed(4)),
          precioUni: rateBaskets,
          ventaGravada: prepSubtotal,
          tributos: ['20']
        });
      } else {
        items.push({
          numItem: numItem++,
          tipoItem: 2,
          uniMedida: 99,
          codigo: 'SRV-ALM-PREP',
          descripcion: `SERVICIO DE ALMACENAMIENTO Y FRIO PRODUCTOS PREPARADOS (${periodText} · ${totalBaskets.toLocaleString('en-US', { maximumFractionDigits: 2 })} CESTAS ACUMULADAS A $${rateBaskets}/CESTA)`,
          cantidad: 1,
          precioUni: prepSubtotal,
          ventaGravada: prepSubtotal,
          tributos: ['20']
        });
      }
    }

    // Servicios extraordinarios (alineado con buildCutDtePayload del servidor)
    const validServices = servRows
      .map((rawS) => resolveServiceDetails(rawS))
      .filter((s) => round2(s.value) > 0);

    if (validServices.length > 0) {
      if (servicesMode === 'itemized') {
        validServices.forEach((s) => {
          const val = round2(s.value);
          const isTemp = /temperatura/i.test(s.description);
          const code = isTemp ? 'SRV-EXT-TEMP' : 'SRV-EXT-OPER';
          const dateTag = s.date ? ` [${formatDate(s.date)}]` : '';
          const canUnitary = detailMode === 'unitary'
            && Number(s.quantity) > 0
            && Number(s.unitPrice) > 0
            && round2(Number(s.quantity) * Number(s.unitPrice)) === val;
          items.push({
            numItem: numItem++,
            tipoItem: 2,
            uniMedida: 99,
            codigo: code,
            descripcion: `${s.description}${s.ref ? ` (${s.ref})` : ''}${dateTag}`,
            cantidad: canUnitary ? Number(Number(s.quantity).toFixed(4)) : 1,
            precioUni: canUnitary ? Number(s.unitPrice) : val,
            ventaGravada: val,
            tributos: ['20']
          });
        });
      } else {
        // Modo 'grouped': separa maniobras operativas (SRV-EXT-OPER) y recargos de temperatura (SRV-EXT-TEMP)
        const tempServices = validServices.filter((s) => /temperatura/i.test(s.description));
        const operServices = validServices.filter((s) => !/temperatura/i.test(s.description));
        const operTotal = round2(operServices.reduce((acc, s) => acc + round2(s.value), 0));
        const tempTotal = round2(tempServices.reduce((acc, s) => acc + round2(s.value), 0));

        if (operTotal > 0) {
          items.push({
            numItem: numItem++,
            tipoItem: 2,
            uniMedida: 99,
            codigo: 'SRV-EXT-OPER',
            descripcion: `SERVICIOS EXTRAORDINARIOS DE CARGA, DESCARGA Y MANIOBRAS EN CUARTO FRIO (${periodText} · ${operServices.length} SERVICIOS)`,
            cantidad: 1,
            precioUni: operTotal,
            ventaGravada: operTotal,
            tributos: ['20']
          });
        }
        if (tempTotal > 0) {
          items.push({
            numItem: numItem++,
            tipoItem: 2,
            uniMedida: 99,
            codigo: 'SRV-EXT-TEMP',
            descripcion: `SERVICIO EXTRAORDINARIO DE ABATIMIENTO TERMICO POR TEMPERATURA DE RECEPCION (${periodText} · ${tempServices.length} EVENTOS)`,
            cantidad: 1,
            precioUni: tempTotal,
            ventaGravada: tempTotal,
            tributos: ['20']
          });
        }
      }
    }
  }

  const rawIvaRate = options?.ivaRate ?? CONTRACT_INFO.ivaRate ?? 0.13;
  const ivaRate = Number.isFinite(Number(rawIvaRate)) ? Number(rawIvaRate) : 0.13;
  const ivaPercent = Math.round(ivaRate * 100);
  const subtotalGravado = round2(
    items.reduce((acc, it) => acc + round2(it.ventaGravada), 0)
  );
  const iva13 = round2(subtotalGravado * ivaRate);
  const totalPagar = round2(subtotalGravado + iva13);

  return {
    items,
    subtotalGravado,
    iva13,
    totalPagar,
    dtePayload: {
      identificacion: {
        version: 3,
        ambiente: '01',
        tipoDte: '03',
        tipoMoneda: 'USD'
      },
      emisor: DEFAULT_ISSUER,
      receptor: DEFAULT_RECEPTOR,
      cuerpoDocumento: items,
      resumen: {
        totalGravada: subtotalGravado,
        tributos: [{ codigo: '20', descripcion: `Impuesto al Valor Agregado ${ivaPercent}%`, valor: iva13 }],
        subTotalVentas: subtotalGravado,
        subTotal: subtotalGravado,
        montoTotalOperacion: totalPagar,
        totalPagar,
        condicionOperacion: Number(options?.condicionOperacion ?? 2)
      },
      extension: {
        observaciones: options?.observaciones || ''
      }
    }
  };
}

export default function SipeBillingModal({
  isOpen,
  onClose,
  cutType = 'daily_cut',
  cutData,
  onBillingSuccess
}) {
  const inventoryCtx = useInventory();
  const onDemandStatus = inventoryCtx?.onDemandStatus;
  const isAdmin = inventoryCtx?.currentUser?.role === 'admin';
  const ivaRate = Number(inventoryCtx?.contractRates?.ivaRate ?? CONTRACT_INFO.ivaRate ?? 0.13);
  const ivaPercent = Math.round(ivaRate * 100);
  const isOfflineForDte =
    (typeof navigator !== 'undefined' && navigator.onLine === false) ||
    onDemandStatus?.isOnline === false ||
    onDemandStatus?.isPageAccessible === false;

  // Estado del contrato en vivo con sys.sipesv.com
  const [contractStatus, setContractStatus] = useState(null);
  const [checkingContract, setCheckingContract] = useState(false);

  // Opciones de configuración fiscal DTE 03
  const [condicionOperacion, setCondicionOperacion] = useState(2); // 2 = Crédito, 1 = Contado
  const [diasCredito, setDiasCredito] = useState(30); // 15 | 30 | 45 | 60
  const [detailMode, setDetailMode] = useState('consolidated'); // 'consolidated' | 'unitary'
  const [emissionMode, setEmissionMode] = useState('sipe_api'); // 'sipe_api' | 'sipe_draft'
  const [observaciones, setObservaciones] = useState('');
  const [debouncedObservaciones, setDebouncedObservaciones] = useState('');

  // Vista previa del servidor y estado de emisión / conciliación
  const [serverPreview, setServerPreview] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [emitting, setEmitting] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [emittedResult, setEmittedResult] = useState(null);
  const emitIdempKeyRef = useRef(null);
  const previewSeqRef = useRef(0);
  const contractAbortRef = useRef(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (contractAbortRef.current) {
        contractAbortRef.current.abort();
        contractAbortRef.current = null;
      }
    };
  }, []);

  // Detectar si el corte ya tiene un DTE emitido o registrado
  const existingDteInfo = useMemo(() => {
    if (emittedResult) return emittedResult;
    if (!cutData) return null;
    const status = cutData.dteStatus || cutData.dte_status || 'UNBILLED';
    const numeroControl = cutData.dteNumeroControl || cutData.dte_numero_control;
    const codigoGeneracion = cutData.dteCodigoGeneracion || cutData.dte_codigo_generacion;
    const selloRecepcion = cutData.dteSelloRecepcion || cutData.dte_sello_recepcion;
    const emittedAt = cutData.dteEmittedAt || cutData.dte_emitted_at;
    const saleId = cutData.sipeSaleId || cutData.sipe_sale_id;
    let payload = cutData.dtePayload || cutData.dte_payload || null;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        payload = null;
      }
    }

    if (status && status !== 'UNBILLED') {
      return {
        dteStatus: status,
        dteNumeroControl: numeroControl,
        dteCodigoGeneracion: codigoGeneracion,
        dteSelloRecepcion: selloRecepcion,
        dteEmittedAt: emittedAt,
        sipeSaleId: saleId,
        dtePayload: payload
      };
    }
    return null;
  }, [cutData, emittedResult]);

  const cutId = cutData?.id;
  const cutTitle = cutData?.title;
  const cutStartDate = cutData?.startDate;
  const cutEndDate = cutData?.endDate;
  const cutCutoffDate = cutData?.cutoffDate;

  // Limpiar vista previa y resultado previo al cerrar o cambiar de corte/tipo
  useEffect(() => {
    setServerPreview(null);
    setEmittedResult(null);
    emitIdempKeyRef.current = null;
  }, [isOpen, cutId, cutType]);

  // Reiniciar clave de idempotencia si cambian parámetros fiscales o de observaciones de emisión
  useEffect(() => {
    emitIdempKeyRef.current = null;
  }, [condicionOperacion, diasCredito, detailMode, emissionMode, observaciones]);

  // Inicializar observaciones por defecto al abrir un corte
  useEffect(() => {
    if (isOpen && cutId) {
      const defaultObs = cutType === 'insurance_cut'
        ? `Liquidación Póliza de Seguro Cuarto Frío (${cutTitle || formatDate(cutCutoffDate)})`
        : `Liquidación Almacenamiento Cuarto Frío (${cutTitle || `${formatDate(cutStartDate)} al ${formatDate(cutEndDate)}`})`;
      setObservaciones(defaultObs);
      setDebouncedObservaciones(defaultObs);
    }
  }, [isOpen, cutId, cutTitle, cutStartDate, cutEndDate, cutCutoffDate, cutType]);

  // Debounce de 400ms para observaciones antes de solicitar nueva vista previa al servidor
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedObservaciones(observaciones);
    }, 400);
    return () => clearTimeout(timer);
  }, [observaciones]);

  // Consultar estado del contrato API en sys.sipesv.com (con protección AbortController / desmontaje)
  const handleVerifyContract = useCallback(async (showToastOnSuccess = false) => {
    if (contractAbortRef.current) {
      contractAbortRef.current.abort();
    }
    const controller = new AbortController();
    contractAbortRef.current = controller;

    setCheckingContract(true);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/billing/contract-status`, {
        signal: controller.signal
      });
      if (!isMountedRef.current || controller.signal.aborted) return;
      if (res.ok) {
        const data = await res.json();
        if (!isMountedRef.current || controller.signal.aborted) return;
        setContractStatus(data);
        if (showToastOnSuccess) {
          if (data.driftDetected) {
            toast.error('Se detectaron cambios en el contrato del API sys.sipesv.com');
          } else {
            toast.success(`Contrato API v${data.apiVersion || '2.4.0'} verificado y sincronizado`);
          }
        }
      } else {
        if (showToastOnSuccess) {
          toast.error('No se pudo verificar el estado del contrato con el backend');
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted || !isMountedRef.current) return;
      if (showToastOnSuccess) {
        toast.error('Error de red al verificar el contrato API');
      }
    } finally {
      if (contractAbortRef.current === controller) {
        contractAbortRef.current = null;
      }
      if (isMountedRef.current && !controller.signal.aborted) {
        setCheckingContract(false);
      }
    }
  }, []);

  // Solicitar vista previa al backend /api/billing/preview
  const fetchPreview = useCallback(async () => {
    if (!isOpen || !cutData) return;
    const reqSeq = ++previewSeqRef.current;
    setLoadingPreview(true);
    try {
      const servicesMode = detailMode === 'unitary' ? 'itemized' : 'grouped';
      const res = await apiFetch(`${API_BASE_URL}/api/billing/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cutId: cutData.id,
          cutType,
          cutData,
          options: {
            condicionOperacion: Number(condicionOperacion),
            diasCredito: Number(condicionOperacion) === 2 ? Number(diasCredito) : 0,
            detailMode,
            servicesMode,
            emissionMode,
            observaciones: debouncedObservaciones
          }
        })
      });
      if (!isMountedRef.current || reqSeq !== previewSeqRef.current) return;
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (!isMountedRef.current || reqSeq !== previewSeqRef.current) return;
        setServerPreview(data);
        if (data?.contractStatus) {
          setContractStatus(prev => prev || data.contractStatus);
        }
      } else {
        setServerPreview(null);
      }
    } catch {
      // Limpiar vista previa obsoleta y usar la vista previa determinista local
      if (isMountedRef.current && reqSeq === previewSeqRef.current) {
        setServerPreview(null);
      }
    } finally {
      if (isMountedRef.current && reqSeq === previewSeqRef.current) {
        setLoadingPreview(false);
      }
    }
  }, [isOpen, cutData, cutType, condicionOperacion, diasCredito, detailMode, emissionMode, debouncedObservaciones]);

  useEffect(() => {
    if (isOpen && cutId) {
      handleVerifyContract(false);
    }
  }, [isOpen, cutId, handleVerifyContract]);

  useEffect(() => {
    if (isOpen && cutId && !existingDteInfo) {
      fetchPreview();
    }
  }, [isOpen, cutId, existingDteInfo, fetchPreview]);

  // Cerrar con tecla Escape
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && isOpen && !emitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, emitting, onClose]);

  // Combinar vista previa del servidor o respaldo local
  const activePreview = useMemo(() => {
    const servicesMode = detailMode === 'unitary' ? 'itemized' : 'grouped';
    const local = buildLocalPreview(cutType, cutData, {
      condicionOperacion,
      diasCredito,
      detailMode,
      servicesMode,
      emissionMode,
      observaciones,
      ivaRate
    });

    if (!serverPreview) return local;

    const rawItems =
      serverPreview.items ||
      serverPreview.cuerpoDocumento ||
      serverPreview.dtePreview?.cuerpoDocumento ||
      serverPreview.dte?.cuerpoDocumento ||
      serverPreview.preview?.items ||
      serverPreview.preview?.cuerpoDocumento ||
      serverPreview.dtePayload?.cuerpoDocumento ||
      serverPreview.payload?.cuerpoDocumento;

    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return local;
    }

    const normalizedItems = rawItems.map((item, idx) => {
      const qty = Number(item.cantidad ?? item.quantity ?? 1);
      const price = Number(item.precioUni ?? item.precioUnitario ?? item.unitPrice ?? 0);
      const gravada = Number(
        item.ventaGravada ?? item.subtotal ?? item.monto ?? Number((qty * price).toFixed(2))
      );
      return {
        numItem: item.numItem || idx + 1,
        codigo: item.codigo || item.code || `SRV-0${idx + 1}`,
        descripcion: item.descripcion || item.description || 'Servicio de Almacenamiento',
        cantidad: qty,
        precioUni: price,
        ventaGravada: gravada
      };
    });

    const summarySource =
      serverPreview.totals ||
      serverPreview.resumen ||
      serverPreview.dtePreview?.resumen ||
      serverPreview.dte?.resumen ||
      serverPreview.preview?.totals ||
      serverPreview.preview?.resumen ||
      serverPreview.dtePayload?.resumen ||
      {};

    const subtotalGravado = round2(
      serverPreview.subtotalGravado ??
      summarySource.subtotalGravado ??
      summarySource.totalGravada ??
      summarySource.subTotal ??
      normalizedItems.reduce((acc, i) => acc + i.ventaGravada, 0)
    );
    const iva13 = round2(
      serverPreview.iva13 ??
      summarySource.iva13 ??
      summarySource.iva ??
      summarySource.totalIva ??
      (subtotalGravado * ivaRate)
    );
    const totalPagar = round2(
      serverPreview.totalPagar ??
      summarySource.totalPagar ??
      summarySource.montoTotalOperacion ??
      summarySource.total ??
      (subtotalGravado + iva13)
    );

    return {
      items: normalizedItems,
      subtotalGravado,
      iva13,
      totalPagar,
      dtePayload:
        serverPreview.dtePreview ||
        serverPreview.dte ||
        serverPreview.dtePayload ||
        serverPreview.payload ||
        serverPreview.preview ||
        local.dtePayload
    };
  }, [cutType, cutData, condicionOperacion, diasCredito, detailMode, emissionMode, observaciones, serverPreview, ivaRate]);

  // Datos de Emisor y Receptor
  const issuer = contractStatus?.issuer || DEFAULT_ISSUER;
  const receptor = contractStatus?.receptor || contractStatus?.defaultCustomer || DEFAULT_RECEPTOR;
  const apiVersion = contractStatus?.apiVersion || '2.4.0';
  const contractHash = contractStatus?.contractHash || 'sha256:dte03-sipe-lil-verified';
  const driftDetected = Boolean(contractStatus?.driftDetected);
  const driftDetails = Array.isArray(contractStatus?.driftDetails) ? contractStatus.driftDetails : [];
  const contingencyOpen = Boolean(contractStatus?.contingencyOpen);

  const handleCopyText = async (text, label) => {
    if (!text) return;
    const str = String(text);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(str);
      } else if (typeof document !== 'undefined') {
        const ta = document.createElement('textarea');
        ta.value = str;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      toast.success(`${label} copiado al portapapeles`);
    } catch {
      toast.error(`No se pudo copiar ${label} al portapapeles.`);
    }
  };

  const handleDownloadJson = () => {
    const payloadToExport = existingDteInfo?.dtePayload || activePreview?.dtePayload;
    if (!payloadToExport) {
      toast.error('No hay estructura JSON DTE disponible para descargar');
      return;
    }
    const blob = new Blob([JSON.stringify(payloadToExport, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const controlNum = existingDteInfo?.dteNumeroControl || `PREVIEW_${cutData?.id || 'CUT'}`;
    a.href = url;
    a.download = `${controlNum}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast.success('Archivo JSON DTE descargado');
  };

  const handleEmitDte = async () => {
    if (isOfflineForDte) {
      toast.error('La emisión de documentos fiscales DTE-03 requiere conexión activa con el servidor.');
      return;
    }
    if (!cutData?.id || cutData.offlinePending || String(cutData.id).startsWith('offline-')) {
      toast.error('El corte debe estar congelado y sincronizado con el servidor antes de facturar.');
      return;
    }
    if (activePreview.totalPagar <= 0) {
      toast.error('El monto total a facturar debe ser mayor a $0.00');
      return;
    }

    setEmitting(true);
    try {
      const idempotencyKey =
        emitIdempKeyRef.current ||
        (typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `dte-${cutType}-${cutData.id}-${Date.now()}`);
      emitIdempKeyRef.current = idempotencyKey;

      const servicesMode = detailMode === 'unitary' ? 'itemized' : 'grouped';
      const res = await apiFetch(`${API_BASE_URL}/api/billing/emit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': idempotencyKey
        },
        body: JSON.stringify({
          cutId: cutData.id,
          cutType,
          cutData,
          options: {
            condicionOperacion: Number(condicionOperacion),
            diasCredito: Number(condicionOperacion) === 2 ? Number(diasCredito) : 0,
            detailMode,
            servicesMode,
            emissionMode,
            observaciones
          }
        })
      });

      const rawText = await res.text();
      let data = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        throw new Error(`El servidor respondió con un formato inesperado (HTTP ${res.status}).`);
      }
      if (!res.ok || data.error) {
        throw new Error(data.error || data.message || `Error al emitir el DTE en SIPE (HTTP ${res.status})`);
      }

      const resultObj = data.result || data;
      const dteDoc = resultObj.dtePreview || resultObj.dte || null;
      const newDteInfo = {
        dteStatus:
          resultObj.dteStatus ||
          resultObj.dte_status ||
          (emissionMode === 'sipe_draft' ? 'PRE_FACTURA' : 'EMITTED'),
        dteNumeroControl:
          resultObj.dteNumeroControl ||
          resultObj.dte_numero_control ||
          resultObj.numeroControl ||
          dteDoc?.identificacion?.numeroControl ||
          resultObj.identificacion?.numeroControl,
        dteCodigoGeneracion:
          resultObj.dteCodigoGeneracion ||
          resultObj.dte_codigo_generacion ||
          resultObj.codigoGeneracion ||
          dteDoc?.identificacion?.codigoGeneracion ||
          resultObj.identificacion?.codigoGeneracion,
        dteSelloRecepcion:
          resultObj.dteSelloRecepcion ||
          resultObj.dte_sello_recepcion ||
          resultObj.selloRecepcion ||
          resultObj.selloRecibido ||
          null,
        dteEmittedAt:
          resultObj.dteEmittedAt ||
          resultObj.dte_emitted_at ||
          resultObj.emittedAt ||
          new Date().toISOString(),
        sipeSaleId:
          resultObj.sipeSaleId ||
          resultObj.sipe_sale_id ||
          resultObj.saleId ||
          null,
        dtePayload:
          resultObj.dtePayload ||
          resultObj.dte_payload ||
          resultObj.dtePreview ||
          resultObj.dte ||
          resultObj.payload ||
          activePreview.dtePayload
      };

      setEmittedResult(newDteInfo);
      toast.success(
        `¡Factura DTE 03 generada con éxito! (${newDteInfo.dteNumeroControl || 'Registrada'})`
      );

      if (onBillingSuccess) {
        onBillingSuccess(newDteInfo);
      }
    } catch (err) {
      toast.error(err.message || 'No se pudo completar la facturación en SIPE');
    } finally {
      setEmitting(false);
    }
  };

  const handleReconcileEmission = async () => {
    if (!cutData?.id || !isAdmin || reconciling) return;
    setReconciling(true);
    try {
      const res = await apiFetch(`${API_BASE_URL}/api/billing/reconcile/${encodeURIComponent(cutData.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cutType })
      });
      const rawText = await res.text();
      let data = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        throw new Error(`El servidor respondió con un formato inesperado (HTTP ${res.status}).`);
      }
      if (!res.ok || data.error) {
        throw new Error(data.error || data.message || `No se pudo conciliar el corte (HTTP ${res.status})`);
      }

      if (data.outcome === 'RESET_TO_UNBILLED') {
        const resetUpdate = {
          dteStatus: 'UNBILLED',
          dte_status: 'UNBILLED',
          sipeSaleId: null,
          dteCodigoGeneracion: null,
          dteNumeroControl: null,
          dteSelloRecepcion: null,
          dteEmittedAt: null
        };
        setEmittedResult(null);
        toast.success(data.message || 'Estado restablecido a UNBILLED tras verificar en SIPE.');
        if (onBillingSuccess) onBillingSuccess(resetUpdate);
      } else {
        const recovered = {
          dteStatus: data.dteStatus || 'PRE_FACTURA',
          dte_status: data.dteStatus || 'PRE_FACTURA',
          sipeSaleId: data.sipeSaleId ?? null,
          dteCodigoGeneracion: data.dteCodigoGeneracion ?? null,
          dteNumeroControl: data.dteNumeroControl ?? null,
          dteSelloRecepcion: data.dteSelloRecepcion ?? null,
          dteEmittedAt: data.dteEmittedAt ?? new Date().toISOString(),
          dtePayload: data.dtePayload ?? null
        };
        setEmittedResult(recovered);
        toast.success(data.message || 'Conciliación completada con SIPE.');
        if (onBillingSuccess) onBillingSuccess(recovered);
      }
    } catch (err) {
      toast.error(err.message || 'Error al conciliar emisión con SIPE');
    } finally {
      if (isMountedRef.current) setReconciling(false);
    }
  };

  if (!isOpen || !cutData) return null;

  const isStuckEmitting = String(existingDteInfo?.dteStatus || '').toUpperCase() === 'EMITTING';
  const isAlreadyBilled = Boolean(existingDteInfo) && !isStuckEmitting;

  return (
    <div
      className="modal-overlay"
      onClick={() => !emitting && onClose()}
      style={{ zIndex: 1350 }}
    >
      <div
        className="modal-content large modal-shell-flex"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sipe-billing-modal-title"
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: '1040px',
          width: '95%',
          backgroundColor: 'var(--color-card)',
          borderRadius: 'var(--radius-xl)',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.45), 0 0 0 1px var(--color-border)'
        }}
      >
        {/* =========================================================================
            1. CABECERA EJECUTIVA Y BANNER DE CONTRATO API (sys.sipesv.com)
            ========================================================================= */}
        <div
          className="modal-shell-header"
          style={{
            padding: '1rem 1.35rem',
            borderBottom: '1px solid var(--color-border)',
            background: 'linear-gradient(180deg, var(--color-surface) 0%, var(--color-card) 100%)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '0.75rem'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', minWidth: 0, flex: '1 1 260px' }}>
            <div
              style={{
                width: '42px',
                height: '42px',
                borderRadius: '12px',
                background: isStuckEmitting
                  ? 'linear-gradient(135deg, #d97706 0%, #b45309 100%)'
                  : isAlreadyBilled
                    ? 'linear-gradient(135deg, #059669 0%, #047857 100%)'
                    : 'linear-gradient(135deg, var(--color-primary) 0%, #1e40af 100%)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#ffffff',
                boxShadow: '0 6px 16px rgba(0, 103, 192, 0.25)',
                flexShrink: 0
              }}
            >
              <Receipt size={20} />
            </div>

            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
                <h2
                  id="sipe-billing-modal-title"
                  style={{
                    margin: 0,
                    fontSize: '1.12rem',
                    fontWeight: 800,
                    fontFamily: 'var(--font-headline)',
                    color: 'var(--color-text)'
                  }}
                >
                  Facturación Electrónica DTE-03 · SIPE (Inversiones LIL)
                </h2>
                <span
                  className="badge badge-primary"
                  style={{ fontSize: '0.7rem', padding: '0.2rem 0.55rem' }}
                >
                  {cutType === 'insurance_cut' ? 'Póliza de Seguro' : 'Almacenamiento Cuarto Frío'}
                </span>
                {isStuckEmitting && (
                  <span
                    className="badge badge-warning"
                    style={{
                      fontSize: '0.72rem',
                      padding: '0.2rem 0.65rem',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.3rem'
                    }}
                  >
                    <AlertTriangle size={12} /> Emisión en curso / Interrumpida
                  </span>
                )}
                {isAlreadyBilled && (
                  <span
                    className="badge badge-success"
                    style={{
                      fontSize: '0.72rem',
                      padding: '0.2rem 0.65rem',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.3rem'
                    }}
                  >
                    <CheckCircle2 size={12} /> {existingDteInfo.dteStatus === 'EMITTED' ? 'DTE Emitido' : existingDteInfo.dteStatus}
                  </span>
                )}
              </div>
              <p style={{ margin: '0.2rem 0 0 0', fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>
                Corte: <strong>{cutData.title}</strong> · Comprobante de Crédito Fiscal (Versión MH v3) hacia{' '}
                <code>sys.sipesv.com</code>
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            {/* Badge de Estado de Contrato API */}
            <div
              title={`Hash Contrato: ${contractHash} · Modo: ${contractStatus?.mode || 'verificado'}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.35rem',
                padding: '0.3rem 0.65rem',
                borderRadius: '999px',
                fontSize: '0.71rem',
                fontWeight: 700,
                backgroundColor: driftDetected
                  ? 'rgba(245, 158, 11, 0.15)'
                  : 'rgba(16, 185, 129, 0.14)',
                color: driftDetected ? '#d97706' : '#059669',
                border: `1px solid ${driftDetected ? 'rgba(245, 158, 11, 0.4)' : 'rgba(16, 185, 129, 0.35)'}`
              }}
            >
              {driftDetected ? <AlertTriangle size={13} /> : <ShieldCheck size={13} />}
              <span>
                {driftDetected
                  ? 'Cambio Detectado en API SIPE'
                  : `Contrato API v${apiVersion} Sincronizado`}
              </span>
            </div>

            <button
              type="button"
              className="btn btn-outline"
              onClick={() => handleVerifyContract(true)}
              disabled={checkingContract}
              title="Verificar cambios en el contrato de API sys.sipesv.com"
              style={{
                padding: '0.3rem 0.6rem',
                fontSize: '0.73rem',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.35rem'
              }}
            >
              <RefreshCw size={13} className={checkingContract ? 'spin' : ''} />
              <span>Verificar API</span>
            </button>

            <button
              type="button"
              className="btn btn-ghost"
              onClick={onClose}
              disabled={emitting}
              aria-label="Cerrar facturación SIPE"
              style={{
                borderRadius: '50%',
                width: '34px',
                height: '34px',
                padding: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center'
              }}
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* =========================================================================
            CUERPO DEL MODAL CON SCROLL
            ========================================================================= */}
        <div className="modal-scroll-body">
          {/* Alerta de Modo Offline: La emisión DTE requiere conexión en vivo */}
          {isOfflineForDte && (
            <div
              style={{
                backgroundColor: 'rgba(220, 38, 38, 0.12)',
                borderBottom: '1px solid rgba(220, 38, 38, 0.35)',
                padding: '0.65rem 1.25rem',
                display: 'flex',
                alignItems: 'center',
                gap: '0.65rem',
                fontSize: '0.79rem',
                color: '#dc2626'
              }}
            >
              <WifiOff size={18} style={{ flexShrink: 0 }} />
              <div>
                <strong>Conexión requerida para emitir DTE-03:</strong> Este dispositivo se encuentra en modo sin conexión (Offline). Puedes revisar y exportar la vista previa JSON del corte, pero la transmisión fiscal hacia <code>sys.sipesv.com</code> y el Ministerio de Hacienda requiere conexión activa con el servidor.
              </div>
            </div>
          )}

          {/* Alerta de Drift si la API de sys.sipesv.com cambió */}
          {driftDetected && (
            <div
              style={{
                backgroundColor: 'rgba(245, 158, 11, 0.12)',
                borderBottom: '1px solid rgba(245, 158, 11, 0.35)',
                padding: '0.65rem 1.25rem',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '0.65rem',
                fontSize: '0.79rem',
                color: '#b45309'
              }}
            >
              <AlertTriangle size={18} style={{ flexShrink: 0, marginTop: '2px' }} />
              <div>
                <strong>Atención: Se detectaron diferencias en el esquema de integración de sys.sipesv.com:</strong>
                {driftDetails.length > 0 ? (
                  <ul style={{ margin: '0.25rem 0 0 1.1rem', padding: 0 }}>
                    {driftDetails.map((detail, idx) => (
                      <li key={idx}>{detail}</li>
                    ))}
                  </ul>
                ) : (
                  <span style={{ marginLeft: '0.35rem' }}>
                    El hash del contrato remoto difiere de la versión esperada. Se recomienda usar modo Pre-Factura/Contingencia.
                  </span>
                )}
              </div>
            </div>
          )}

          <div style={{ padding: '1.1rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
            {/* Tarjetas Emisor y Receptor */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))',
                gap: '0.85rem'
              }}
            >
            {/* Emisor */}
            <div
              style={{
                padding: '0.9rem 1.1rem',
                borderRadius: 'var(--radius)',
                backgroundColor: 'var(--color-surface)',
                border: '1px solid var(--color-border)',
                borderLeft: '4px solid var(--color-primary)'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                <span style={{ fontSize: '0.7rem', fontWeight: 700, textTransform: 'uppercase', color: 'var(--color-primary)', letterSpacing: '0.04em' }}>
                  Emisor (Empresa ID #{issuer.id || 1})
                </span>
                <span className="badge badge-outline" style={{ fontSize: '0.68rem' }}>
                  Sucursal {issuer.branchName || 'Puma San Martin II (S001)'}
                </span>
              </div>
              <div style={{ fontWeight: 800, fontSize: '0.95rem', color: 'var(--color-text)' }}>
                {issuer.razonSocial || 'Inversiones Lil, S.A. de C.V.'}
              </div>
              <div style={{ fontSize: '0.78rem', color: 'var(--color-text-light)', marginTop: '0.25rem', fontFamily: 'monospace' }}>
                NIT: {issuer.nit || '0614-270114-103-3'} &nbsp;|&nbsp; NRC: {issuer.nrc || '230360-6'}
              </div>
              <div style={{ fontSize: '0.74rem', color: 'var(--color-text-muted)', marginTop: '0.2rem' }}>
                Ambiente MH: <strong>{issuer.ambiente || 'Producción (01)'}</strong>
                {contingencyOpen && (
                  <span style={{ marginLeft: '0.5rem', color: '#d97706', fontWeight: 600 }}>
                    · Contingencia Abierta en SIPE
                  </span>
                )}
              </div>
            </div>

            {/* Receptor */}
            <div
              style={{
                padding: '0.9rem 1.1rem',
                borderRadius: 'var(--radius)',
                backgroundColor: 'var(--color-surface)',
                border: '1px solid var(--color-border)',
                borderLeft: '4px solid #059669'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                <span style={{ fontSize: '0.7rem', fontWeight: 700, textTransform: 'uppercase', color: '#059669', letterSpacing: '0.04em' }}>
                  Receptor DTE-03 (Cliente ID #{receptor.id || 5038})
                </span>
                <span className="badge badge-outline" style={{ fontSize: '0.68rem', borderColor: '#059669', color: '#059669' }}>
                  Crédito Fiscal (03)
                </span>
              </div>
              <div style={{ fontWeight: 800, fontSize: '0.95rem', color: 'var(--color-text)' }}>
                {receptor.nombre || 'AVICOLA SALVADOREÑA, S.A DE C.V'}
              </div>
              <div style={{ fontSize: '0.78rem', color: 'var(--color-text-light)', marginTop: '0.25rem', fontFamily: 'monospace' }}>
                NIT: {receptor.nit || '0614-130571-001-2'} &nbsp;|&nbsp; NRC: {receptor.nrc || '233-0'}
              </div>
              <div style={{ fontSize: '0.74rem', color: 'var(--color-text-muted)', marginTop: '0.2rem' }}>
                {receptor.direccion || 'CANTON EL ROSARIO, GRANJA OMOA'} · {receptor.correo || 'FRANCISCO.PORTILLO@SOMOSCMI.COM'}
              </div>
            </div>
          </div>

          {/* =========================================================================
              ALERTA DE EMISIÓN INTERRUMPIDA / EN CURSO (dteStatus === 'EMITTING')
              ========================================================================= */}
          {isStuckEmitting && (
            <div
              style={{
                padding: '1.1rem 1.25rem',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'rgba(245, 158, 11, 0.12)',
                border: '1px solid rgba(245, 158, 11, 0.45)'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.65rem', flex: '1 1 280px' }}>
                  <AlertTriangle size={22} style={{ color: '#d97706', flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    <strong style={{ fontSize: '0.96rem', color: '#b45309', display: 'block' }}>
                      Emisión en curso o interrumpida — requiere verificación/reconciliación
                    </strong>
                    <p style={{ margin: '0.3rem 0 0 0', fontSize: '0.82rem', color: 'var(--color-text)' }}>
                      Este corte permanece bloqueado en estado <code>EMITTING</code> para prevenir doble facturación fiscal tras una caída de red o tiempo de espera agotado.{' '}
                      {isAdmin
                        ? 'Usa el botón de conciliación para verificar en SIPE si el DTE llegó a registrarse o restablecer el corte a UNBILLED.'
                        : 'Solicita a un administrador verificar y reconciliar el estado directamente contra SIPE.'}
                    </p>
                  </div>
                </div>

                {isAdmin && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleReconcileEmission}
                    disabled={reconciling || isOfflineForDte}
                    style={{
                      backgroundColor: '#d97706',
                      borderColor: '#d97706',
                      color: '#ffffff',
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.45rem'
                    }}
                  >
                    <RefreshCw size={15} className={reconciling ? 'spin' : ''} />
                    <span>{reconciling ? 'Verificando en SIPE...' : 'Verificar / Reconciliar con SIPE'}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* =========================================================================
              TARJETA DE RECIBO OFICIAL DTE (SI YA FUE EMITIDO)
              ========================================================================= */}
          {isAlreadyBilled && (
            <div
              style={{
                padding: '1.1rem 1.25rem',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'rgba(16, 185, 129, 0.08)',
                border: '1px solid rgba(16, 185, 129, 0.35)'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '0.85rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                  <FileCheck2 size={20} style={{ color: '#059669' }} />
                  <strong style={{ fontSize: '0.98rem', color: 'var(--color-text)' }}>
                    Comprobante de Crédito Fiscal Registrado en SIPE
                  </strong>
                  <span className="badge badge-success" style={{ fontSize: '0.7rem' }}>
                    {existingDteInfo.dteStatus}
                  </span>
                </div>

                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() =>
                      handleCopyText(
                        JSON.stringify(existingDteInfo.dtePayload || activePreview.dtePayload, null, 2),
                        'JSON DTE'
                      )
                    }
                    style={{ padding: '0.3rem 0.65rem', fontSize: '0.75rem' }}
                  >
                    <Copy size={13} /> Copiar JSON DTE
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleDownloadJson}
                    style={{ padding: '0.3rem 0.75rem', fontSize: '0.75rem', backgroundColor: '#059669', borderColor: '#059669' }}
                  >
                    <Download size={13} /> Descargar DTE (.json)
                  </button>
                </div>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
                  gap: '0.75rem'
                }}
              >
                {/* Número de Control */}
                <div style={{ padding: '0.65rem 0.85rem', backgroundColor: 'var(--color-card)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--color-border)', minWidth: 0 }}>
                  <div style={{ fontSize: '0.68rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', fontWeight: 700 }}>
                    Número de Control
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.4rem', marginTop: '0.2rem' }}>
                    <code style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--color-primary)', wordBreak: 'break-all' }}>
                      {existingDteInfo.dteNumeroControl || 'Pendiente de asignación'}
                    </code>
                    {existingDteInfo.dteNumeroControl && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        style={{ padding: '2px 5px' }}
                        onClick={() => handleCopyText(existingDteInfo.dteNumeroControl, 'Número de Control')}
                        title="Copiar Número de Control"
                      >
                        <Copy size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Código de Generación */}
                <div style={{ padding: '0.65rem 0.85rem', backgroundColor: 'var(--color-card)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--color-border)' }}>
                  <div style={{ fontSize: '0.68rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', fontWeight: 700 }}>
                    Código de Generación (UUID)
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.4rem', marginTop: '0.2rem' }}>
                    <code style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--color-text)', wordBreak: 'break-all' }}>
                      {existingDteInfo.dteCodigoGeneracion || 'Pendiente'}
                    </code>
                    {existingDteInfo.dteCodigoGeneracion && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        style={{ padding: '2px 5px' }}
                        onClick={() => handleCopyText(existingDteInfo.dteCodigoGeneracion, 'Código de Generación')}
                        title="Copiar Código de Generación"
                      >
                        <Copy size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Sello de Recepción MH */}
                <div style={{ padding: '0.65rem 0.85rem', backgroundColor: 'var(--color-card)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--color-border)' }}>
                  <div style={{ fontSize: '0.68rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', fontWeight: 700 }}>
                    Sello de Recepción MH
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.4rem', marginTop: '0.2rem' }}>
                    <code style={{ fontSize: '0.75rem', color: existingDteInfo.dteSelloRecepcion ? '#059669' : 'var(--color-text-muted)', wordBreak: 'break-all' }}>
                      {existingDteInfo.dteSelloRecepcion || 'En cola / Pre-Factura SIPE'}
                    </code>
                    {existingDteInfo.dteSelloRecepcion && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        style={{ padding: '2px 5px' }}
                        onClick={() => handleCopyText(existingDteInfo.dteSelloRecepcion, 'Sello de Recepción')}
                        title="Copiar Sello de Recepción"
                      >
                        <Copy size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Fecha/Hora de Emisión */}
                <div style={{ padding: '0.65rem 0.85rem', backgroundColor: 'var(--color-card)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--color-border)' }}>
                  <div style={{ fontSize: '0.68rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', fontWeight: 700 }}>
                    Fecha / Hora de Emisión
                  </div>
                  <div style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--color-text)', marginTop: '0.2rem' }}>
                    {existingDteInfo.dteEmittedAt
                      ? new Date(existingDteInfo.dteEmittedAt).toLocaleString('es-SV')
                      : 'Registrado'}
                    {existingDteInfo.sipeSaleId ? ` · Venta #${existingDteInfo.sipeSaleId}` : ''}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* =========================================================================
              2. OPCIONES DE FACTURACIÓN (DTE 03)
              ========================================================================= */}
          {!isAlreadyBilled && !isStuckEmitting && (
            <div
              style={{
                padding: '1rem 1.15rem',
                borderRadius: 'var(--radius)',
                backgroundColor: 'var(--color-surface)',
                border: '1px solid var(--color-border)'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.85rem' }}>
                <CreditCard size={16} style={{ color: 'var(--color-primary)' }} />
                <strong style={{ fontSize: '0.88rem', color: 'var(--color-text)' }}>
                  Configuración de Emisión DTE-03 (Comprobante de Crédito Fiscal)
                </strong>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))',
                  gap: '0.85rem',
                  alignItems: 'end'
                }}
              >
                {/* Condición de Operación */}
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label" style={{ fontSize: '0.76rem', fontWeight: 600 }}>
                    Condición de Operación
                  </label>
                  <select
                    className="form-select"
                    value={condicionOperacion}
                    onChange={(e) => setCondicionOperacion(Number(e.target.value))}
                    style={{ height: '38px', fontSize: '0.83rem' }}
                  >
                    <option value={2}>2 - Crédito (Plazo contractual)</option>
                    <option value={1}>1 - Contado</option>
                  </select>
                </div>

                {/* Días de Crédito */}
                {Number(condicionOperacion) === 2 && (
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.76rem', fontWeight: 600 }}>
                      Días de Crédito (Plazo MH)
                    </label>
                    <select
                      className="form-select"
                      value={diasCredito}
                      onChange={(e) => setDiasCredito(Number(e.target.value))}
                      style={{ height: '38px', fontSize: '0.83rem' }}
                    >
                      <option value={15}>15 días</option>
                      <option value={30}>30 días (Estándar Contrato)</option>
                      <option value={45}>45 días</option>
                      <option value={60}>60 días</option>
                    </select>
                  </div>
                )}

                {/* Modo de Desglose de Ítems (solo para daily_cut) */}
                {cutType === 'daily_cut' && (
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" style={{ fontSize: '0.76rem', fontWeight: 600 }}>
                      Modo de Desglose de Ítems
                    </label>
                    <select
                      className="form-select"
                      value={detailMode}
                      onChange={(e) => setDetailMode(e.target.value)}
                      style={{ height: '38px', fontSize: '0.83rem' }}
                    >
                      <option value="consolidated">Consolidado por Rubro (Cantidad = 1, Cuadre Exacto)</option>
                      <option value="unitary">Detallado por Unidad (Libras / Cestas / Eventos)</option>
                    </select>
                  </div>
                )}

                {/* Modo de Emisión */}
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label" style={{ fontSize: '0.76rem', fontWeight: 600 }}>
                    Modo de Emisión en SIPE
                  </label>
                  <select
                    className="form-select"
                    value={emissionMode}
                    onChange={(e) => setEmissionMode(e.target.value)}
                    style={{ height: '38px', fontSize: '0.83rem' }}
                  >
                    <option value="sipe_api">Emitir DTE 03 en sys.sipesv.com (Producción)</option>
                    <option value="sipe_draft">Registrar Pre-Factura / Contingencia en SIPE</option>
                  </select>
                </div>
              </div>

              {/* Observaciones adicionales */}
              <div className="form-group" style={{ marginTop: '0.8rem', marginBottom: 0 }}>
                <label className="form-label" style={{ fontSize: '0.76rem', fontWeight: 600 }}>
                  Observaciones Adicionales (<code>extension.observaciones</code>)
                </label>
                <input
                  type="text"
                  className="form-input"
                  value={observaciones}
                  onChange={(e) => setObservaciones(e.target.value)}
                  placeholder="Observaciones o referencia del período en el DTE..."
                  style={{ height: '36px', fontSize: '0.82rem' }}
                />
              </div>
            </div>
          )}

          {/* =========================================================================
              3. TABLA DE VISTA PREVIA DEL CUERPO DEL DOCUMENTO (DTE 03)
              ========================================================================= */}
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <Layers size={16} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
                <strong style={{ fontSize: '0.9rem', color: 'var(--color-text)' }}>
                  Vista Previa del Cuerpo del Documento (<code>cuerpoDocumento</code> · Tipo Ítem 2 - Servicio)
                </strong>
                {loadingPreview && (
                  <span style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                    <RefreshCw size={12} className="spin" /> Sincronizando vista previa...
                  </span>
                )}
              </div>
              <span style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                Tributo aplicado: <code>20 (IVA {ivaPercent}%)</code>
              </span>
            </div>

            {activePreview.items.length > 0 && (
              <div className="show-on-mobile" style={{ marginBottom: '0.35rem', fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>
                Desliza horizontalmente la tabla para ver precios unitarios y ventas gravadas ↔
              </div>
            )}

            <div className="table-container table-scroll-both" style={{ margin: 0, border: '1px solid var(--color-border)', borderRadius: 'var(--radius)', boxShadow: 'none' }}>
              <table style={{ width: '100%', minWidth: '680px', fontSize: '0.83rem' }}>
                <thead>
                  <tr style={{ backgroundColor: 'var(--color-surface)' }}>
                    <th style={{ width: '55px', textAlign: 'center' }}>#</th>
                    <th style={{ width: '130px' }}>CÓDIGO</th>
                    <th>DESCRIPCIÓN DEL SERVICIO</th>
                    <th style={{ width: '110px', textAlign: 'right' }}>CANTIDAD</th>
                    <th style={{ width: '120px', textAlign: 'right' }}>PRECIO UNI.</th>
                    <th style={{ width: '130px', textAlign: 'right' }}>VENTA GRAVADA</th>
                  </tr>
                </thead>
                <tbody>
                  {activePreview.items.length === 0 ? (
                    <tr>
                      <td colSpan="6" style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--color-text-muted)' }}>
                        No hay cargos facturables con monto mayor a $0.00 en este corte.
                      </td>
                    </tr>
                  ) : (
                    activePreview.items.map((item) => (
                      <tr key={item.numItem}>
                        <td style={{ textAlign: 'center', fontWeight: 700, color: 'var(--color-text-muted)' }}>
                          {item.numItem}
                        </td>
                        <td>
                          <code
                            style={{
                              fontSize: '0.75rem',
                              padding: '0.15rem 0.45rem',
                              borderRadius: '4px',
                              backgroundColor: 'var(--color-surface)',
                              border: '1px solid var(--color-border)',
                              fontWeight: 600
                            }}
                          >
                            {item.codigo}
                          </code>
                        </td>
                        <td style={{ fontWeight: 500, color: 'var(--color-text)' }}>
                          {item.descripcion}
                        </td>
                        <td style={{ textAlign: 'right', fontFamily: 'monospace' }}>
                          {Number(item.cantidad || 1).toLocaleString('en-US', { maximumFractionDigits: 2 })}
                        </td>
                        <td style={{ textAlign: 'right', fontFamily: 'monospace' }}>
                          ${formatPrice(item.precioUni)}
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--color-primary)', fontFamily: 'monospace' }}>
                          ${formatCurrency(item.ventaGravada)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* =========================================================================
              RESUMEN FISCAL DTE 03 (SUBTOTAL GRAVADO, IVA 13%, TOTAL A PAGAR)
              ========================================================================= */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: '1rem' }}>
            <div style={{ maxWidth: '520px', fontSize: '0.77rem', color: 'var(--color-text-muted)', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <Info size={14} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
                <span>
                  El DTE-03 se transmite vinculado a <strong>Inversiones LIL, S.A. de C.V.</strong> (Sucursal <code>S001</code>) y queda auditado en este corte con bloqueo contra doble facturación.
                </span>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.2rem' }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={handleDownloadJson}
                  style={{ padding: '0.28rem 0.65rem', fontSize: '0.74rem' }}
                >
                  <FileJson size={13} /> Exportar Payload DTE (.json)
                </button>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() =>
                    handleCopyText(
                      JSON.stringify(existingDteInfo?.dtePayload || activePreview.dtePayload, null, 2),
                      'Payload DTE JSON'
                    )
                  }
                  style={{ padding: '0.28rem 0.65rem', fontSize: '0.74rem' }}
                >
                  <Copy size={13} /> Copiar JSON
                </button>
              </div>
            </div>

            <div
              style={{
                minWidth: 'min(100%, 330px)',
                flex: '1 1 280px',
                maxWidth: '440px',
                padding: '1rem 1.25rem',
                borderRadius: 'var(--radius)',
                backgroundColor: 'var(--color-surface)',
                border: '1px solid var(--color-border)',
                borderLeft: '4px solid var(--color-primary)'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.4rem', fontSize: '0.84rem' }}>
                <span style={{ color: 'var(--color-text-light)' }}>Subtotal Gravado:</span>
                <strong style={{ fontFamily: 'monospace' }}>${formatCurrency(activePreview.subtotalGravado)}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.5rem', fontSize: '0.84rem' }}>
                <span style={{ color: 'var(--color-text-light)' }}>IVA ({ivaPercent}% - Tributo 20):</span>
                <strong style={{ fontFamily: 'monospace' }}>${formatCurrency(activePreview.iva13)}</strong>
              </div>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  paddingTop: '0.55rem',
                  borderTop: '2px solid var(--color-primary)',
                  fontSize: '1.1rem'
                }}
              >
                <span style={{ fontWeight: 800, color: 'var(--color-primary)' }}>Total a Pagar (USD):</span>
                <strong style={{ fontWeight: 800, color: 'var(--color-primary)', fontFamily: 'monospace' }}>
                  ${formatCurrency(activePreview.totalPagar)}
                </strong>
              </div>
            </div>
          </div>
          </div>
        </div>

        {/* =========================================================================
            FOOTER DE ACCIONES
            ========================================================================= */}
        <div
          className="modal-shell-footer"
          style={{
            padding: '0.95rem 1.35rem',
            borderTop: '1px solid var(--color-border)',
            backgroundColor: 'var(--color-surface)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '0.75rem'
          }}
        >
          <div style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
            {Number(condicionOperacion) === 2 ? (
              <>
                <Clock size={14} /> Condición: <strong>Crédito a {diasCredito} días</strong>
              </>
            ) : (
              <>
                <CheckCircle2 size={14} /> Condición: <strong>Contado</strong>
              </>
            )}
          </div>

          <div style={{ display: 'flex', gap: '0.65rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-outline"
              onClick={onClose}
              disabled={emitting}
            >
              Cerrar
            </button>

            {!isAlreadyBilled && !isStuckEmitting && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleEmitDte}
                disabled={emitting || activePreview.totalPagar <= 0 || isOfflineForDte}
                title={isOfflineForDte ? 'Requiere conexión activa con el servidor para emitir DTE fiscal' : ''}
                style={{
                  padding: '0.55rem 1.25rem',
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                  backgroundColor: isOfflineForDte ? '#64748b' : '#059669',
                  borderColor: isOfflineForDte ? '#64748b' : '#059669'
                }}
              >
                {emitting ? (
                  <>
                    <RefreshCw size={16} className="spin" />
                    <span>Procesando DTE en SIPE...</span>
                  </>
                ) : (
                  <>
                    <Send size={16} />
                    <span>
                      {emissionMode === 'sipe_api'
                        ? `Emitir DTE-03 ($${formatCurrency(activePreview.totalPagar)})`
                        : `Registrar Pre-Factura SIPE ($${formatCurrency(activePreview.totalPagar)})`}
                    </span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
