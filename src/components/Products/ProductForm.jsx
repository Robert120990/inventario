import React, { useState } from 'react';
import { useInventory } from '../../context/InventoryContext';
import { Save, X } from 'lucide-react';
import { toast } from 'react-hot-toast';

const ProductForm = ({ onCancel, initialData }) => {
  const { addProduct, updateProduct, categories } = useInventory();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formData, setFormData] = useState(initialData || {
    sku: '',
    description: '',
    price: '',
    category: categories && categories.length > 0 ? categories[0] : '',
    stockUnits: 0,
    stockPounds: 0,
    stockBaskets: 0
  });

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    if (!formData.sku || !formData.description || formData.price === '') return;
    if (Number(formData.price) < 0) {
      toast.error('El precio unitario no puede ser negativo.');
      return;
    }

    const dataToSave = {
      ...formData,
      price: Number(formData.price),
      stockUnits: Number(formData.stockUnits),
      stockPounds: Number(formData.stockPounds),
      stockBaskets: Number(formData.stockBaskets)
    };

    setIsSubmitting(true);
    try {
      if (initialData) {
        const res = await updateProduct(initialData.id, dataToSave);
        if (!res?.success) {
          toast.error(res?.message || 'Error al actualizar el producto');
          return;
        }
        toast.success('Producto actualizado exitosamente');
      } else {
        const res = await addProduct(dataToSave);
        if (!res?.success) {
          toast.error(res?.message || 'Error al crear el producto');
          return;
        }
        toast.success('Producto creado exitosamente');
      }

      onCancel(); // Return to list
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div>
      <div className="topbar">
        <h1 className="page-title">{initialData ? 'Editar Producto' : 'Nuevo Producto'}</h1>
        <button className="btn btn-outline" onClick={onCancel}>
          <X size={18} /> Cancelar
        </button>
      </div>

      <div className="card" style={{ width: '100%', maxWidth: '800px', margin: '0 auto' }}>
        <form onSubmit={handleSubmit}>
          <div className="grid grid-cols-2">
            <div className="form-group">
              <label className="form-label">Código (SKU)</label>
              <input 
                type="text" 
                name="sku" 
                className="form-input" 
                value={formData.sku} 
                onChange={handleChange} 
                required 
                placeholder="Ej. ELEC-005"
              />
            </div>
            <div className="form-group">
              <label className="form-label">Categoría</label>
              <select 
                name="category" 
                className="form-select" 
                value={formData.category} 
                onChange={handleChange}
              >
                {categories?.map(cat => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="form-group">
            <label className="form-label">Descripción</label>
            <textarea 
              name="description" 
              className="form-input" 
              value={formData.description} 
              onChange={handleChange} 
              required 
              rows="3"
              placeholder="Descripción detallada del producto..."
            ></textarea>
          </div>

          <div className="form-group" style={{ maxWidth: '320px', width: '100%' }}>
            <label className="form-label">Precio Unitario ($)</label>
            <input 
              type="number" 
              name="price" 
              min="0"
              step="0.001" 
              className="form-input" 
              value={formData.price} 
              onChange={handleChange} 
              required 
            />
          </div>

          {!initialData ? (
            <>
              <h3 style={{ marginTop: '2rem', marginBottom: '1rem', fontSize: '1.125rem', color: 'var(--color-primary)' }}>Stock Inicial</h3>
              <div className="grid grid-cols-3">
                <div className="form-group">
                  <label className="form-label">Unidades</label>
                  <input 
                    type="number" 
                    name="stockUnits" 
                    className="form-input" 
                    value={formData.stockUnits} 
                    onChange={handleChange} 
                    min="0"
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">Libras (Opcional)</label>
                  <input 
                    type="number" 
                    name="stockPounds" 
                    step="0.01"
                    className="form-input" 
                    value={formData.stockPounds} 
                    onChange={handleChange} 
                    min="0"
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">Cestas (Opcional)</label>
                  <input 
                    type="number" 
                    name="stockBaskets" 
                    className="form-input" 
                    value={formData.stockBaskets} 
                    onChange={handleChange} 
                    min="0"
                  />
                </div>
              </div>
            </>
          ) : (
            <div style={{ marginTop: '1.5rem', padding: '1rem', backgroundColor: 'var(--color-surface)', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
              <p style={{ margin: 0, fontSize: '0.875rem', color: 'var(--color-text-light)' }}>
                ℹ️ <strong>Control de Existencias:</strong> Las existencias físicas de este producto están protegidas contra modificaciones directas. Para registrar entradas, salidas o ajustes físicos, utilice los módulos de <strong>Movimientos</strong> o <strong>Conteo de Inventario</strong>.
              </p>
            </div>
          )}

          <div style={{ marginTop: '2rem', display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-outline" onClick={onCancel} disabled={isSubmitting}>Cancelar</button>
            <button type="submit" className="btn btn-primary" disabled={isSubmitting}><Save size={18} /> {isSubmitting ? 'Guardando...' : 'Guardar Producto'}</button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default ProductForm;
