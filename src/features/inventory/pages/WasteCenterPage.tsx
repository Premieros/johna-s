import { fiscalWasteMessage } from '@/lib/fiscalWasteMessages';
import { useMovementActors } from '@/hooks/useMovementActors';
import { useState, useEffect, useCallback, useMemo } from 'react';
import { Plus, Check, X, BarChart3 } from 'lucide-react';
import { useLanguage } from '@/context/LanguageContext';
import { useToast } from '@/components/Toast';
import { DesignSurface, DesignPageHeader } from '@/components/design/DesignSurface';
import { DataTable, type Column } from '@/components/DataTable';
import { Button } from '@/components/Button';
import { Input, Select, Textarea } from '@/components/Input';
import { Modal } from '@/components/Modal';
import { useBranchFilter } from '@/lib/useBranchFilter';
import { useCan } from '@/lib/permissions';
import { formatNumber, formatQuantity } from '@/lib/format';
import type { WasteEntry, WasteCategory } from '@/lib/types';
import { createWasteEntry, decideWasteEntry, loadWasteCenterData, loadWasteReport, type WasteProductOption as ProductOption, type WasteUnitOption as UnitOption, type WasteWarehouseOption as WarehouseOption } from '../services/wasteCenterData';

const WASTE_TYPES = [
  { value: 'raw_material', ar: 'مادة خام', en: 'Raw Material' },
  { value: 'finished_good', ar: 'منتج نهائي', en: 'Finished Good' },
  { value: 'production', ar: 'هالك إنتاج تاريخي', en: 'Legacy Production Waste' },
  { value: 'expired', ar: 'منتهي الصلاحية', en: 'Expired' },
  { value: 'damaged', ar: 'تالف', en: 'Damaged' },
] as const;

const CREATABLE_WASTE_TYPES = WASTE_TYPES.filter((wt) => wt.value !== 'production');

interface WasteForm {
  waste_category_id: string;
  waste_type: string;
  target_type: 'product' | 'inventory_unit';
  product_id: string;
  inventory_unit_id: string;
  warehouse_id: string;
  quantity: number;
  unit_cost: number;
  reason: string;
}

const EMPTY_FORM: WasteForm = {
  waste_category_id: '',
  waste_type: 'finished_good',
  target_type: 'product',
  product_id: '',
  inventory_unit_id: '',
  warehouse_id: '',
  quantity: 1,
  unit_cost: 0,
  reason: '',
};

export function WasteCenterPage() {
  const { lang } = useLanguage();
  const { show } = useToast();
  const can = useCan();
  const branchFilter = useBranchFilter();
  const ar = lang === 'ar';

  const [entries, setEntries] = useState<WasteEntry[]>([]);
  const [categories, setCategories] = useState<WasteCategory[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [inventoryUnits, setInventoryUnits] = useState<UnitOption[]>([]);
  const [warehouses, setWarehouses] = useState<WarehouseOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [form, setForm] = useState<WasteForm>(EMPTY_FORM);
  const [filterType, setFilterType] = useState('');
  const [filterStatus, setFilterStatus] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await loadWasteCenterData(branchFilter);
      setCategories(data.categories);
      setProducts(data.products);
      setInventoryUnits(data.inventoryUnits);
      setWarehouses(data.warehouses);
      setEntries(data.entries);
    } catch (err) {
      show((ar ? 'خطأ في التحميل: ' : 'Load error: ') + String((err as Error).message ?? err), 'error');
    } finally {
      setLoading(false);
    }
  }, [ar, branchFilter, show]);

  useEffect(() => { void load(); }, [load]);

  const filtered = useMemo(() => entries.filter(e => {
    if (filterType && e.waste_type !== filterType) return false;
    if (filterStatus && e.status !== filterStatus) return false;
    return true;
  }), [entries, filterStatus, filterType]);

  const handleCreate = async () => {
    if (!form.waste_category_id || form.quantity <= 0) {
      show(ar ? 'أكمل الحقول المطلوبة' : 'Fill required fields', 'error');
      return;
    }
    if (!form.warehouse_id) {
      show(ar ? 'اختر المخزن الذي سيُخصم منه الهالك' : 'Select the warehouse to deduct from', 'error');
      return;
    }
    if ((form.target_type === 'product' && !form.product_id) || (form.target_type === 'inventory_unit' && !form.inventory_unit_id)) {
      show(ar ? 'اختر عنصر المخزون المراد تسجيل هالك له' : 'Select the wasted inventory item', 'error');
      return;
    }
    if (!branchFilter) {
      show(ar ? 'اختر الفرع أولاً' : 'Select a branch first', 'error');
      return;
    }
    try {
      await createWasteEntry({
        branchId: branchFilter,
        wasteCategoryId: form.waste_category_id,
        wasteType: form.waste_type,
        quantity: form.quantity,
        unitCost: form.unit_cost,
        reason: form.reason || null,
        productId: form.target_type === 'product' ? form.product_id : null,
        inventoryUnitId: form.target_type === 'inventory_unit' ? form.inventory_unit_id : null,
        warehouseId: form.warehouse_id,
      });
      show(ar ? 'تم تسجيل الهالك' : 'Waste recorded', 'success');
      setShowForm(false);
      setForm(EMPTY_FORM);
      void load();
    } catch (err) {
      show(fiscalWasteMessage(String((err as Error).message ?? err),ar), 'error');
    }
  };

  const handleApprove = async (id: string, approve: boolean) => {
    let rejectionReason: string | null = null;
    if (!approve) {
      rejectionReason = prompt(ar ? 'سبب الرفض:' : 'Rejection reason:');
      if (rejectionReason === null) return;
    }
    try {
      await decideWasteEntry({
        wasteId: id,
        approve,
        rejectionReason: approve ? null : (rejectionReason || null),
      });
      show(approve ? (ar ? 'تم الاعتماد' : 'Approved') : (ar ? 'تم الرفض' : 'Rejected'), 'success');
      void load();
    } catch (err) {
      show(fiscalWasteMessage(String((err as Error).message ?? err),ar), 'error');
    }
  };

  const typeLabel = (v: string) => WASTE_TYPES.find(w => w.value === v)?.[ar ? 'ar' : 'en'] ?? v;
  const statusColor = (s: string) => s === 'approved' ? 'text-ui-success' : s === 'rejected' ? 'text-ui-danger' : 'text-ui-warning';

  const movementActors = useMovementActors('waste_entries', entries);
  const baseColumns: Column<WasteEntry>[] = [
    movementActors.column('created_by', lang === 'ar' ? 'سجّل الهالك' : 'Recorded by', lang === 'ar'),
    movementActors.column('approved_by', lang === 'ar' ? 'اعتمد الهالك' : 'Approved by', lang === 'ar'),
    { key: 'created_at', header: ar ? 'التاريخ' : 'Date', render: r => new Date(r.created_at).toLocaleDateString(ar ? 'ar-EG-u-ca-gregory' : 'en-US-u-ca-gregory') },
    { key: 'waste_type', header: ar ? 'النوع' : 'Type', render: r => typeLabel(r.waste_type) },
    { key: 'product', header: ar ? 'عنصر المخزون' : 'Inventory Item', render: r => {
      const joined = r as unknown as { product?: { name?: string; name_en?: string }; inventory_unit?: { name?: string; name_en?: string } };
      return joined.product?.name || joined.product?.name_en || joined.inventory_unit?.name || joined.inventory_unit?.name_en || '-';
    } },
    { key: 'warehouse_id', header: ar ? 'المخزن' : 'Warehouse', render: r => (r as unknown as { warehouse?: { name?: string } }).warehouse?.name || '-' },
    { key: 'waste_category', header: ar ? 'الفئة' : 'Category', render: r => {
      const cat = (r as unknown as { waste_category?: { name?: string } }).waste_category;
      return cat?.name ?? '-';
    } },
    { key: 'quantity', header: ar ? 'الكمية' : 'Qty', render: r => formatQuantity(Number(r.quantity || 0), 3) },
    { key: 'unit_cost', header: ar ? 'تكلفة الوحدة' : 'Unit Cost', render: r => formatNumber(Number(r.unit_cost || 0), 1) },
    { key: 'total_cost', header: ar ? 'الإجمالي' : 'Total', render: r => formatNumber(Number(r.approved_total_cost ?? r.total_cost ?? 0), 1) },
    { key: 'reason', header: ar ? 'السبب' : 'Reason', render: r => r.reason ?? '-' },
    { key: 'status', header: ar ? 'الحالة' : 'Status', render: r => <span className={`font-bold ${statusColor(r.status)}`}>{r.status === 'approved' ? (ar ? 'معتمد' : 'Approved') : r.status === 'rejected' ? (ar ? 'مرفوض' : 'Rejected') : (ar ? 'قيد المراجعة' : 'Pending')}</span> },
  ];

  const columns: Column<WasteEntry>[] = can('waste.approve')
    ? [...baseColumns, {
      key: 'actions', header: ar ? 'إجراءات' : 'Actions', render: (r: WasteEntry) => r.status === 'pending' ? (
        <div className="flex gap-1">
          <button onClick={() => void handleApprove(r.id, true)} className="text-ui-success" title={ar ? 'اعتماد' : 'Approve'}><Check className="h-4 w-4" /></button>
          <button onClick={() => void handleApprove(r.id, false)} className="text-ui-danger" title={ar ? 'رفض' : 'Reject'}><X className="h-4 w-4" /></button>
        </div>
      ) : null,
    }]
    : baseColumns;

  return (
    <DesignSurface testId="waste-center">
      <DesignPageHeader title={ar ? 'مركز الهالك' : 'Waste Center'} subtitle={ar ? 'تسجيل ومراجعة الهالك التشغيلي مع إبقاء السجلات التاريخية قابلة للعرض' : 'Record and review operational waste while keeping historical records visible.'} />
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          {can('waste.create') && (
            <Button
              onClick={() => setShowForm(true)}
              disabled={loading || categories.length === 0}
              title={categories.length === 0 ? (ar ? 'لا توجد فئات هالك مفعلة' : 'No active waste categories') : undefined}
            >
              <Plus className="h-4 w-4" /> {ar ? 'تسجيل هالك' : 'Record Waste'}
            </Button>
          )}
          {can('waste.report') && <Button onClick={() => setShowReport(!showReport)} variant="outline"><BarChart3 className="h-4 w-4" /> {ar ? 'التقرير' : 'Report'}</Button>}
          <Select value={filterType} onChange={e => setFilterType(e.target.value)} className="w-40">
            <option value="">{ar ? 'كل الأنواع' : 'All Types'}</option>
            {WASTE_TYPES.map(wt => <option key={wt.value} value={wt.value}>{ar ? wt.ar : wt.en}</option>)}
          </Select>
          <Select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} className="w-36">
            <option value="">{ar ? 'كل الحالات' : 'All Statuses'}</option>
            <option value="pending">{ar ? 'قيد المراجعة' : 'Pending'}</option>
            <option value="approved">{ar ? 'معتمد' : 'Approved'}</option>
            <option value="rejected">{ar ? 'مرفوض' : 'Rejected'}</option>
          </Select>
        </div>
        {!loading && can('waste.create') && categories.length === 0 && (
          <div className="rounded-xl border border-ui-warning/40 bg-ui-warning-soft px-4 py-3 text-sm text-ui-text">
            {ar
              ? 'لا توجد فئات هالك مفعلة حاليًا. التسجيل متوقف حتى يتم استكمال إعداد فئات الهالك.'
              : 'No active waste categories are configured. Waste entry is disabled until category setup is completed.'}
          </div>
        )}
        {showReport && <WasteReport ar={ar} branchFilter={branchFilter} />}
        <DataTable columns={columns} data={filtered} loading={loading} />
      </div>

      <Modal open={showForm} onClose={() => setShowForm(false)} title={ar ? 'تسجيل هالك جديد' : 'Record Waste'}>
        <div className="space-y-3">
          <Select label={ar ? 'الفئة' : 'Category'} value={form.waste_category_id} onChange={e => setForm(f => ({ ...f, waste_category_id: e.target.value }))}>
            <option value="">{ar ? 'اختر...' : 'Select...'}</option>
            {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
          <Select label={ar ? 'نوع الهالك' : 'Waste Type'} value={form.waste_type} onChange={e => setForm(f => ({ ...f, waste_type: e.target.value }))}>
            {CREATABLE_WASTE_TYPES.map(wt => <option key={wt.value} value={wt.value}>{ar ? wt.ar : wt.en}</option>)}
          </Select>
          <Select label={ar ? 'نوع عنصر المخزون' : 'Inventory Item Type'} value={form.target_type} onChange={e => setForm(f => ({ ...f, target_type: e.target.value as WasteForm['target_type'], product_id: '', inventory_unit_id: '', unit_cost: 0 }))}>
            <option value="product">{ar ? 'منتج نهائي' : 'Finished Product'}</option>
            <option value="inventory_unit">{ar ? 'وحدة مخزون / خامة مجهزة' : 'Inventory Unit / Prepared Material'}</option>
          </Select>
          <Select label={ar ? 'المخزن (سيتم الخصم منه عند الاعتماد)' : 'Warehouse (deducted on approval)'} value={form.warehouse_id} onChange={e => setForm(f => ({ ...f, warehouse_id: e.target.value }))}>
            <option value="">{ar ? 'اختر المخزن...' : 'Select warehouse...'}</option>
            {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </Select>
          {form.target_type === 'product' ? (
            <Select label={ar ? 'المنتج' : 'Product'} value={form.product_id} onChange={e => {
              const product = products.find(p => p.id === e.target.value);
              setForm(f => ({ ...f, product_id: e.target.value, unit_cost: Number(product?.cost_price || 0) }));
            }}>
              <option value="">{ar ? 'اختر المنتج...' : 'Select product...'}</option>
              {products.map(p => <option key={p.id} value={p.id}>{ar ? p.name : (p.name_en || p.name)}</option>)}
            </Select>
          ) : (
            <Select label={ar ? 'وحدة المخزون / الخامة' : 'Inventory Unit / Material'} value={form.inventory_unit_id} onChange={e => {
              const unit = inventoryUnits.find(u => u.id === e.target.value);
              setForm(f => ({ ...f, inventory_unit_id: e.target.value, unit_cost: Number(unit?.cost_price || 0) }));
            }}>
              <option value="">{ar ? 'اختر الوحدة...' : 'Select unit...'}</option>
              {inventoryUnits.map(u => <option key={u.id} value={u.id}>{ar ? u.name : (u.name_en || u.name)}</option>)}
            </Select>
          )}
          <Input label={ar ? 'الكمية' : 'Quantity'} type="number" min={0.001} step="0.001" value={form.quantity} onChange={e => setForm(f => ({ ...f, quantity: +e.target.value }))} />
          <Input
            label={ar ? 'تكلفة الوحدة التقديرية' : 'Estimated Unit Cost'}
            type="number"
            min={0}
            step="0.01"
            value={form.unit_cost}
            readOnly
            aria-describedby="waste-unit-cost-note"
          />
          <p id="waste-unit-cost-note" className="text-xs text-ui-subtle">
            {ar
              ? 'للعرض فقط. التكلفة النهائية تعتمد تكلفة FIFO الفعلية عند اعتماد الهالك.'
              : 'Display only. Final cost must come from the actual FIFO layers consumed when waste is approved.'}
          </p>
          <Textarea label={ar ? 'السبب' : 'Reason'} value={form.reason} onChange={e => setForm(f => ({ ...f, reason: e.target.value }))} />
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" onClick={() => setShowForm(false)}>{ar ? 'إلغاء' : 'Cancel'}</Button>
            <Button onClick={() => void handleCreate()}>{ar ? 'حفظ' : 'Save'}</Button>
          </div>
        </div>
      </Modal>
    </DesignSurface>
  );
}

function WasteReport({ ar, branchFilter }: { ar: boolean; branchFilter: string | null }) {
  const [filters,setFilters]=useState(()=>({from:new Date(Date.now()-30*86400000).toISOString().slice(0,10),to:new Date().toISOString().slice(0,10)}));
  const [selected,setSelected]=useState(filters);
  const [attempt,setAttempt]=useState(0);
  const [result,setResult]=useState<{scope:string;state:'loading'|'ready'|'error';rows:Record<string,unknown>[];message?:string}>({scope:'',state:'loading',rows:[]});
  const scope=JSON.stringify([branchFilter,selected.from,selected.to,attempt]);

  useEffect(() => {
    let current=true;
    setResult({scope,state:'loading',rows:[]});
    if(!branchFilter){setResult({scope,state:'error',rows:[],message:ar?'اختر الفرع أولاً.':'Select a branch first.'});return;}
    void loadWasteReport({branchId:branchFilter,fromDate:selected.from,toDate:selected.to}).then(rows=>{
      if(current)setResult({scope,state:'ready',rows});
    }).catch((err:unknown)=>{
      if(!current)return;
      const code=String((err as {message?:string})?.message||'');
      const messages:Record<string,string>={
        FISCAL_WASTE_REPORT_OWNER_SCOPE_REQUIRED:ar?'عرض تقرير الفترة يتطلب المالك والصلاحيات المحددة.':'This period report requires owner review permissions.',
        FISCAL_WASTE_REPORT_DATE_RANGE_UNVERIFIED:ar?'الفترة المطلوبة غير مثبتة. اختر يوم البداية الجديد وحده.':'This period range is not verified. Select the exact first new business date only.',
        FISCAL_WASTE_REPORT_BOUNDARY_UNVERIFIED:ar?'حد الفترة غير مثبت. لا يمكن عرض التقرير.':'The period boundary is not verified.',
        FISCAL_WASTE_REPORT_SOURCE_UNVERIFIED:ar?'حركات الهالك في هذا النطاق ليست مثبتة بالكامل. لم يُفترض صفر.':'Waste movements in this scope are not fully proved. No zero was inferred.'
      };
      setResult({scope,state:'error',rows:[],message:messages[code]||(ar?'تعذر تحميل التقرير. أعد المحاولة.':'Could not load the report. Try again.')});
    });
    return()=>{current=false;};
  },[ar,branchFilter,scope,selected.from,selected.to]);

  const current=result.scope===scope;
  const rows=current&&result.state==='ready'?result.rows:[];
  return (
    <div className="rounded-2xl border border-ui-border bg-ui-surface p-4 shadow-ui-sm">
      <h3 className="font-bold text-ui-text mb-3">{ar?'تقرير الهالك':'Waste Report'}</h3>
      <div className="flex flex-wrap items-end gap-2 mb-3">
        <Input label={ar?'من تاريخ':'From date'} type="date" value={filters.from} max={filters.to} onChange={e=>setFilters(f=>({...f,from:e.target.value}))}/>
        <Input label={ar?'إلى تاريخ':'To date'} type="date" value={filters.to} min={filters.from} onChange={e=>setFilters(f=>({...f,to:e.target.value}))}/>
        <Button disabled={!filters.from||!filters.to||filters.from>filters.to||!branchFilter} onClick={()=>{setSelected({...filters});setAttempt(x=>x+1);}}>{ar?'عرض':'Show'}</Button>
      </div>
      {!current||result.state==='loading'?<p role="status">{ar?'جاري التحميل...':'Loading...'}</p>:result.state==='error'?<p role="alert" className="text-ui-danger">{result.message}</p>:rows.length===0?<p>{ar?'لا توجد حركات في هذا النطاق.':'No movements in this scope.'}</p>:<>
      <p className="mb-2 text-xs text-ui-subtle">{ar?'قيمة الهالك المسجلة ليست رصيدًا نهائيًا أو قيدًا ماليًا.':'Recorded waste value is not an ending balance or a financial journal.'}</p>
      <table className="w-full text-sm">
        <thead><tr className="border-b border-ui-border text-ui-muted">
          <th className="py-2 text-start">{ar ? 'الفئة' : 'Category'}</th>
          <th className="py-2 text-start">{ar ? 'النوع' : 'Type'}</th>
          <th className="py-2 text-end">{ar ? 'الكمية' : 'Qty'}</th>
          <th className="py-2 text-end">{ar ? 'التكلفة' : 'Cost'}</th>
          <th className="py-2 text-end">{ar ? 'عدد' : 'Count'}</th>
        </tr></thead>
        <tbody>{rows.map((r, i) => (
          <tr key={i} className="border-b border-ui-border">
            <td className="py-2">{String(r.waste_category)}</td>
            <td className="py-2">{(()=>{const type=WASTE_TYPES.find(x=>x.value===r.waste_type);return type?(ar?type.ar:type.en):String(r.waste_type??'—');})()}</td>
            <td className="py-2 text-end">{r.total_quantity==null?'—':formatQuantity(Number(r.total_quantity),3)}</td>
            <td className="py-2 text-end">{r.total_cost==null?'—':formatNumber(Number(r.total_cost),2)}</td>
            <td className="py-2 text-end">{r.entry_count==null?'—':formatNumber(Number(r.entry_count),0)}</td>
          </tr>
        ))}</tbody>
      </table>
      </>}
    </div>
  );
}