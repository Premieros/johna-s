import { rawCurrentPriceMap } from '@/features/costing/services/rawCurrentPriceData';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/context/AuthContext';
import { APP_ROUTES } from '@/core/navigation/routes';
import { RawDirectAdjustmentDraft } from '@/features/manufacturing/components/RawDirectAdjustmentDraft';
import { loadRawAdjustmentWarehouses, rawAdjustmentActorScope, type RawAdjustmentWarehouse } from '@/features/inventory/services/rawAdjustmentHandoff';
import { Plus, Edit2, Trash2 } from 'lucide-react';
import * as api from '@/api';
import { useLanguage } from '@/context/LanguageContext';
import { useToast } from '@/components/Toast';
import { useCan } from '@/lib/permissions';
import { useBranchFilter } from '@/lib/useBranchFilter';
import { DesignSurface, DesignPageHeader, DesignSearch, DesignPanel, DesignPagination } from '@/components/design';
import { DataTable, type Column } from '@/components/DataTable';
import { Button } from '@/components/Button';
import { Input, Select } from '@/components/Input';
import { Modal } from '@/components/Modal';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BranchBadge } from '@/components/BranchBadge';
import { formatNumber, formatDate, formatRawMaterialQuantity, measurementUnitLabel } from '@/lib/format';
import { logAudit } from '@/lib/audit';
import { usePaginatedRows } from '@/hooks/usePaginatedRows';
import type { RawMaterial, RawMaterialInventory, RawMaterialBatch, Unit, Branch } from '@/lib/types';
import { deleteRawMaterial, loadRawMaterialMeta, updateRawMaterial } from '../services/rawMaterialData';

type Tab = 'materials' | 'stock' | 'batches';

interface MaterialForm {
  id?: string;
  code: string;
  name: string;
  unit_id: string;
  category: string;
  min_stock: number;
  default_cost: number;
  description: string;
  branch_id: string;
  is_active: boolean;
}

const EMPTY_FORM: MaterialForm = {
  code: '', name: '', unit_id: '', category: '',
  min_stock: 0, default_cost: 0, description: '', branch_id: '', is_active: true,
};

export function RawMaterialsPage({ view: tab = 'materials' }: { view?: Tab } = {}) {
  const { t, lang } = useLanguage();
  const isAr = lang === 'ar';
  const { show } = useToast();
  const can = useCan();
  const branchFilter = useBranchFilter();
  const navigate = useNavigate();
  const { user, session } = useAuth();
  const actorScope = rawAdjustmentActorScope(user, session?.user?.id);
  const canCount = can('inventory.view') && can('inventory.count.create');
  const canDirect = can('inventory.view') && can('inventory.adjust') && can('raw_materials.view');

  const [search, setSearch] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setSearchTerm(search), 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  const { rows: materials, loading: materialsLoading, error, total, hasMore, loadMore, loadingMore, refresh: reloadMaterials } = usePaginatedRows<RawMaterial>({
    table: 'raw_materials',
    select: '*',
    order: { column: 'name', ascending: true },
    branch_id: branchFilter,
    search: { term: searchTerm, columns: ['name', 'code', 'category'] },
    pageSize: 100,
    enabled: tab === 'materials',
  });
  const [currentPrices, setCurrentPrices] = useState<Record<string, number | null>>({});
  const [inventory, setInventory] = useState<RawMaterialInventory[]>([]);
  const [batches, setBatches] = useState<RawMaterialBatch[]>([]);
  const [units, setUnits] = useState<Unit[]>([]);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [loading, setLoading] = useState(true);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [stockBranch, setStockBranch] = useState(branchFilter || '');

  const [form, setForm] = useState<MaterialForm>(EMPTY_FORM);
  const [modalOpen, setModalOpen] = useState(false);
  const [adjustTarget, setAdjustTarget] = useState<{ row: RawMaterialInventory; actorScope: string } | null>(null);
  const [adjustWarehouses, setAdjustWarehouses] = useState<RawAdjustmentWarehouse[]>([]);
  const [adjustWarehouse, setAdjustWarehouse] = useState('');
  const [adjustLoad, setAdjustLoad] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [adjustRetry, setAdjustRetry] = useState(0);
  const adjustNavigating = useRef(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);

  const metaRequest = useRef(0);
  const loadMeta = useCallback(async () => {
    const generation = ++metaRequest.current;
    setLoading(true); setMetaError(null);
    try {
      const meta = await loadRawMaterialMeta(branchFilter, tab);
      if (generation !== metaRequest.current) return;
      setInventory(meta.inventory);
      setCurrentPrices(rawCurrentPriceMap(meta.currentPrices));
      setBatches(meta.batches);
      setUnits(meta.units);
      setBranches(meta.branches);
    } catch (error) {
      if (generation !== metaRequest.current) return;
      const message = error instanceof Error ? error.message : String(error);
      setMetaError(message); show(message, 'error');
    } finally {
      if (generation === metaRequest.current) setLoading(false);
    }
  }, [branchFilter, tab, show]);
  useEffect(() => {
    setCurrentPrices({}); setInventory([]); setBatches([]);
    setStockBranch(branchFilter || '');
    void loadMeta();
    return () => { metaRequest.current += 1; };
  }, [loadMeta, branchFilter]);

  const branchLabel = (id: string | null | undefined) => branches.find((br) => br.id === id)?.name || '-';
  const unitForId = (id: string | null | undefined) => units.find((u) => u.id === id);
  const unitForMaterial = (material: RawMaterial | null | undefined) => unitForId(material?.unit_id);
  const unitLabel = (id: string | null | undefined) => {
    const unit = unitForId(id);
    return unit ? (measurementUnitLabel(unit) || unit.name) : '-';
  };

  const filteredMaterials = materials;

  const filteredStock = inventory.filter((i) => !stockBranch || i.branch_id === stockBranch);
  const filteredBatches = batches.filter((b) => !stockBranch || b.branch_id === stockBranch);

  const openAdd = () => { setForm({ ...EMPTY_FORM, branch_id: branchFilter || '' }); setModalOpen(true); };
  const openEdit = (m: RawMaterial) => {
    setForm({
      id: m.id, code: m.code, name: m.name, unit_id: m.unit_id || '',
      category: m.category || '', min_stock: Number(m.min_stock),
      default_cost: Number(m.default_cost), description: m.description || '',
      branch_id: m.branch_id || branchFilter || '', is_active: m.is_active,
    });
    setModalOpen(true);
  };

  const save = async () => {
    if (!form.code.trim() || !form.name.trim()) { show(t('required'), 'error'); return; }
    if (!form.id && !form.unit_id) {
      show(isAr ? 'وحدة قياس الخامة مطلوبة عند الإنشاء' : 'Raw-material measurement unit is required on creation', 'error');
      return;
    }
    const commonPayload = {
      code: form.code.trim(),
      name: form.name.trim(),
      category: form.category.trim() || null,
      min_stock: form.min_stock,
      default_cost: form.default_cost,
      description: form.description.trim() || null,
      branch_id: form.branch_id || branchFilter || null,
      is_active: form.is_active,
    };
    if (form.id) {
      try {
        await updateRawMaterial(form.id, commonPayload);
      } catch (error) {
        show(error instanceof Error ? error.message : String(error), 'error');
        return;
      }
      await logAudit('update', 'raw_materials', form.id);
      show(t('saveSuccess'), 'success');
    } else {
      const { data, error } = await api.catalog.createRawMaterial({
        p_code: commonPayload.code,
        p_name: commonPayload.name,
        p_unit_id: form.unit_id,
        p_branch_id: commonPayload.branch_id,
        p_category: commonPayload.category,
        p_min_stock: commonPayload.min_stock,
        p_default_cost: commonPayload.default_cost,
        p_description: commonPayload.description,
        p_is_active: commonPayload.is_active,
      });
      if (error || !data || data.success === false) { show(error?.message || data?.error || 'error', 'error'); return; }
      show(t('saveSuccess'), 'success');
    }
    setModalOpen(false);
    reloadMaterials();
  };

  const remove = async () => {
    if (!deleteId) return;
    try {
      await deleteRawMaterial(deleteId);
      show(t('deleteSuccess'), 'success');
      await logAudit('delete', 'raw_materials', deleteId);
    } catch (error) {
      show(error instanceof Error ? error.message : String(error), 'error');
    }
    setDeleteId(null);
    reloadMaterials();
  };

  const adjustScopeCurrent = !!adjustTarget && !!actorScope && adjustTarget.actorScope === actorScope
    && !!branchFilter && adjustTarget.row.branch_id === branchFilter
    && branches.some((branch) => branch.id === branchFilter && branch.is_active === true)
    && can('raw_materials.manage');

  useEffect(() => {
    if (adjustTarget && !adjustScopeCurrent) setAdjustTarget(null);
  }, [adjustTarget, adjustScopeCurrent]);

  useEffect(() => {
    setAdjustWarehouses([]);
    setAdjustWarehouse('');
    setAdjustLoad('idle');
    if (!adjustTarget || !adjustScopeCurrent || (!canCount&&!canDirect)) return;
    let cancelled = false;
    setAdjustLoad('loading');
    loadRawAdjustmentWarehouses(adjustTarget.row.branch_id)
      .then((warehouses) => {
        if (cancelled) return;
        setAdjustWarehouses(warehouses);
        setAdjustLoad('ready');
      })
      .catch(() => { if (!cancelled) setAdjustLoad('error'); });
    return () => { cancelled = true; };
  }, [adjustTarget, adjustScopeCurrent, canCount, canDirect, adjustRetry]);

  const openAdjust = (inv: RawMaterialInventory) => {
    if (!actorScope || !branchFilter || inv.branch_id !== branchFilter || !can('raw_materials.manage')
      || !branches.some((branch) => branch.id === branchFilter && branch.is_active === true)) {
      show(isAr ? 'تعذر التحقق من الفرع النشط. أعد تحميل الشاشة.' : 'The active branch could not be verified. Refresh the page.', 'error');
      return;
    }
    adjustNavigating.current = false;
    setAdjustWarehouses([]); setAdjustWarehouse(''); setAdjustLoad('idle'); setAdjustRetry(0);
    setAdjustTarget({ row: inv, actorScope });
  };

  const openWarehouseCount = () => {
    if (adjustNavigating.current || !adjustTarget || !adjustScopeCurrent || !actorScope || !canCount || adjustLoad !== 'ready'
      || !adjustWarehouses.some((warehouse) => warehouse.id === adjustWarehouse && warehouse.branch_id === branchFilter && warehouse.is_active === true)) return;
    adjustNavigating.current = true;
    const request = { actorScope, branchId: adjustTarget.row.branch_id, warehouseId: adjustWarehouse, materialId: adjustTarget.row.raw_material_id };
    setAdjustTarget(null);
    navigate(APP_ROUTES.stockCounts, { state: { rawAdjustmentHandoff: request } });
  };

  const materialColumns: Column<RawMaterial>[] = [
    { key: 'name', header: t('materialName'), render: (m) => (
      <div className="flex items-center gap-2">
        <div className="w-8 h-8 rounded-lg bg-ui-success-soft flex items-center justify-center text-xs font-bold text-ui-success dark:text-ui-success">{m.name[0]}</div>
        <div><p className="font-medium text-ui-text">{m.name}</p><p className="text-xs text-ui-subtle">{m.code || ''}{m.code ? ' · ' : ''}{unitLabel(m.unit_id)}</p></div>
      </div>
    )},
    { key: 'unit', header: isAr ? 'وحدة القياس' : 'Measurement unit', render: (m) => unitLabel(m.unit_id) },
    { key: 'category', header: t('category'), render: (m) => m.category || '-' },
    { key: 'branch', header: t('branch'), render: (m) => <BranchBadge name={branchLabel(m.branch_id)} /> },
    { key: 'min_stock', header: t('minStock'), render: (m) => formatRawMaterialQuantity(Number(m.min_stock), unitForMaterial(m), { lang }) },
    { key: 'latest_cost', header: isAr ? 'آخر سعر معتمد / وحدة' : 'Latest approved price / unit', render: (m) => { const cost = currentPrices[m.id] ?? null; return cost === null ? '-' : formatNumber(cost, 6); } },
    { key: 'is_active', header: t('status'), render: (m) => <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${m.is_active ? 'bg-ui-success-soft text-ui-success' : 'bg-ui-page-alt text-ui-subtle dark:text-ui-subtle'}`}>{m.is_active ? t('active') : t('inactive')}</span> },
    { key: 'actions', header: t('actions'), render: (m) => <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
      {can('raw_materials.manage') && <button onClick={() => openEdit(m)} className="p-1.5 rounded-md hover:bg-ui-info-soft text-ui-info" title={t('edit')}><Edit2 className="w-4 h-4" /></button>}
      {can('raw_materials.manage') && <button onClick={() => setDeleteId(m.id)} className="p-1.5 rounded-md hover:bg-ui-danger-soft text-ui-danger" title={t('delete')}><Trash2 className="w-4 h-4" /></button>}
    </div> },
  ];

  const stockColumns: Column<RawMaterialInventory>[] = [
    { key: 'material', header: t('rawMaterial'), render: (i) => <div><p>{i.raw_material?.name || '-'}</p><p className="text-xs text-ui-subtle">{unitLabel(i.raw_material?.unit_id)}</p></div> },
    { key: 'branch', header: t('branch'), render: (i) => branchLabel(i.branch_id) },
    { key: 'quantity', header: t('quantity'), render: (i) => <span className={`font-semibold ${Number(i.quantity) < Number(i.min_stock) ? 'text-ui-danger' : 'text-ui-text'}`}>{formatRawMaterialQuantity(Number(i.quantity), unitForMaterial(i.raw_material), { lang })}</span> },
    { key: 'latest_price', header: isAr ? 'آخر سعر معتمد / وحدة' : 'Latest approved price / unit', render: (i) => currentPrices[i.raw_material_id] == null ? '-' : formatNumber(currentPrices[i.raw_material_id]!, 6) },
    { key: 'stock_value', header: isAr ? 'قيمة الرصيد بآخر سعر' : 'Stock value at latest price', render: (i) => currentPrices[i.raw_material_id] == null ? '-' : formatNumber(Number(i.quantity) * currentPrices[i.raw_material_id]!, 2) },
    { key: 'actions', header: t('actions'), render: (i) => <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>{can('raw_materials.manage') && <button onClick={() => openAdjust(i)} className="p-1.5 rounded-md hover:bg-ui-info-soft text-ui-info" title={t('adjustRawStock')}><Edit2 className="w-4 h-4" /></button>}</div> },
  ];

  const batchColumns: Column<RawMaterialBatch>[] = [
    { key: 'material', header: t('rawMaterial'), render: (b) => <div><p>{b.raw_material?.name || '-'}</p><p className="text-xs text-ui-subtle">{unitLabel(b.raw_material?.unit_id)}</p></div> },
    { key: 'branch', header: t('branch'), render: (b) => branchLabel(b.branch_id) },
    { key: 'batch_number', header: t('batchNumber'), render: (b) => b.batch_number || '-' },
    { key: 'quantity', header: t('quantity'), render: (b) => formatRawMaterialQuantity(Number(b.quantity), unitForMaterial(b.raw_material), { lang }) },
    { key: 'unit_cost', header: t('unitCost'), render: (b) => formatNumber(Number(b.unit_cost), 2) },
    { key: 'expiry_date', header: t('expiryDate'), render: (b) => b.expiry_date ? formatDate(b.expiry_date, lang) : '-' },
    { key: 'source_type', header: t('sourceType'), render: (b) => b.source_type },
  ];

  return (
    <DesignSurface testId="raw-materials-page">
      <DesignPageHeader title={t(tab === 'materials' ? 'rawMaterials' : tab === 'stock' ? 'stockByBranch' : 'batches')} subtitle={tab !== 'materials' ? undefined : isAr ? 'وحدة القياس تحدد عند إنشاء الخامة وتبقى ثابتة بعد ذلك' : 'Measurement unit is selected when the raw material is created and remains fixed afterwards'} actions={tab === 'materials' && can('raw_materials.manage') ? <Button size="sm" onClick={openAdd}><Plus className="w-4 h-4" /> {t('addRawMaterial')}</Button> : undefined} />


      {tab !== 'materials' && <DesignPanel testId="raw-materials-branch-panel"><div className="flex flex-col sm:flex-row gap-3 items-start sm:items-center"><Select value={stockBranch} onChange={(e) => setStockBranch(e.target.value)} label={t('branch')} className="sm:w-64"><option value="">{t('all')} - {t('branches')}</option>{branches.map((br) => <option key={br.id} value={br.id}>{br.name}</option>)}</Select></div></DesignPanel>}
      {tab === 'materials' && <DesignPanel testId="raw-materials-search-panel"><DesignSearch value={search} onChange={setSearch} label={t('search')} placeholder={t('search')} testId="raw-materials-search" /></DesignPanel>}

      <DesignPanel testId="raw-materials-table-panel">
        {tab === 'materials' && <><DataTable columns={materialColumns} data={filteredMaterials} loading={materialsLoading || loading} error={error || metaError} emptyMessage={t('noData')} /><DesignPagination loaded={materials.length} total={total} hasMore={hasMore} loadingMore={loadingMore} onLoadMore={loadMore} /></>}
        {tab === 'stock' && <DataTable columns={stockColumns} data={filteredStock} loading={loading} error={error || metaError} emptyMessage={t('noData')} />}
        {tab === 'batches' && <DataTable columns={batchColumns} data={filteredBatches} loading={loading} error={error || metaError} emptyMessage={t('noData')} />}
      </DesignPanel>

      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={form.id ? t('editRawMaterial') : t('addRawMaterial')} size="lg">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Input label={t('materialName')} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Input label={t('code')} value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="RM-001" />
          {form.id ? (
            <div data-testid="raw-material-measurement-unit-locked"><label className="block text-sm font-medium text-ui-muted mb-1">{isAr ? 'وحدة القياس' : 'Measurement unit'}</label><div className="min-h-11 flex items-center rounded-lg border border-ui-border bg-ui-page-alt px-3 text-sm font-semibold text-ui-text">{unitLabel(form.unit_id)}<span className="ms-2 text-xs font-normal text-ui-subtle">{isAr ? 'ثابتة' : 'locked'}</span></div></div>
          ) : (
            <Select data-testid="raw-material-measurement-unit-create" label={isAr ? 'وحدة القياس' : 'Measurement unit'} value={form.unit_id} onChange={(e) => setForm({ ...form, unit_id: e.target.value })} required>
              <option value="">{isAr ? 'اختر وحدة القياس' : 'Select measurement unit'}</option>
              {units.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.symbol || u.code})</option>)}
            </Select>
          )}
          <Input label={t('category')} value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} />
          {branchFilter ? <div><label className="block text-sm font-medium text-ui-muted mb-1">{t('branch')}</label><div className="min-h-11 flex items-center"><BranchBadge name={branchLabel(form.branch_id || branchFilter)} /></div></div> : <Select label={t('branch')} value={form.branch_id} onChange={(e) => setForm({ ...form, branch_id: e.target.value })}><option value="">--</option>{branches.map((br) => <option key={br.id} value={br.id}>{br.name}</option>)}</Select>}
          <Input label={`${t('minStock')} (${unitLabel(form.unit_id)})`} type="number" step="0.0001" value={form.min_stock} onChange={(e) => setForm({ ...form, min_stock: parseFloat(e.target.value) || 0 })} />
          <Input label={isAr ? 'سعر مرجعي يدوي' : 'Manual reference price'} type="number" step="0.01" value={form.default_cost} onChange={(e) => setForm({ ...form, default_cost: parseFloat(e.target.value) || 0 })} />
          <div className="sm:col-span-2"><Input label={t('description')} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
          <label className="flex items-center gap-2 text-sm text-ui-muted"><input type="checkbox" checked={form.is_active} onChange={(e) => setForm({ ...form, is_active: e.target.checked })} className="w-4 h-4 rounded border-ui-border text-brand-600 focus:ring-brand-500" />{t('active')}</label>
        </div>
        <div className="flex justify-end gap-2 mt-6"><Button variant="secondary" onClick={() => setModalOpen(false)}>{t('cancel')}</Button><Button onClick={save}>{t('save')}</Button></div>
      </Modal>

      <Modal open={adjustScopeCurrent} onClose={() => setAdjustTarget(null)} title={t('adjustRawStock')} size="sm">
        {adjustTarget && adjustScopeCurrent && <div className="space-y-4" data-testid="raw-adjustment-handoff">
          <div><p className="text-sm text-ui-subtle">{t('rawMaterial')}</p><p className="font-medium text-ui-text">{adjustTarget.row.raw_material?.name} <span className="text-xs text-ui-subtle">({unitLabel(adjustTarget.row.raw_material?.unit_id)})</span></p></div>
          <div><p className="text-sm text-ui-subtle">{t('branch')}</p><p className="font-medium text-ui-text">{branchLabel(adjustTarget.row.branch_id)}</p></div>
          <p className="text-sm text-ui-muted">{isAr ? 'التسوية المباشرة لرصيد الفرع غير متاحة لأن التصحيح يحتاج مخزناً محدداً. اختر جرداً جزئياً أو تحقق من مسار تسوية المخزن المباشرة إذا توفر. الجرد لا يغير الرصيد إلا بعد الإرسال والاعتماد والتطبيق.' : 'Direct adjustment of the branch total is currently unavailable because a specific warehouse is required. Choose a partial count or check the distinct direct warehouse adjustment route if available. Counts change stock only after submit, approval and apply.'}</p>
          {canCount ? <>
            {adjustLoad === 'loading' && <p role="status" className="text-sm text-ui-subtle">{isAr ? 'جارٍ تحميل المخازن المصرح بها...' : 'Loading authorized warehouses...'}</p>}
            {adjustLoad === 'error' && <div><p role="alert" className="text-sm text-ui-danger">{isAr ? 'تعذر تحميل المخازن. لم يتم إنشاء جرد.' : 'Could not load warehouses. No count was created.'}</p><Button variant="secondary" size="sm" onClick={() => setAdjustRetry((value) => value + 1)}>{isAr ? 'إعادة المحاولة' : 'Retry'}</Button></div>}
            {adjustLoad === 'ready' && adjustWarehouses.length === 0 && <p className="text-sm text-ui-subtle">{isAr ? 'لا يوجد مخزن نشط مصرح به لهذا الفرع.' : 'No authorized active warehouse is available for this branch.'}</p>}
            {adjustLoad === 'ready' && adjustWarehouses.length > 0 && <Select data-testid="raw-adjustment-warehouse" label={t('warehouse')} value={adjustWarehouse} onChange={(event) => setAdjustWarehouse(event.target.value)}><option value="">{isAr ? 'اختر المخزن الفعلي' : 'Choose the actual warehouse'}</option>{adjustWarehouses.map((warehouse) => <option key={warehouse.id} value={warehouse.id}>{warehouse.name}</option>)}</Select>}
          </> : <p className="text-sm text-ui-subtle">{isAr ? 'لا توجد لديك صلاحية فتح وإنشاء الجرد. اطلب من المسؤول المخول تنفيذ التصحيح.' : 'You do not have permission to open and create a stock count. Ask an authorized manager to perform the correction.'}</p>}
          {canDirect&&adjustLoad==='ready'&&adjustWarehouse&&actorScope&&<RawDirectAdjustmentDraft branch={adjustTarget.row.branch_id} warehouse={adjustWarehouse} raw={adjustTarget.row.raw_material_id} actorScope={actorScope} isAr={isAr} onSaved={()=>void loadMeta()}/>}
          <div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setAdjustTarget(null)}>{t('cancel')}</Button>{canCount && <Button data-testid="raw-adjustment-open-count" disabled={adjustLoad !== 'ready' || !adjustWarehouse} onClick={openWarehouseCount}>{isAr ? 'فتح مسودة جرد المخزن' : 'Open warehouse count draft'}</Button>}</div>
        </div>}
      </Modal>

      <ConfirmDialog open={!!deleteId} onClose={() => setDeleteId(null)} onConfirm={remove} title={t('delete')} message={t('confirmDelete')} confirmLabel={t('delete')} cancelLabel={t('cancel')} />
    </DesignSurface>
  );
}
