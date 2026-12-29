import React, { useState, useMemo } from 'react';
import { useInventory } from '../../context/InventoryContext';
import { Save, X, Plus, Trash2, Zap, ThermometerSnowflake, AlertTriangle } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { EXTRA_SERVICE_PRESETS, calculateTemperatureService, formatTemperatureDisplay } from '../../utils/contractRates';
import { DatePicker, getLocalDateStr } from '../Common/DatePicker';

const MovementForm = ({ onCancel, initialData }) => {
  const { products, addMovement, updateMovement, documentTypes, currentUser } = useInventory();
  const [error, setError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [highlightedProductIdx, setHighlightedProductIdx] = useState(0);
  const isEditing = Boolean(initialData?.id);
  const fromEmailSubject = initialData?._fromEmailSubject || '';
  
  const [formData, setFormData] = useState(() => {
    if (initialData) {
      return {
        ...initialData,
        auditUser: initialData.auditUser || currentUser?.username || '',
        services: (initialData.services || []).map(s => ({
          description: s.description || '',
          quantity: s.quantity !== undefined ? s.quantity : 1,
          unitPrice: s.unitPrice !== undefined ? s.unitPrice : s.value,
          value: s.value || ''
        })),
        items: (initialData.items || []).map(it => {
          const p = products.find(prod => 
            prod.id === it.productId || 
            String(prod.id) === String(it.productId) || 
            prod.sku === it.productId ||
            (it.sku && prod.sku === it.sku)
          );
          return {
            ...it,
            searchQuery: p ? `${p.sku} - ${p.description}` : (it.searchQuery || (it.sku ? `${it.sku}` : '')),
            showDropdown: false
          };
        })
      };
    }
    return {
      type: 'out',
      equipment: '',
      carrier: '',
      seal: '',
      refType: documentTypes && documentTypes.length > 0 ? documentTypes[0] : 'Factura',
      refNumber: '',
      date: getLocalDateStr(),
      timeStart: '',
      timeEnd: '',
      auditUser: currentUser?.username || '',
      items: [{ productId: '', searchQuery: '', showDropdown: false, temperature: '', qtyUnits: '', qtyPounds: '', qtyBaskets: '' }],
      services: []
    };
  });

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => {
      if (name === 'type' && value === 'out') {
        const cleanedServices = (prev.services || []).filter(
          (s) => !String(s.description || '').toLowerCase().includes('temperatura')
        );
        return { ...prev, [name]: value, services: cleanedServices };
      }
      return { ...prev, [name]: value };
    });
    if (error) setError('');
  };

  const handleItemChange = (index, field, value) => {
    setFormData(prev => ({
      ...prev,
      items: prev.items.map((item, i) => (i === index ? { ...item, [field]: value } : item))
    }));
    if (error) setError('');
  };

  const handleItemFieldsChange = (index, patch) => {
    setFormData(prev => ({
      ...prev,
      items: prev.items.map((item, i) => (i === index ? { ...item, ...patch } : item))
    }));
    if (error) setError('');
  };

  const addItem = () => {
    setFormData(prev => ({
      ...prev,
      items: [...prev.items, { productId: '', searchQuery: '', showDropdown: false, temperature: '', qtyUnits: '', qtyPounds: '', qtyBaskets: '' }]
    }));
  };

  const removeItem = (index) => {
    setFormData(prev => {
      if (prev.items.length === 1) return prev;
      return {
        ...prev,
        items: prev.items.filter((_, i) => i !== index)
      };
    });
  };

  const addService = () => {
    setFormData(prev => ({
      ...prev,
      services: [...prev.services, { description: '', quantity: 1, unitPrice: '', value: '' }]
    }));
  };

  const addPresetService = (presetId) => {
    const preset = EXTRA_SERVICE_PRESETS.find(p => p.id === presetId);
    if (!preset) return;

    setFormData(prev => ({
      ...prev,
      services: [
        ...prev.services,
        {
          description: preset.label,
          quantity: 1,
          unitPrice: preset.unitPrice,
          value: preset.unitPrice
        }
      ]
    }));
    toast.success(`Servicio "${preset.label}" añadido`);
  };

  // Calcular cobro automático por temperatura promedio de todos los productos (> -14°C), SOLO en Entradas (recepción)
  const handleAutoCalculateTemperaturePenalty = () => {
    if (formData.type !== 'in') {
      toast.error('La penalización por temperatura aplica únicamente a movimientos de Entrada (recepción).');
      return;
    }

    const itemsWithTemp = formData.items.filter(it => 
      it.temperature !== '' && it.temperature !== null && !isNaN(Number(it.temperature))
    );

    if (itemsWithTemp.length === 0) {
      toast.error('No se ha especificado la temperatura en los productos de este movimiento.');
      return;
    }

    const totalTemp = itemsWithTemp.reduce((sum, it) => sum + Number(it.temperature), 0);
    const avgTemp = totalTemp / itemsWithTemp.length;
    const formattedDisplay = formatTemperatureDisplay(avgTemp);

    if (avgTemp <= -14) {
      toast(`La temperatura promedio (${formattedDisplay}°C) está dentro del rango permitido (-14°C o menor). No aplica penalización.`, {
        icon: '❄️'
      });
      // Limpiar cualquier cobro previo de temperatura si ahora está en rango
      const cleanServices = formData.services.filter(s => 
        !String(s.description || '').toLowerCase().includes('temperatura')
      );
      if (cleanServices.length !== formData.services.length) {
        setFormData(prev => ({ ...prev, services: cleanServices }));
      }
      return;
    }

    const totalPounds = formData.items.reduce((sum, it) => sum + Number(it.qtyPounds || 0), 0);
    if (totalPounds <= 0) {
      toast.error(`La temperatura promedio (${formattedDisplay}°C) está fuera de rango (> -14°C), pero el movimiento no tiene libras especificadas.`);
      return;
    }

    const service = calculateTemperatureService(avgTemp, totalPounds, true);
    if (!service) {
      toast.error('No se pudo calcular la tarifa para la temperatura promedio.');
      return;
    }

    // Limpiar cobros anteriores de temperatura para evitar duplicados
    const cleanServices = formData.services.filter(s => 
      !String(s.description || '').toLowerCase().includes('temperatura')
    );

    const updatedServices = [...cleanServices, service];
    setFormData(prev => ({ ...prev, services: updatedServices }));

    toast.success(
      `Cobro aplicado: Promedio ${formattedDisplay}°C sobre ${totalPounds.toLocaleString('en-US')} lbs totales ($${service.value.toFixed(2)})`
    );
  };

  // Advertencia en vivo cuando una Entrada supera -14°C sin recargo de temperatura o con recargo desactualizado
  const temperaturePenaltyWarning = useMemo(() => {
    if (formData.type !== 'in') return null;
    const itemsWithTemp = (formData.items || []).filter(
      (it) => it.temperature !== '' && it.temperature !== null && it.temperature !== undefined && !Number.isNaN(Number(it.temperature))
    );
    if (itemsWithTemp.length === 0) return null;

    const avgTemp = itemsWithTemp.reduce((sum, it) => sum + Number(it.temperature), 0) / itemsWithTemp.length;
    const totalPounds = (formData.items || []).reduce((sum, it) => sum + Number(it.qtyPounds || 0), 0);
    const tempServices = (formData.services || []).filter((s) =>
      String(s.description || '').toLowerCase().includes('temperatura')
    );
    const hasTempService = tempServices.length > 0;
    const formattedAvg = formatTemperatureDisplay(avgTemp);

    if (avgTemp > -14 && totalPounds > 0) {
      const expected = calculateTemperatureService(avgTemp, totalPounds, true);
      if (!hasTempService) {
        return {
          kind: 'missing',
          message: `Temperatura promedio (${formattedAvg}°C) fuera de rango (> -14°C) sobre ${totalPounds.toLocaleString('en-US')} lbs sin recargo por temperatura registrado${expected ? ` (estimado: $${expected.value.toFixed(2)})` : ''}.`,
          actionLabel: 'Aplicar cobro temp.'
        };
      }
      if (expected) {
        const currentTotal = tempServices.reduce((sum, s) => sum + Number(s.value || 0), 0);
        if (Math.abs(currentTotal - expected.value) >= 0.01) {
          return {
            kind: 'stale',
            message: `El recargo por temperatura actual ($${currentTotal.toFixed(2)}) podría estar desactualizado frente a ${formattedAvg}°C y ${totalPounds.toLocaleString('en-US')} lbs ($${expected.value.toFixed(2)}).`,
            actionLabel: 'Recalcular cobro'
          };
        }
      }
    } else if (avgTemp <= -14 && hasTempService) {
      return {
        kind: 'unneeded',
        message: `La temperatura promedio (${formattedAvg}°C) está dentro del rango permitido (≤ -14°C), pero hay un recargo por temperatura agregado.`,
        actionLabel: 'Limpiar recargo'
      };
    }

    return null;
  }, [formData.type, formData.items, formData.services]);

  const removeService = (index) => {
    setFormData(prev => ({
      ...prev,
      services: prev.services.filter((_, i) => i !== index)
    }));
  };

  const handleServiceChange = (index, field, value) => {
    setFormData(prev => ({
      ...prev,
      services: prev.services.map((service, i) => {
        if (i !== index) return service;
        const updated = { ...service, [field]: value };
        if (field === 'quantity' || field === 'unitPrice') {
          const rawQ = field === 'quantity' ? value : updated.quantity;
          const rawP = field === 'unitPrice' ? value : updated.unitPrice;
          const q = rawQ === '' || rawQ === null || rawQ === undefined ? 0 : Number(rawQ);
          const p = rawP === '' || rawP === null || rawP === undefined ? 0 : Number(rawP);
          updated.value = Number(((Number.isFinite(q) ? q : 0) * (Number.isFinite(p) ? p : 0)).toFixed(2));
        }
        return updated;
      })
    }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    
    // Validations
    const invalidItem = formData.items.find(it => !it.productId || !it.qtyUnits || Number(it.qtyUnits) <= 0);
    if (invalidItem) {
      setError('Todos los productos deben estar seleccionados y tener cantidad de unidades mayor a 0.');
      return;
    }

    const movementToSave = {
      ...formData,
      _fromEmailSubject: undefined,
      _fromEmailSender: undefined,
      items: formData.items.map(it => ({
        productId: it.productId,
        temperature: it.temperature !== '' && it.temperature !== null ? Number(it.temperature) : null,
        qtyUnits: Number(it.qtyUnits),
        qtyPounds: Number(it.qtyPounds || 0),
        qtyBaskets: Number(it.qtyBaskets || 0)
      })),
      services: formData.services.map(s => {
        const parsedQty = s.quantity === '' || s.quantity === null || s.quantity === undefined ? 0 : Number(s.quantity);
        const parsedVal = Number(s.value || 0);
        const parsedUnit = s.unitPrice === '' || s.unitPrice === null || s.unitPrice === undefined ? parsedVal : Number(s.unitPrice);
        return {
          description: s.description,
          quantity: Number.isFinite(parsedQty) ? parsedQty : 0,
          unitPrice: Number.isFinite(parsedUnit) ? parsedUnit : 0,
          value: Number.isFinite(parsedVal) ? parsedVal : 0
        };
      })
    };

    setIsSubmitting(true);
    try {
      if (isEditing) {
        const res = await updateMovement(initialData.id, movementToSave);
        if (!res?.success) {
          const msg = res?.message || 'Error al actualizar el movimiento.';
          setError(msg);
          toast.error(msg);
          return;
        }
        toast.success('Movimiento actualizado');
      } else {
        const res = await addMovement(movementToSave);
        if (!res?.success) {
          const msg = res?.message || 'Error al registrar el movimiento.';
          setError(msg);
          toast.error(msg);
          return;
        }
        toast.success('Movimiento registrado exitosamente');
      }

      onCancel();
    } finally {
      setIsSubmitting(false);
    }
  };

  // Close dropdowns when clicking outside
  const closeAllDropdowns = () => {
    setFormData(prev => ({
      ...prev,
      items: prev.items.map(it => ({ ...it, showDropdown: false }))
    }));
  };

  return (
    <div onClick={closeAllDropdowns}>
      <div className="topbar">
        <h1 className="page-title">{isEditing ? 'Editar Movimiento' : 'Registrar Movimiento'}</h1>
        <button className="btn btn-outline" onClick={onCancel}>
          <X size={18} /> Cancelar
        </button>
      </div>

      {fromEmailSubject && !isEditing && (
        <div
          style={{
            marginBottom: '1rem',
            padding: '0.75rem 1rem',
            borderRadius: 'var(--radius)',
            backgroundColor: 'rgba(var(--color-primary-rgb, 0, 103, 192), 0.1)',
            border: '1px solid rgba(var(--color-primary-rgb, 0, 103, 192), 0.28)',
            fontSize: '0.84rem',
            color: 'var(--color-text)'
          }}
        >
          <strong>Prellenado desde correo:</strong> &ldquo;{fromEmailSubject}&rdquo;. Verifica los productos detectados, cantidades y temperaturas antes de guardar.
        </div>
      )}

      {error && (
        <div style={{ backgroundColor: 'var(--color-danger)', color: 'var(--color-on-danger, #ffffff)', padding: '1rem', borderRadius: 'var(--radius)', marginBottom: '1.5rem' }}>
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit} className="card">
        
        {/* Section 1: General & Documento */}
        <div style={{ marginBottom: '2.5rem' }}>
          <h3 style={{ fontSize: '1.125rem', color: 'var(--color-primary)', borderBottom: '2px solid var(--color-border)', paddingBottom: '0.5rem', marginBottom: '1.5rem' }}>
            Información General
          </h3>
          <div className="grid grid-cols-3" style={{ marginBottom: '1rem' }}>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Tipo de Movimiento</label>
              <div style={{ display: 'flex', gap: '1rem', marginTop: '0.5rem' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', fontWeight: formData.type === 'in' ? 'bold' : 'normal', color: formData.type === 'in' ? 'var(--color-success)' : 'inherit' }}>
                  <input type="radio" name="type" value="in" checked={formData.type === 'in'} onChange={handleChange} /> Entrada
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', fontWeight: formData.type === 'out' ? 'bold' : 'normal', color: formData.type === 'out' ? 'var(--color-danger)' : 'inherit' }}>
                  <input type="radio" name="type" value="out" checked={formData.type === 'out'} onChange={handleChange} /> Salida
                </label>
              </div>
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <DatePicker
                label="Fecha del Movimiento"
                value={formData.date}
                onChange={(val) => {
                  setFormData(prev => ({ ...prev, date: val }));
                  if (error) setError('');
                }}
                required
              />
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Usuario Auditor</label>
              <input type="text" name="auditUser" className="form-input" value={formData.auditUser} readOnly disabled style={{ backgroundColor: 'var(--color-bg)', cursor: 'not-allowed', color: 'var(--color-text-light)' }} />
            </div>
          </div>
          <div className="grid grid-cols-2">
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Tipo de Documento</label>
              <select name="refType" className="form-select" value={formData.refType} onChange={handleChange}>
                {documentTypes?.map(docType => (
                  <option key={docType} value={docType}>{docType}</option>
                ))}
              </select>
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Número de Documento</label>
              <input type="text" name="refNumber" className="form-input" value={formData.refNumber} onChange={handleChange} placeholder="Ej. FAC-00123" required />
            </div>
          </div>
        </div>

        {/* Section 2: Logística */}
        <div style={{ marginBottom: '2.5rem' }}>
          <h3 style={{ fontSize: '1.125rem', color: 'var(--color-primary)', borderBottom: '2px solid var(--color-border)', paddingBottom: '0.5rem', marginBottom: '1.5rem' }}>
            Logística y Transporte
          </h3>
          <div className="grid grid-cols-3" style={{ marginBottom: '1rem' }}>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Transportista</label>
              <input type="text" name="carrier" className="form-input" value={formData.carrier} onChange={handleChange} placeholder="Nombre del chofer o empresa" required />
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Equipo / Placa</label>
              <input type="text" name="equipment" className="form-input" value={formData.equipment} onChange={handleChange} placeholder="Placa o ID del camión" required />
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">N° de Marchamo</label>
              <input type="text" name="seal" className="form-input" value={formData.seal} onChange={handleChange} placeholder="Sello de seguridad (Opc.)" />
            </div>
          </div>
          <div className="grid grid-cols-2">
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Hora de Inicio (Carga/Descarga)</label>
              <input type="time" name="timeStart" className="form-input" value={formData.timeStart} onChange={handleChange} required />
            </div>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Hora de Finalización</label>
              <input type="time" name="timeEnd" className="form-input" value={formData.timeEnd} onChange={handleChange} required />
            </div>
          </div>
        </div>

        {/* Section 3: Productos */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', flexWrap: 'wrap', gap: '0.5rem', borderBottom: '2px solid var(--color-border)', paddingBottom: '0.5rem', marginBottom: '1.5rem' }}>
            <h3 style={{ fontSize: '1.125rem', color: 'var(--color-primary)', margin: 0 }}>
              Selección de Productos
            </h3>
            <button type="button" className="btn btn-outline" onClick={addItem} style={{ fontSize: '0.875rem', padding: '0.25rem 0.75rem' }}>
              <Plus size={16} /> Agregar Fila
            </button>
          </div>

          {formData.items.map((item, index) => {
            const q = String(item.searchQuery || '').toLowerCase();
            const filteredProducts = products.filter(p => 
              String(p?.sku || '').toLowerCase().includes(q) || 
              String(p?.description || '').toLowerCase().includes(q)
            );

            return (
              <div key={index} style={{ backgroundColor: 'var(--color-bg)', padding: '1rem', borderRadius: 'var(--radius)', marginBottom: '1rem', position: 'relative' }}>
                {formData.items.length > 1 && (
                  <button type="button" onClick={() => removeItem(index)} style={{ position: 'absolute', top: '1rem', right: '1rem', background: 'none', border: 'none', color: 'var(--color-danger)', cursor: 'pointer' }} title="Eliminar fila">
                    <Trash2 size={16} />
                  </button>
                )}
                
                <div className="product-item-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: '0.85rem', marginBottom: '0.5rem', paddingRight: formData.items.length > 1 ? '2rem' : 0 }}>
                    <div className="form-group" style={{ position: 'relative', marginBottom: 0 }} onClick={e => e.stopPropagation()}>
                      <label className="form-label">Producto {index + 1}</label>
                      <input 
                        type="text" 
                        className="form-input" 
                        role="combobox"
                        aria-expanded={Boolean(item.showDropdown)}
                        aria-autocomplete="list"
                        aria-controls={`movement-product-listbox-${index}`}
                        placeholder="Escribe código o nombre para buscar..." 
                        value={item.searchQuery}
                        onChange={(e) => {
                          setHighlightedProductIdx(0);
                          handleItemFieldsChange(index, {
                            searchQuery: e.target.value,
                            productId: '',
                            showDropdown: true
                          });
                        }}
                        onFocus={() => {
                          setHighlightedProductIdx(0);
                          setFormData(prev => ({
                            ...prev,
                            items: prev.items.map((it, i) => ({ ...it, showDropdown: i === index }))
                          }));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'ArrowDown') {
                            e.preventDefault();
                            if (!item.showDropdown) {
                              setHighlightedProductIdx(0);
                              handleItemFieldsChange(index, { showDropdown: true });
                            } else if (filteredProducts.length > 0) {
                              setHighlightedProductIdx((prev) => (prev + 1) % filteredProducts.length);
                            }
                          } else if (e.key === 'ArrowUp') {
                            e.preventDefault();
                            if (item.showDropdown && filteredProducts.length > 0) {
                              setHighlightedProductIdx((prev) => (prev - 1 + filteredProducts.length) % filteredProducts.length);
                            }
                          } else if (e.key === 'Enter' && item.showDropdown) {
                            e.preventDefault();
                            const chosen = filteredProducts[highlightedProductIdx] || filteredProducts[0];
                            if (chosen) {
                              handleItemFieldsChange(index, {
                                searchQuery: `${chosen.sku} - ${chosen.description}`,
                                productId: chosen.id,
                                showDropdown: false
                              });
                            }
                          } else if (e.key === 'Escape' && item.showDropdown) {
                            e.preventDefault();
                            handleItemFieldsChange(index, { showDropdown: false });
                          }
                        }}
                      />
                      {item.showDropdown && (
                        <div
                          id={`movement-product-listbox-${index}`}
                          role="listbox"
                          style={{ position: 'absolute', top: '100%', left: 0, right: 0, backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius)', maxHeight: '200px', overflowY: 'auto', zIndex: 10, boxShadow: 'var(--shadow-lg)' }}
                        >
                          {filteredProducts.map((p, optIdx) => {
                            const isActiveOption = optIdx === highlightedProductIdx;
                            return (
                              <div 
                                key={p.id} 
                                role="option"
                                aria-selected={isActiveOption}
                                style={{
                                  padding: '0.75rem',
                                  cursor: 'pointer',
                                  borderBottom: '1px solid var(--color-border)',
                                  backgroundColor: isActiveOption ? 'var(--color-bg)' : 'transparent'
                                }}
                                onClick={() => {
                                  handleItemFieldsChange(index, {
                                    searchQuery: `${p.sku} - ${p.description}`,
                                    productId: p.id,
                                    showDropdown: false
                                  });
                                }}
                                onMouseEnter={() => setHighlightedProductIdx(optIdx)}
                              >
                                <strong>{p.sku}</strong> - {p.description} <span style={{ fontSize: '0.75rem', color: 'var(--color-text-light)', marginLeft: '0.5rem' }}>(Stock: {p.stockUnits})</span>
                              </div>
                            );
                          })}
                          {filteredProducts.length === 0 && <div style={{ padding: '0.75rem', color: 'var(--color-text-light)' }}>Sin resultados</div>}
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 110px), 1fr))', gap: '0.5rem' }}>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label" style={{ fontSize: '0.75rem' }}>Temp °C</label>
                        <input type="number" step="0.1" className="form-input" value={item.temperature} onChange={(e) => handleItemChange(index, 'temperature', e.target.value)} placeholder="-18.0" />
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label" style={{ fontSize: '0.75rem' }}>Unidades</label>
                        <input type="number" className="form-input" value={item.qtyUnits} onChange={(e) => handleItemChange(index, 'qtyUnits', e.target.value)} required min="1" />
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label" style={{ fontSize: '0.75rem' }}>Libras</label>
                        <input type="number" step="0.01" className="form-input" value={item.qtyPounds} onChange={(e) => handleItemChange(index, 'qtyPounds', e.target.value)} min="0" />
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label" style={{ fontSize: '0.75rem' }}>Cestas</label>
                        <input type="number" className="form-input" value={item.qtyBaskets} onChange={(e) => handleItemChange(index, 'qtyBaskets', e.target.value)} min="0" />
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
        </div>

        {/* Section 4: Servicios Extraordinarios */}
        <div style={{ marginTop: '2.5rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', borderBottom: '2px solid var(--color-border)', paddingBottom: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div>
              <h3 style={{ fontSize: '1.125rem', color: 'var(--color-primary)', margin: 0 }}>
                Servicios Extraordinarios (Contrato 2025-2026)
              </h3>
              <p style={{ margin: '0.25rem 0 0 0', fontSize: '0.75rem', color: 'var(--color-text-light)' }}>
                Agrega cobros de maniobras, horas extras o penalización por temperatura fuera de rango.
              </p>
            </div>
            
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button 
                type="button" 
                className="btn btn-outline" 
                disabled={formData.type !== 'in'}
                onClick={handleAutoCalculateTemperaturePenalty} 
                style={{
                  fontSize: '0.8rem',
                  padding: '0.35rem 0.65rem',
                  borderColor: 'var(--color-primary)',
                  color: 'var(--color-primary)',
                  opacity: formData.type !== 'in' ? 0.5 : 1,
                  cursor: formData.type !== 'in' ? 'not-allowed' : 'pointer'
                }}
                title={formData.type === 'in'
                  ? 'Calcula automáticamente el cobro por producto recibido con temp > -14°C'
                  : 'La penalización automática por temperatura aplica solo en movimientos de Entrada'}
              >
                <ThermometerSnowflake size={15} /> Cobro Temp. Auto
              </button>
              <button type="button" className="btn btn-outline" onClick={addService} style={{ fontSize: '0.8rem', padding: '0.35rem 0.65rem' }}>
                <Plus size={15} /> Servicio Personalizado
              </button>
            </div>
          </div>

          {/* Advertencia de recargo por temperatura faltante o desactualizado */}
          {temperaturePenaltyWarning && (
            <div
              role="alert"
              style={{
                marginBottom: '1rem',
                padding: '0.75rem 0.95rem',
                borderRadius: 'var(--radius)',
                backgroundColor: 'var(--color-warning-bg, rgba(245, 158, 11, 0.12))',
                border: '1px solid var(--color-warning, #f59e0b)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                flexWrap: 'wrap',
                fontSize: '0.82rem'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flex: '1 1 220px', minWidth: 0 }}>
                <AlertTriangle size={16} style={{ color: 'var(--color-warning, #d97706)', flexShrink: 0 }} />
                <span>{temperaturePenaltyWarning.message}</span>
              </div>
              <button
                type="button"
                className="btn btn-outline"
                onClick={handleAutoCalculateTemperaturePenalty}
                style={{ fontSize: '0.76rem', padding: '0.28rem 0.65rem', borderColor: 'var(--color-warning, #d97706)', color: 'var(--color-text)' }}
              >
                <ThermometerSnowflake size={14} /> {temperaturePenaltyWarning.actionLabel}
              </button>
            </div>
          )}

          {/* Presets rápidos del contrato */}
          <div style={{ marginBottom: '1.25rem', padding: '0.75rem', backgroundColor: 'var(--color-bg)', borderRadius: 'var(--radius)', border: '1px dashed var(--color-border)' }}>
            <div style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--color-text-light)', marginBottom: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
              <Zap size={13} style={{ color: 'var(--color-primary)' }} /> Tarifas Rápidas del Contrato:
            </div>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              {EXTRA_SERVICE_PRESETS.map(preset => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => addPresetService(preset.id)}
                  style={{
                    fontSize: '0.75rem',
                    padding: '0.25rem 0.6rem',
                    borderRadius: '4px',
                    border: '1px solid var(--color-border)',
                    backgroundColor: 'var(--color-surface)',
                    color: 'var(--color-text)',
                    cursor: 'pointer'
                  }}
                  title={`Añadir ${preset.label} ($${preset.unitPrice.toFixed(2)})`}
                >
                  + {preset.label.split('(')[0].trim()} (${preset.unitPrice.toFixed(0)})
                </button>
              ))}
            </div>
          </div>

          {formData.services.length === 0 ? (
            <p style={{ color: 'var(--color-text-light)', fontSize: '0.875rem', fontStyle: 'italic' }}>No se han agregado servicios a este movimiento.</p>
          ) : (
            <div className="grid grid-cols-1" style={{ gap: '0.75rem' }}>
              {formData.services.map((service, sIndex) => (
                <div key={sIndex} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 140px), 1fr))', gap: '0.75rem', alignItems: 'end', backgroundColor: 'var(--color-bg)', padding: '0.85rem', borderRadius: 'var(--radius)', position: 'relative' }}>
                  <div style={{ gridColumn: '1 / -1' }}>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Descripción del Servicio</label>
                    <input 
                      type="text" 
                      className="form-input" 
                      placeholder="Descripción (ej. Descarga de Rastra)" 
                      value={service.description}
                      onChange={(e) => handleServiceChange(sIndex, 'description', e.target.value)}
                      required
                      style={{ marginBottom: 0 }}
                    />
                  </div>
                  <div>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Cantidad / Lbs</label>
                    <input 
                      type="number" 
                      step="any"
                      className="form-input" 
                      placeholder="1" 
                      value={service.quantity !== undefined ? service.quantity : ''}
                      onChange={(e) => handleServiceChange(sIndex, 'quantity', e.target.value)}
                      title="Cantidad o Libras"
                      style={{ marginBottom: 0 }}
                    />
                  </div>
                  <div>
                    <label className="form-label" style={{ fontSize: '0.75rem' }}>Precio Unit. ($)</label>
                    <input 
                      type="number" 
                      step="0.001"
                      className="form-input" 
                      placeholder="0.00" 
                      value={service.unitPrice !== undefined ? service.unitPrice : ''}
                      onChange={(e) => handleServiceChange(sIndex, 'unitPrice', e.target.value)}
                      title="Precio Unitario"
                      style={{ marginBottom: 0 }}
                    />
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'flex-end' }}>
                    <div style={{ flex: 1 }}>
                      <label className="form-label" style={{ fontSize: '0.75rem' }}>Total ($)</label>
                      <input 
                        type="number" 
                        step="0.01"
                        className="form-input" 
                        placeholder="Total $" 
                        value={service.value}
                        onChange={(e) => handleServiceChange(sIndex, 'value', e.target.value)}
                        required
                        title="Total en Dólares"
                        style={{ marginBottom: 0, fontWeight: 'bold' }}
                      />
                    </div>
                    <button type="button" className="btn btn-danger" onClick={() => removeService(sIndex)} style={{ padding: '0.55rem', height: '42px', flexShrink: 0 }} title="Eliminar servicio">
                      <Trash2 size={16} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div style={{ marginTop: '2rem', paddingTop: '1.5rem', borderTop: '1px solid var(--color-border)', display: 'flex', justifyContent: 'flex-end', gap: '1rem' }}>
          <button type="button" className="btn btn-outline" onClick={onCancel} disabled={isSubmitting}>Cancelar</button>
          <button type="submit" className="btn btn-primary" disabled={isSubmitting}><Save size={18} /> {isSubmitting ? 'Guardando...' : 'Guardar Movimiento'}</button>
        </div>
      </form>
    </div>
  );
};

export default MovementForm;
