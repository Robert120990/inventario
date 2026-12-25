import React, { useMemo, useState, useEffect } from 'react';
import { useInventory } from '../../context/InventoryContext';
import { Plus, Download, Search, SlidersHorizontal, X, FileSpreadsheet, Printer, ChevronLeft, ChevronRight } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { exportProductos } from '../../utils/exportManager';
import ProductForm from './ProductForm';
import { formatPrice } from '../../utils/formatUtils';
import { confirmAction } from '../Common/ConfirmDialog';

const ProductExcelImportModal = React.lazy(() => import('./ProductExcelImportModal'));
const ProductLabelModal = React.lazy(() => import('./ProductLabelModal'));

const normalizeSearchText = (value) => String(value ?? '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const matchesSearchTerms = (product, searchTerm) => {
  const queryTerms = normalizeSearchText(searchTerm).split(/\s+/).filter(Boolean);
  if (queryTerms.length === 0) return true;

  const productTerms = normalizeSearchText(
    [product.sku, product.description, product.category].filter(Boolean).join(' ')
  ).split(/\s+/).filter(Boolean);

  return queryTerms.every((queryTerm) =>
    productTerms.some((productTerm) => productTerm.startsWith(queryTerm))
  );
};

const number = (value) => Number(value) || 0;

const ProductList = () => {
  const { products, deleteProduct, categories, categoryUnits, getEntitySyncState, canCreate, canEdit, canDelete, canExport } = useInventory();
  const [isAdding, setIsAdding] = useState(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState(null);
  const [labelProduct, setLabelProduct] = useState(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [unitFilter, setUnitFilter] = useState('all');
  const [stockFilter, setStockFilter] = useState('all');
  const [minPrice, setMinPrice] = useState('');
  const [maxPrice, setMaxPrice] = useState('');
  const [sortBy, setSortBy] = useState('sku-asc');
  const [pageSize, setPageSize] = useState(25);
  const [currentPage, setCurrentPage] = useState(1);
  const allowCreate = canCreate('products');
  const allowEdit = canEdit('products');
  const allowDelete = canDelete('products');
  const allowExport = canExport('products');
  const showActions = true;

  useEffect(() => {
    if (!isAdding) return undefined;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setIsAdding(false);
        setEditingProduct(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isAdding]);

  const filteredProducts = useMemo(() => {
    const minimum = minPrice === '' ? null : Number(minPrice);
    const maximum = maxPrice === '' ? null : Number(maxPrice);

    return products.filter((product) => {
      const matchesText = matchesSearchTerms(product, searchTerm);
      const unitType = categoryUnits?.[product.category] || 'units';
      const totalStock = number(product.stockUnits) + number(product.stockPounds) + number(product.stockBaskets);
      const price = number(product.price);

      return matchesText
        && (categoryFilter === 'all' || product.category === categoryFilter)
        && (unitFilter === 'all' || unitType === unitFilter)
        && (stockFilter === 'all'
          || (stockFilter === 'available' && totalStock > 0)
          || (stockFilter === 'empty' && totalStock <= 0))
        && (minimum === null || price >= minimum)
        && (maximum === null || price <= maximum);
    }).sort((a, b) => {
      if (sortBy === 'sku-asc') return String(a.sku || '').localeCompare(String(b.sku || ''), undefined, { numeric: true });
      if (sortBy === 'sku-desc') return String(b.sku || '').localeCompare(String(a.sku || ''), undefined, { numeric: true });
      if (sortBy === 'description-asc') return (a.description || '').localeCompare(b.description || '');
      if (sortBy === 'price-asc') return number(a.price) - number(b.price);
      if (sortBy === 'price-desc') return number(b.price) - number(a.price);
      if (sortBy === 'stock-desc') {
        const stockA = number(a.stockUnits) + number(a.stockPounds) + number(a.stockBaskets);
        const stockB = number(b.stockUnits) + number(b.stockPounds) + number(b.stockBaskets);
        return stockB - stockA;
      }
      return 0;
    });
  }, [products, searchTerm, categoryFilter, unitFilter, stockFilter, minPrice, maxPrice, sortBy, categoryUnits]);

  const hasActiveFilters = Boolean(searchTerm || categoryFilter !== 'all' || unitFilter !== 'all'
    || stockFilter !== 'all' || minPrice !== '' || maxPrice !== '' || sortBy !== 'sku-asc');

  const isAllPages = pageSize === 'all';
  const totalPages = isAllPages ? 1 : Math.max(1, Math.ceil(filteredProducts.length / Number(pageSize || 25)));
  const safePage = Math.min(Math.max(1, currentPage), totalPages);
  const paginatedProducts = useMemo(() => {
    if (isAllPages) return filteredProducts;
    const size = Number(pageSize || 25);
    const start = (safePage - 1) * size;
    return filteredProducts.slice(start, start + size);
  }, [filteredProducts, isAllPages, pageSize, safePage]);

  // Reiniciar a la página 1 cuando cambien búsqueda, filtros o criterio de orden
  React.useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, categoryFilter, unitFilter, stockFilter, minPrice, maxPrice, sortBy]);

  const clearFilters = () => {
    setSearchTerm('');
    setCategoryFilter('all');
    setUnitFilter('all');
    setStockFilter('all');
    setMinPrice('');
    setMaxPrice('');
    setSortBy('sku-asc');
    setCurrentPage(1);
  };

  const handleExportXlsx = async () => {
    try {
      await exportProductos({
        products: filteredProducts,
        categoryUnits,
        format: 'xlsx'
      });
      toast.success(`${filteredProducts.length} producto(s) exportado(s) a Excel (.xlsx)`);
    } catch (err) {
      console.error(err);
      toast.error('Error al exportar a Excel: ' + err.message);
    }
  };

  const handleExportCsv = async () => {
    try {
      await exportProductos({
        products: filteredProducts,
        categoryUnits,
        format: 'csv'
      });
      toast.success(`${filteredProducts.length} producto(s) exportado(s) a CSV`);
    } catch (err) {
      console.error(err);
      toast.error('Error al exportar a CSV: ' + err.message);
    }
  };

  return (
    <div>
      <div className="topbar">
        <h1 className="page-title">Productos</h1>
        <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
          {allowExport && (
            <>
              <button className="btn btn-primary" onClick={handleExportXlsx} disabled={filteredProducts.length === 0} title="Exportar catálogo a Microsoft Excel">
                <FileSpreadsheet size={18} /> Exportar Excel (.xlsx)
              </button>
              <button className="btn btn-outline" onClick={handleExportCsv} disabled={filteredProducts.length === 0} title="Exportar catálogo a CSV estructurado">
                <Download size={18} /> Exportar CSV
              </button>
            </>
          )}
          {(allowCreate || allowEdit) && (
            <button className="btn btn-outline" onClick={() => setIsImportModalOpen(true)} title="Actualizar precios o crear productos desde Excel">
              <FileSpreadsheet size={18} style={{ color: 'var(--color-success)' }} /> Importar Excel
            </button>
          )}
          {allowCreate && (
            <button className="btn btn-primary" onClick={() => { setEditingProduct(null); setIsAdding(true); }}>
              <Plus size={18} /> Nuevo Producto
            </button>
          )}
        </div>
      </div>

      <div className="card" style={{ marginBottom: '1.5rem', padding: '1rem 1.25rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '1rem', color: 'var(--color-primary)', fontWeight: 600 }}>
          <SlidersHorizontal size={18} /> Búsqueda avanzada
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))', gap: '0.75rem', alignItems: 'end' }}>
          <div className="form-group" style={{ marginBottom: 0, gridColumn: '1 / -1' }}>
            <label className="form-label" htmlFor="product-search">Código o descripción</label>
            <div style={{ position: 'relative' }}>
              <Search size={18} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-light)' }} />
              <input id="product-search" type="search" className="form-input" placeholder="Ej. Poll agridulc, 10125..." value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)} style={{ paddingLeft: '2.5rem', marginBottom: 0 }} />
            </div>
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor="category-filter">Categoría</label>
            <select id="category-filter" className="form-select" value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
              <option value="all">Todas</option>
              {categories?.map((category) => <option key={category} value={category}>{category}</option>)}
            </select>
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor="unit-filter">Unidad de control</label>
            <select id="unit-filter" className="form-select" value={unitFilter} onChange={(event) => setUnitFilter(event.target.value)}>
              <option value="all">Todas</option>
              <option value="units">Unidades</option>
              <option value="pounds">Libras</option>
              <option value="baskets">Cestas</option>
            </select>
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor="stock-filter">Disponibilidad</label>
            <select id="stock-filter" className="form-select" value={stockFilter} onChange={(event) => setStockFilter(event.target.value)}>
              <option value="all">Todo el inventario</option>
              <option value="available">Con existencias</option>
              <option value="empty">Sin existencias</option>
            </select>
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor="min-price">Precio mínimo ($)</label>
            <input id="min-price" type="number" min="0" step="0.001" className="form-input" value={minPrice}
              onChange={(event) => setMinPrice(event.target.value)} placeholder="0.000" />
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor="max-price">Precio máximo ($)</label>
            <input id="max-price" type="number" min="0" step="0.001" className="form-input" value={maxPrice}
              onChange={(event) => setMaxPrice(event.target.value)} placeholder="Sin límite" />
          </div>

          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor="sort-products">Ordenar por</label>
            <select id="sort-products" className="form-select" value={sortBy} onChange={(event) => setSortBy(event.target.value)}>
              <option value="sku-asc">Código: ascendente</option>
              <option value="sku-desc">Código: descendente</option>
              <option value="description-asc">Descripción: A-Z</option>
              <option value="price-asc">Precio: menor a mayor</option>
              <option value="price-desc">Precio: mayor a menor</option>
              <option value="stock-desc">Mayor existencia</option>
            </select>
          </div>

          <button className="btn btn-outline" type="button" onClick={clearFilters} disabled={!hasActiveFilters} style={{ justifySelf: 'start' }}>
            <X size={17} /> Limpiar filtros
          </button>
        </div>

        <div style={{ marginTop: '1rem', fontSize: '0.875rem', color: 'var(--color-text-light)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }} aria-live="polite">
          <span>
            Mostrando <strong>{paginatedProducts.length}</strong> de <strong>{filteredProducts.length}</strong> producto(s) filtrado(s) (Catálogo: {products.length})
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
            <label htmlFor="products-page-size" style={{ fontSize: '0.78rem' }}>Por página:</label>
            <select
              id="products-page-size"
              className="form-select"
              value={String(pageSize)}
              onChange={(e) => {
                const v = e.target.value;
                setPageSize(v === 'all' ? 'all' : Number(v));
                setCurrentPage(1);
              }}
              style={{ width: 'auto', marginBottom: 0, minHeight: '32px', padding: '0.2rem 0.55rem', fontSize: '0.8rem' }}
            >
              <option value="25">25</option>
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="all">Todos</option>
            </select>
          </div>
        </div>
      </div>

      <div className="card" style={{ padding: '0' }}>
        <div className="table-container" style={{ border: 'none', boxShadow: 'none' }}>
          <table>
            <thead>
              <tr>
                <th>Código (SKU)</th><th>Descripción</th><th>Categoría</th><th>Precio</th>
                <th>Stock (Unidades)</th><th>Stock (Libras)</th><th>Stock (Cestas)</th>
                {showActions && <th>Acciones</th>}
              </tr>
            </thead>
            <tbody>
              {filteredProducts.length === 0 ? (
                <tr>
                  <td colSpan={showActions ? 8 : 7} style={{ textAlign: 'center', padding: '2rem' }}>
                    {hasActiveFilters ? 'No se encontraron productos con los filtros seleccionados.' : 'No hay productos registrados.'}
                  </td>
                </tr>
              ) : paginatedProducts.map((product) => {
                const syncInfo = typeof getEntitySyncState === 'function'
                  ? getEntitySyncState('products', product.id)
                  : { state: 'synced' };
                return (
                <tr key={product.id}>
                  <td style={{ fontWeight: '500' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <span>{product.sku}</span>
                      {syncInfo.state === 'conflict' ? (
                        <span
                          title={syncInfo.operation?.error || 'Conflicto al sincronizar este producto'}
                          style={{
                            fontSize: '0.65rem',
                            padding: '0.08rem 0.4rem',
                            borderRadius: '999px',
                            backgroundColor: 'var(--color-danger-bg)',
                            color: 'var(--color-danger)',
                            fontWeight: 700
                          }}
                        >
                          Requiere revisión
                        </span>
                      ) : syncInfo.state === 'pending' ? (
                        <span
                          title="Cambio local pendiente de sincronizar con el servidor"
                          style={{
                            fontSize: '0.65rem',
                            padding: '0.08rem 0.4rem',
                            borderRadius: '999px',
                            backgroundColor: 'var(--color-warning-bg)',
                            color: 'var(--color-warning)',
                            fontWeight: 700
                          }}
                        >
                          Pendiente
                        </span>
                      ) : (
                        <span
                          title="Sincronizado con el servidor central"
                          style={{
                            fontSize: '0.63rem',
                            padding: '0.06rem 0.36rem',
                            borderRadius: '999px',
                            backgroundColor: 'var(--color-success-bg)',
                            color: 'var(--color-success)',
                            fontWeight: 600
                          }}
                        >
                          Sincronizado
                        </span>
                      )}
                    </div>
                  </td>
                  <td>{product.description}</td><td>{product.category}</td>
                  <td>${formatPrice(product.price)}</td>
                  <td style={{ textAlign: 'center' }}>{product.stockUnits}</td>
                  <td>{product.stockPounds}</td><td>{product.stockBaskets}</td>
                  {showActions && (
                    <td>
                      <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                        <button
                          type="button"
                          onClick={() => setLabelProduct(product)}
                          className="btn btn-outline"
                          style={{ padding: '0.25rem 0.5rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem', color: 'var(--color-primary)', borderColor: 'var(--color-primary)' }}
                          title="Imprimir Etiqueta de Precio y Código de Barras"
                        >
                          <Printer size={15} /> Etiqueta
                        </button>
                        {allowEdit && (
                          <button onClick={() => { setEditingProduct(product); setIsAdding(true); }} className="btn btn-outline" style={{ padding: '0.25rem 0.5rem' }}>Editar</button>
                        )}
                        {allowDelete && (
                          <button onClick={async () => {
                            const confirmed = await confirmAction({
                              title: 'Eliminar producto',
                              message: '¿Seguro que deseas eliminar este producto?',
                              confirmLabel: 'Eliminar',
                              variant: 'danger'
                            });
                            if (confirmed) {
                              const res = await deleteProduct(product.id);
                              if (res?.success) {
                                toast.success('Producto eliminado');
                              } else {
                                toast.error(res?.message || 'No se pudo eliminar el producto');
                              }
                            }
                          }} className="btn btn-danger" style={{ padding: '0.25rem 0.5rem' }}>Eliminar</button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!isAllPages && totalPages > 1 && (
          <div style={{ padding: '0.75rem 1rem', borderTop: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem', backgroundColor: 'var(--color-surface)' }}>
            <span style={{ fontSize: '0.8rem', color: 'var(--color-text-light)' }}>
              Página <strong>{safePage}</strong> de <strong>{totalPages}</strong>
            </span>
            <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
              <button
                type="button"
                className="btn btn-outline"
                disabled={safePage <= 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                style={{ fontSize: '0.78rem', padding: '0.32rem 0.65rem' }}
              >
                <ChevronLeft size={14} /> Anterior
              </button>
              <button
                type="button"
                className="btn btn-outline"
                disabled={safePage >= totalPages}
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                style={{ fontSize: '0.78rem', padding: '0.32rem 0.65rem' }}
              >
                Siguiente <ChevronRight size={14} />
              </button>
            </div>
          </div>
        )}
      </div>

      {isAdding && (
        <div
          className="modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setIsAdding(false);
              setEditingProduct(null);
            }
          }}
        >
          <div
            className="modal-content"
            role="dialog"
            aria-modal="true"
            aria-label={editingProduct ? 'Editar Producto' : 'Nuevo Producto'}
          >
            <ProductForm onCancel={() => { setIsAdding(false); setEditingProduct(null); }} initialData={editingProduct} />
          </div>
        </div>
      )}

      {isImportModalOpen && (
        <React.Suspense fallback={null}>
          <ProductExcelImportModal onClose={() => setIsImportModalOpen(false)} />
        </React.Suspense>
      )}

      {labelProduct && (
        <React.Suspense fallback={null}>
          <ProductLabelModal
            product={labelProduct}
            onClose={() => setLabelProduct(null)}
          />
        </React.Suspense>
      )}
    </div>
  );
};

export default ProductList;
