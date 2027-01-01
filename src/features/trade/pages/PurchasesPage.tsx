import { useMovementActors, fetchMovementActors, movementActorLabel, type LabelMap } from '@/hooks/useMovementActors';
import { loadRawMaterialDisplayPrices, rawCurrentPriceMap } from '@/features/costing/services/rawCurrentPriceData';
import { convertPurchaseUnitPrice } from '../services/purchasePriceUnits';
import { fiscalPurchaseBasis } from '../services/fiscalPurchaseBasis';
import { PurchaseRawQuickPicker } from '../components/PurchaseRawQuickPicker';
import { useEffect, useState, useMemo, useRef, type KeyboardEvent } from 'react';
import { Plus, Trash2, Eye, Download, Send, Check, X, PackageOpen, RotateCcw, Edit2 } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import * as api from '@/api';
import { useLanguage } from '@/context/LanguageContext';
import { useAuth } from '@/context/AuthContext';
import { useBranchFilter } from '@/lib/useBranchFilter';
import { useHistoryAccess } from '@/lib/useHistoryAccess';
import { useToast } from '@/components/Toast';
import { DesignSurface, DesignPageHeader, DesignSearch, DesignPanel, DesignPagination } from '@/components/design';
import { DataTable, type Column } from '@/components/DataTable';
import { Button } from '@/components/Button';
import { Select } from '@/components/Input';
import { Modal } from '@/components/Modal';
import { BranchBadge } from '@/components/BranchBadge';
import { formatCurrency, formatDate, generateInvoiceNumber } from '@/lib/format';
import { exportToExcel } from '@/lib/excel';
import { logAudit } from '@/lib/audit';
import { useCan } from '@/lib/permissions';
import { useSettings } from '@/context/SettingsContext';
import { useBranches } from '@/hooks/useBranches';
import { usePaginatedRows } from '@/hooks/usePaginatedRows';
import { useDebouncedSearch } from '@/hooks/useDebouncedSearch';
import { purchasePaymentLabel, supplierOutstanding } from '@/lib/businessMetrics';
import { useOperationalGuard, PrerequisiteAlertBanner, PREREQUISITE_STEPS } from '@/core/guard';
import type { Purchase, Supplier, Product, Warehouse, RpcResult, RawMaterial } from '@/lib/types';
import {
  createPurchaseRawMaterial,
  fetchEditablePurchaseItems,
  fetchPurchaseMeta,
  fetchPurchaseViewItems,
  type PurchaseRawUnit,
} from '../services/purchasePageData';

interface PurchaseFormItem {
  line_type: 'product' | 'raw';
  product_id: string;
  raw_material_id: string;
  unit_name: string;
  quantity: number;
  unit_cost: number;
}

const EMPTY_LINE: PurchaseFormItem = { line_type: 'product', product_id: '', raw_material_id: '', unit_name: 'piece', quantity: 1, unit_cost: 0 };

// Corrected invoices retain their previous versions for audit; they are not active invoices.
const isCorrectionRevision = (purchase: Purchase): boolean =>
  purchase.status === 'returned' && /-REV-[a-f0-9]{8}$/i.test(purchase.invoice_number);

export function PurchasesPage() {
  const { t, lang } = useLanguage();
  const { user } = useAuth();
  const branchFilter = useBranchFilter();
  const history = useHistoryAccess();
  const { show } = useToast();
  const can = useCan();
  const navigate = useNavigate();
  const { search, setSearch, searchTerm, applyingSearch } = useDebouncedSearch();
  const { rows: items, loading, error, total, hasMore, loadMore, loadingMore, refresh: reloadPurchases, fetchAll: fetchAllPurchases } = usePaginatedRows<Purchase>({
    table: 'purchases',
    select: '*, supplier:suppliers(*)' + (searchTerm ? ', search_supplier:suppliers()' : ''),
    order: { column: 'created_at', ascending: false },
    branch_id: branchFilter,
    or: history.minIso ? `created_at.gte.${history.minIso},status.in.(draft,submitted,approved,partial)` : undefined,
    search: { term: searchTerm, columns: ['invoice_number'], relations: { search_supplier: ['name'] } },
    pageSize: 100,
  });
  const { effectiveSettings } = useSettings();
  const { branches } = useBranches();
  const location = useLocation();
  const {
    guardPurchase,
    interceptDbError,
    startGuidance,
  } = useOperationalGuard();
  const currency = effectiveSettings(branchFilter)?.currency || 'EGP';
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [rawMaterials, setRawMaterials] = useState<RawMaterial[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [rawUnits, setRawUnits] = useState<PurchaseRawUnit[]>([]);
  const [showCorrectionRevisions, setShowCorrectionRevisions] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingPurchase, setEditingPurchase] = useState<Purchase | null>(null);
  const [viewModal, setViewModal] = useState<Purchase | null>(null);
  const [viewItems, setViewItems] = useState<{ name: string; quantity: number; unit_name: string; unit_cost: number; total: number }[]>([]);
  const [rawModalOpen, setRawModalOpen] = useState(false);
  const [rawTargetLine, setRawTargetLine] = useState<number | null>(null);
  const [rawForm, setRawForm] = useState({ code: '', name: '', unit_id: '' });

  const [form, setForm] = useState({
    supplier_id: '',
    warehouse_id: '',
    branch_id: '',
    payment_method: 'cash',
    notes: '',
  });
  const [lineItems, setLineItems] = useState<PurchaseFormItem[]>([{ ...EMPTY_LINE }]);
  const savingRef=useRef(false);
  const [saving,setSaving]=useState(false);
  const [fiscalFunding,setFiscalFunding]=useState<{branch:string;id:string;name:string;selected:string}|null>(null);
  const lineGrid = useRef<HTMLDivElement>(null);

  async function loadMeta() {
    const meta = await fetchPurchaseMeta(branchFilter);
    setSuppliers(meta.suppliers);
    setProducts(meta.products);
    setRawMaterials(meta.rawMaterials);
    setWarehouses(meta.warehouses);
    setRawUnits(meta.rawUnits);
  }
  useEffect(() => { void loadMeta(); }, [branchFilter]); // eslint-disable-line react-hooks/exhaustive-deps

  // Restore draft if returning from guided prerequisite setup
  useEffect(() => {
    const state = location.state as { restoredDraft?: { form?: typeof form; lineItems?: PurchaseFormItem[] }; fromGuidance?: boolean } | null;
    if (state?.fromGuidance && state?.restoredDraft) {
      if (state.restoredDraft.form) setForm((prev) => ({ ...prev, ...state.restoredDraft?.form }));
      if (state.restoredDraft.lineItems) setLineItems(state.restoredDraft.lineItems);
      setEditingPurchase(null);
      setModalOpen(true);
    }
  }, [location.state]);

  const filtered = items.filter((p) => showCorrectionRevisions || !isCorrectionRevision(p));
  const formWarehouses = useMemo(
    () => warehouses.filter((warehouse) => !form.branch_id || warehouse.branch_id === form.branch_id),
    [warehouses, form.branch_id],
  );
  const formSuppliers = useMemo(
    () => suppliers.filter((supplier) => !form.branch_id || supplier.branch_id === form.branch_id),
    [suppliers, form.branch_id],
  );

  const formRawMaterials = useMemo(
    () => form.branch_id ? rawMaterials.filter((material) => material.branch_id === form.branch_id) : [],
    [rawMaterials, form.branch_id],
  );
  const selectedRawIds = useMemo(
    () => new Set(lineItems.filter((line) => line.line_type === 'raw' && line.raw_material_id).map((line) => line.raw_material_id)),
    [lineItems],
  );

  const subtotal = useMemo(() => lineItems.reduce((s, i) => s + i.quantity * i.unit_cost, 0), [lineItems]);

  const openAdd = () => {
    const allowed = guardPurchase({
      warehousesCount: warehouses.length,
      suppliersCount: suppliers.length,
      productsCount: products.length,
      rawMaterialsCount: rawMaterials.length,
      formData: { form, lineItems },
    });
    if (!allowed) return;

    setEditingPurchase(null);
    const targetBranchId = branchFilter || user?.branch_id || branches[0]?.id || '';
    const targetSupplier = suppliers.find((supplier) => supplier.branch_id === targetBranchId);
    const targetWarehouse = warehouses.find((warehouse) => warehouse.branch_id === targetBranchId);
    setForm({
      supplier_id: targetSupplier?.id || '',
      warehouse_id: targetWarehouse?.id || '',
      branch_id: targetBranchId,
      payment_method: 'cash',
      notes: '',
    });
    setLineItems([{ ...EMPTY_LINE }]);
    setModalOpen(true);
  };

  const openEdit = async (purchase: Purchase) => {
    if (!can('purchases.manage') || purchase.status !== 'completed') return;
    const { data, error: itemsError } = await fetchEditablePurchaseItems(purchase.id);
    if (itemsError) { show(itemsError.message, 'error'); return; }

    const editableLines = ((data || []) as Array<Record<string, unknown>>).map((row) => ({
      line_type: row.raw_material_id ? 'raw' as const : 'product' as const,
      product_id: String(row.product_id || ''),
      raw_material_id: String(row.raw_material_id || ''),
      unit_name: String(row.unit_name || 'piece'),
      quantity: Number(row.quantity || 0),
      unit_cost: Number(row.unit_cost || 0),
    }));
    if (editableLines.length === 0) {
      show(lang === 'ar' ? 'لا توجد بنود قابلة للتعديل في الفاتورة' : 'No editable items were found for this invoice', 'error');
      return;
    }

    setEditingPurchase(purchase);
    setForm({
      supplier_id: purchase.supplier_id || '',
      warehouse_id: purchase.warehouse_id || '',
      branch_id: purchase.branch_id || '',
      payment_method: purchase.payment_method || 'cash',
      notes: purchase.notes || '',
    });
    setLineItems(editableLines);
    setViewModal(null);
    setModalOpen(true);
  };

  const addLine = () => setLineItems([...lineItems, { ...EMPTY_LINE }]);
  const updateLine = (i: number, field: keyof PurchaseFormItem, value: string | number) => setLineItems(current => current.map((line, idx) => {
    if (idx !== i) return line;
    if (line.line_type === 'raw' && field === 'unit_name') return { ...line, unit_name: String(value), unit_cost: convertPurchaseUnitPrice(line.unit_cost, line.unit_name, String(value)) ?? 0 };
    return { ...line, [field]: value };
  }));
  const removeLine = (i: number) => setLineItems(lineItems.filter((_, idx) => idx !== i));

  const rawUnitName = (id: string) => {
    const rm = rawMaterials.find((m) => m.id === id);
    return rm?.unit?.symbol || rm?.unit?.name || 'وحدة';
  };

  const purchaseUnitOptions = (id: string) => {
    const stockUnit = rawUnitName(id);
    const normalized = stockUnit.trim().toLowerCase();
    if (['جم', 'g', 'gr', 'gm', 'gram', 'grams'].includes(normalized)) {
      return [
        { value: 'جم', label: lang === 'ar' ? 'جرام' : 'g' },
        { value: 'kg', label: lang === 'ar' ? 'كيلوجرام' : 'kg' },
      ];
    }
    if (['كجم', 'كغ', 'كيلو', 'kg', 'kgs', 'kilogram', 'kilograms'].includes(normalized)) {
      return [
        { value: 'kg', label: lang === 'ar' ? 'كيلوجرام' : 'kg' },
        { value: 'جم', label: lang === 'ar' ? 'جرام' : 'g' },
      ];
    }
    if (['مل', 'ml', 'mil', 'milliliter', 'milliliters'].includes(normalized)) {
      return [
        { value: 'مل', label: lang === 'ar' ? 'مل' : 'ml' },
        { value: 'liter', label: lang === 'ar' ? 'لتر' : 'liter' },
      ];
    }
    if (['ل', 'لتر', 'l', 'lt', 'liter', 'litre', 'liters', 'litres'].includes(normalized)) {
      return [
        { value: 'liter', label: lang === 'ar' ? 'لتر' : 'liter' },
        { value: 'مل', label: lang === 'ar' ? 'مل' : 'ml' },
      ];
    }
    if (['قطعة', 'حبة', 'each', 'ea', 'pcs', 'pc', 'piece', 'pieces'].includes(normalized)) {
      return [{ value: 'قطعة', label: lang === 'ar' ? 'قطعة' : 'each' }];
    }
    if (['كيس', 'باكيت', 'packet', 'pack', 'bag'].includes(normalized)) {
      return [{ value: 'كيس', label: lang === 'ar' ? 'كيس' : 'packet' }];
    }
    return [{ value: stockUnit, label: stockUnit }];
  };

  const rawLineDefaults = (rawMaterialId: string) => {
    const material = rawMaterials.find((raw) => raw.id === rawMaterialId);
    const stockUnit = rawUnitName(rawMaterialId);
    const unit = purchaseUnitOptions(rawMaterialId)[0]?.value ?? stockUnit;
    const approvedPrice = Number(material?.default_cost ?? 0);
    const price = Number.isFinite(approvedPrice) && approvedPrice >= 0 ? approvedPrice : 0;
    return {
      raw_material_id: rawMaterialId,
      unit_name: unit,
      unit_cost: convertPurchaseUnitPrice(price, stockUnit, unit) ?? price,
    };
  };

  const updateRawMaterial = (index: number, rawMaterialId: string) => {
    const defaults = rawLineDefaults(rawMaterialId);
    setLineItems((current) => current.map((line, idx) => (
      idx === index && line.raw_material_id !== rawMaterialId ? { ...line, ...defaults } : line
    )));
  };

  const addQuickRawMaterial = (id: string) => {
    if (!formRawMaterials.some((material) => material.id === id)) return;
    const next: PurchaseFormItem = { ...EMPTY_LINE, ...rawLineDefaults(id), line_type: 'raw', quantity: 0 };
    setLineItems((current) => {
      if (current.some((line) => line.line_type === 'raw' && line.raw_material_id === id)) return current;
      if (current.length === 1 && !current[0].product_id && !current[0].raw_material_id) return [next];
      return [...current, next];
    });
  };

  const rawQuantityInputs = () => Array.from(lineGrid.current?.querySelectorAll<HTMLInputElement>('[data-purchase-raw-quantity]') ?? []);

  const focusQuantity = (input?: HTMLInputElement) => {
    input?.focus();
    input?.select();
  };

  const moveRawQuantity = (event: KeyboardEvent<HTMLInputElement>) => {
    if (
      (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing
    ) return;
    const inputs = rawQuantityInputs();
    const from = inputs.indexOf(event.currentTarget);
    if (from < 0) return;
    event.preventDefault(); // At either edge, do not turn the arrow into a stock quantity change.
    focusQuantity(inputs[from + (event.key === 'ArrowDown' ? 1 : -1)]);
  };

  const openInlineRaw = (lineIndex: number) => {
    if (!can('raw_materials.manage')) return;
    setRawTargetLine(lineIndex);
    setRawForm({ code: '', name: '', unit_id: '' });
    setRawModalOpen(true);
  };

  const saveInlineRaw = async () => {
    if (!can('raw_materials.manage')) {
      show(lang === 'ar' ? 'لا تملك صلاحية إدارة الخامات' : 'Raw-material manage permission is required', 'error');
      return;
    }
    if (!rawForm.code.trim() || !rawForm.name.trim() || !rawForm.unit_id) {
      show(lang === 'ar' ? 'الكود واسم الخامة ووحدة القياس مطلوبة' : 'Code, raw-material name, and measurement unit are required', 'error');
      return;
    }
    if (!form.branch_id) {
      show(lang === 'ar' ? 'حدد الفرع أولًا' : 'Select the branch first', 'error');
      return;
    }

    const payload = {
      code: rawForm.code.trim(),
      name: rawForm.name.trim(),
      unit_id: rawForm.unit_id,
      category: null,
      min_stock: 0,
      default_cost: 0,
      description: null,
      branch_id: form.branch_id,
      is_active: true,
    };
    const { data, error: rawError } = await createPurchaseRawMaterial(payload);
    if (rawError) { show(rawError.message, 'error'); return; }

    const created = data as RawMaterial;
    const selectedUnit = rawUnits.find((unit) => unit.id === rawForm.unit_id);
    const createdWithUnit = {
      ...created,
      unit: selectedUnit ? { ...selectedUnit } : undefined,
    } as RawMaterial;
    setRawMaterials((current) => [...current, createdWithUnit].sort((a, b) => a.name.localeCompare(b.name)));

    if (rawTargetLine !== null) {
      const unitName = selectedUnit?.symbol || selectedUnit?.name || 'وحدة';
      setLineItems((current) => current.map((line, idx) => idx === rawTargetLine
        ? { ...line, line_type: 'raw', raw_material_id: created.id, product_id: '', unit_name: unitName, unit_cost: 0 }
        : line));
    }
    await logAudit('create', 'raw_materials', created.id, { unit_id: rawForm.unit_id, source: 'purchase_invoice' });
    setRawModalOpen(false);
    setRawTargetLine(null);
    show(lang === 'ar' ? 'تم إنشاء الخامة وإضافتها للفاتورة' : 'Raw material created and selected', 'success');
  };

  const save = async () => {
    if(savingRef.current)return;
    savingRef.current=true;setSaving(true);
    try{
    const allowed = guardPurchase({
      warehousesCount: warehouses.length,
      suppliersCount: suppliers.length,
      productsCount: products.length,
      rawMaterialsCount: rawMaterials.length,
      formData: { form, lineItems },
    });
    if (!allowed) return;

    const validItems = lineItems.filter((l) => (l.line_type === 'product' ? l.product_id : l.raw_material_id) && l.quantity > 0);
    if (!form.supplier_id) { show(t('required') + ': ' + t('supplier'), 'error'); return; }
    if (validItems.length === 0) { show(t('required') + ': ' + t('addProduct'), 'error'); return; }
    const hasProductLines = validItems.some((l) => l.line_type === 'product');
    if (hasProductLines && !form.warehouse_id) { show(t('required') + ': ' + t('warehouse'), 'error'); return; }

    const totalValue = validItems.reduce((s, i) => s + i.quantity * i.unit_cost, 0);
    const rpcItems = validItems.map((i) => ({
      ...(i.line_type === 'raw' ? { raw_material_id: i.raw_material_id } : { product_id: i.product_id }),
      unit_name: i.unit_name || (i.line_type === 'raw' ? rawUnitName(i.raw_material_id) : 'piece'),
      quantity: i.quantity,
      unit_cost: i.unit_cost,
    }));

    if (editingPurchase) {
      const { data, error: updateError } = await api.trade.updatePurchase({
        p_purchase_id: editingPurchase.id,
        p_supplier_id: form.supplier_id,
        p_warehouse_id: form.warehouse_id || null,
        p_subtotal: totalValue,
        p_discount_amount: 0,
        p_tax_amount: 0,
        p_total: totalValue,
        p_paid_amount: totalValue,
        p_payment_method: form.payment_method,
        p_notes: form.notes,
        p_items: rpcItems,
      });
      if (updateError) {
        const handled = interceptDbError(updateError, 'purchase_create', 'تعديل فاتورة مشتريات', 'Edit Purchase Invoice', { purchaseId: editingPurchase.id, form, lineItems });
        if (!handled) show(updateError.message, 'error');
        return;
      }
      const result = data as RpcResult | null;
      if (!result?.success) {
        show(result?.detail || result?.error || t('error'), 'error');
        return;
      }
      await refreshRawPrices();
      await logAudit('update', 'purchases', result.purchase_id || editingPurchase.id, { previous_purchase_id: editingPurchase.id, total: totalValue });
      show(lang === 'ar' ? 'تم تعديل فاتورة المشتريات بأمان' : 'Purchase invoice updated safely', 'success');
      setEditingPurchase(null);
      setModalOpen(false);
      reloadPurchases();
      return;
    }

    // No receipt keeps the existing purchase path. A receipt-bearing
    // branch must resolve its exact dated basis before consuming a serial.
    const single=validItems.length===1?validItems[0]:null;
    const itemType=single?(single.line_type==='raw'?'raw_material':'product'):null;
    const itemId=single?(single.line_type==='raw'?single.raw_material_id:single.product_id):null;
    const batchCandidate=validItems.length>1&&validItems.length<=50&&validItems.every(l=>l.line_type==='product')
      &&new Set(validItems.map(l=>l.product_id)).size===validItems.length;
    const rawBatchCandidate=validItems.length>1&&validItems.length<=50&&validItems.every(l=>l.line_type==='raw')
      &&new Set(validItems.map(l=>l.raw_material_id)).size===validItems.length;
    const mixedProducts=validItems.filter(l=>l.line_type==='product').map(l=>l.product_id),mixedRaw=validItems.filter(l=>l.line_type==='raw').map(l=>l.raw_material_id);
    const mixedBatchCandidate=validItems.length<=50&&mixedProducts.length>0&&mixedRaw.length>0&&mixedProducts.length+mixedRaw.length===validItems.length&&new Set(mixedProducts).size===mixedProducts.length&&new Set(mixedRaw).size===mixedRaw.length;
    const {data:admission,error:admissionError}=batchCandidate
      ? await api.trade.getFiscalProductPurchaseBatchAdmission({p_branch_id:form.branch_id,p_product_ids:validItems.map(l=>l.product_id),p_payment_method:form.payment_method})
      : rawBatchCandidate ? await api.trade.getFiscalRawPurchaseBatchAdmission({p_branch_id:form.branch_id,p_raw_material_ids:validItems.map(l=>l.raw_material_id),p_payment_method:form.payment_method})
      : mixedBatchCandidate ? await api.trade.getFiscalMixedPurchaseBatchAdmission({p_branch_id:form.branch_id,p_product_ids:mixedProducts,p_raw_material_ids:mixedRaw,p_payment_method:form.payment_method})
      : await api.trade.getFiscalPurchaseAdmissionState({p_branch_id:form.branch_id,p_item_type:itemType,p_item_id:itemId,p_payment_method:form.payment_method});
    if(admissionError||!admission?.success||!admission.mode){
      show(lang==='ar'?'تعذر التأكد من الفترة المالية قبل حفظ المشتريات':'Could not verify the financial period before saving the purchase','error');return;
    }
    let fiscalPayload:Omit<Parameters<typeof api.trade.processFiscalPurchase>[0],'p_operation_id'|'p_invoice_number'>|null=null;
    let fiscalBatchPayload:Omit<Parameters<typeof api.trade.processFiscalProductPurchaseBatch>[0],'p_operation_id'|'p_invoice_number'>|null=null;
    let fiscalRawBatchPayload:Omit<Parameters<typeof api.trade.processFiscalRawPurchaseBatch>[0],'p_operation_id'|'p_invoice_number'>|null=null;
    let fiscalMixedBatchPayload:Omit<Parameters<typeof api.trade.processFiscalMixedPurchaseBatch>[0],'p_operation_id'|'p_invoice_number'>|null=null;
    let storageKey='',payloadKey='';
    let pending:{key:string;operationId:string;invoiceNumber:string}|null=null;
    if(admission.mode==='fiscal'){
      if(!admission.ready||!admission.business_date||!form.warehouse_id||form.notes.trim()!==''
        ||(form.payment_method!=='cash'&&form.payment_method!=='credit')){
        show(lang==='ar'?'الفترة الجديدة تحتاج فاتورة بمصدر ووحدات معتمدة. هذه العملية غير متاحة دون إثباتها.':'The new period requires a purchase with supported source and units. This operation is not available without verification.','error');return;
      }
      const payment: 'cash'|'credit'=form.payment_method;
      let treasuryId:string|null=null;
      if(payment==='cash'){
        if(!admission.eligible_cash_account_id){show(lang==='ar'?'خزنة نقدية معتمدة غير متاحة':'No approved cash account is available','error');return;}
        if(fiscalFunding?.branch!==form.branch_id||fiscalFunding.selected!==admission.eligible_cash_account_id){
          setFiscalFunding({branch:form.branch_id,id:admission.eligible_cash_account_id,name:admission.eligible_cash_account_name||t('cash'),selected:''});
          show(lang==='ar'?'اختر خزنة الفرع المحددة قبل الحفظ':'Select the exact branch cash account before saving','info');return;
        }
        treasuryId=fiscalFunding.selected;
      }
      if(batchCandidate){
        const approvedItems='items' in admission&&Array.isArray(admission.items)?admission.items.filter((row):row is {product_id:string;unit_id:string;unit_name:string}=>'product_id' in row):[];
        if(approvedItems.length!==validItems.length||new Set(approvedItems.map(row=>row.product_id)).size!==validItems.length){
          show(lang==='ar'?'تعذر التأكد من وحدات كل الأصناف في الفاتورة':'Could not verify every product unit in the invoice','error');return;
        }
        const items:Parameters<typeof api.trade.processFiscalProductPurchaseBatch>[0]['p_items']=[];
        for(const line of validItems){
          const approved=approvedItems.find(row=>row.product_id===line.product_id);
          const basis=approved?.unit_id&&approved.unit_name?fiscalPurchaseBasis(line,approved.unit_name):null;
          if(!approved||!basis){show(lang==='ar'?'وحدة أو مبلغ أحد الأصناف لا يطابق الوحدة المعتمدة دون تقريب.':'A product unit or amount cannot match its approved base unit without rounding.','error');return;}
          items.push({product_id:line.product_id,unit_id:approved.unit_id,quantity:basis.quantity,unit_cost:basis.unit_cost});
        }
        items.sort((a,b)=>a.product_id.localeCompare(b.product_id));
        fiscalBatchPayload={p_branch_id:form.branch_id,p_business_date:admission.business_date,p_supplier_id:form.supplier_id,p_warehouse_id:form.warehouse_id,
          p_treasury_id:treasuryId,p_items:items,p_payment_method:payment};
      }else if(rawBatchCandidate){
        const approvedItems='items' in admission&&Array.isArray(admission.items)?admission.items.filter((row):row is {raw_material_id:string;unit_id:string;unit_name:string}=>'raw_material_id' in row):[];
        if(approvedItems.length!==validItems.length||new Set(approvedItems.map(row=>row.raw_material_id)).size!==validItems.length){
          show(lang==='ar'?'تعذر التأكد من وحدات كل الخامات في الفاتورة':'Could not verify every raw material unit in the invoice','error');return;
        }
        const items:Parameters<typeof api.trade.processFiscalRawPurchaseBatch>[0]['p_items']=[];
        for(const line of validItems){
          const approved=approvedItems.find(row=>row.raw_material_id===line.raw_material_id);
          const basis=approved?.unit_id&&approved.unit_name?fiscalPurchaseBasis(line,approved.unit_name):null;
          if(!approved||!basis){show(lang==='ar'?'وحدة أو مبلغ إحدى الخامات لا يطابق الوحدة المعتمدة دون تقريب.':'A raw material unit or amount cannot match its approved base unit without rounding.','error');return;}
          items.push({raw_material_id:line.raw_material_id,unit_id:approved.unit_id,quantity:basis.quantity,unit_cost:basis.unit_cost});
        }
        items.sort((a,b)=>a.raw_material_id.localeCompare(b.raw_material_id));
        fiscalRawBatchPayload={p_branch_id:form.branch_id,p_business_date:admission.business_date,p_supplier_id:form.supplier_id,p_warehouse_id:form.warehouse_id,
          p_treasury_id:treasuryId,p_items:items,p_payment_method:payment};
      }else if(mixedBatchCandidate){
        const approvedItems='items' in admission&&Array.isArray(admission.items)?admission.items:[];
        if(approvedItems.length!==validItems.length){show(lang==='ar'?'تعذر التأكد من وحدات كل بنود الفاتورة':'Could not verify every invoice line unit','error');return;}
        const items:Parameters<typeof api.trade.processFiscalMixedPurchaseBatch>[0]['p_items']=[];
        for(const line of validItems){
          const matching=approvedItems.filter(row=>line.line_type==='product'?'product_id' in row&&row.product_id===line.product_id:'raw_material_id' in row&&row.raw_material_id===line.raw_material_id);
          const approved=matching.length===1?matching[0]:null;
          const basis=approved?.unit_id&&approved.unit_name?fiscalPurchaseBasis(line,approved.unit_name):null;
          if(!approved||!basis){show(lang==='ar'?'وحدة أو مبلغ بند لا يطابق الوحدة المعتمدة دون تقريب.':'An invoice line unit or amount cannot match its approved unit without rounding.','error');return;}
          const values={unit_id:approved.unit_id,quantity:basis.quantity,unit_cost:basis.unit_cost};
          items.push(line.line_type==='product'?{product_id:line.product_id,...values}:{raw_material_id:line.raw_material_id,...values});
        }
        const key=(row:typeof items[number])=>'product_id' in row?'product:'+row.product_id:'raw:'+row.raw_material_id;
        items.sort((a,b)=>key(a).localeCompare(key(b)));
        fiscalMixedBatchPayload={p_branch_id:form.branch_id,p_business_date:admission.business_date,p_supplier_id:form.supplier_id,p_warehouse_id:form.warehouse_id,p_treasury_id:treasuryId,p_items:items,p_payment_method:payment};
      }else{
        if(!single||!itemId||!itemType||!('item_id' in admission)||admission.item_id!==itemId||admission.item_type!==itemType||!admission.unit_name){
          show(lang==='ar'?'الفترة الجديدة تحتاج مسار مشتريات مثبت. الفاتورة ذات البنود غير المعتمدة أو المكررة غير متاحة حاليًا.':'The new period requires a verified purchase path. Unverified or duplicate invoice lines are not available yet.','error');return;
        }
        const basis=fiscalPurchaseBasis(single,admission.unit_name);
        if(!basis||(itemType==='product'&&!admission.unit_id)){
          show(lang==='ar'?'وحدة الفاتورة أو مبلغها لا يطابق الوحدة المعتمدة دون تقريب.':'The invoice unit or amount cannot match the approved base unit without rounding.','error');return;
        }
        fiscalPayload={p_branch_id:form.branch_id,p_business_date:admission.business_date,p_supplier_id:form.supplier_id,
          p_warehouse_id:form.warehouse_id,p_treasury_id:treasuryId,p_item_type:itemType,p_item_id:itemId,
          p_unit_id:itemType==='product'?admission.unit_id!:null,p_quantity:basis.quantity,p_unit_cost:basis.unit_cost,p_payment_method:payment};
      }
      storageKey='fiscal-purchase-pending:'+user?.id+':'+form.branch_id;
      payloadKey=JSON.stringify(fiscalPayload??fiscalBatchPayload??fiscalRawBatchPayload??fiscalMixedBatchPayload);
      try{
        const stored=sessionStorage.getItem(storageKey);
        if(stored){pending=JSON.parse(stored) as {key:string;operationId:string;invoiceNumber:string};
          if(!pending||pending.key!==payloadKey||!pending.operationId||!pending.invoiceNumber){
           show(lang==='ar'?'توجد محاولة مشتريات سابقة لم تُحسم. أعد نفس بياناتها قبل إنشاء فاتورة أخرى.':'A previous purchase attempt is unresolved. Retry its exact details before creating another.','error');return;
          }
        }else{
          const probe=storageKey+':probe';sessionStorage.setItem(probe,'1');sessionStorage.removeItem(probe);
        }
      }catch{show(lang==='ar'?'لا يمكن حفظ معرّف العملية بأمان':'Could not preserve the purchase operation safely','error');return;}
    }
    let invoiceNumber=pending?.invoiceNumber||'';
    if(!invoiceNumber){
      const { data: serialRes, error: serialError } = await api.trade.nextDocumentNumber({ p_type: 'purchase' });
      if (serialError || !serialRes?.success) {
        const handled = interceptDbError(serialError, 'purchase_create', 'تسجيل مشتريات', 'Create Purchase Invoice', { form, lineItems });
        if (!handled) show(serialError?.message || (serialRes as { detail?: string } | null)?.detail || t('error'), 'error');
        return;
      }
      invoiceNumber=(serialRes as {number?:string}).number||'';
      if(!invoiceNumber&&(fiscalPayload||fiscalBatchPayload||fiscalRawBatchPayload||fiscalMixedBatchPayload)){show(lang==='ar'?'رقم الفاتورة غير متاح':'Invoice number unavailable','error');return;}
      if(!invoiceNumber)invoiceNumber=generateInvoiceNumber('PUR');
    }
    if((fiscalPayload||fiscalBatchPayload||fiscalRawBatchPayload||fiscalMixedBatchPayload)&&!pending){
      pending={key:payloadKey,operationId:crypto.randomUUID(),invoiceNumber};
      try{sessionStorage.setItem(storageKey,JSON.stringify(pending));}
      catch{show(lang==='ar'?'لا يمكن حفظ معرّف العملية بأمان':'Could not preserve the purchase operation safely','error');return;}
    }
    const { data, error } = fiscalMixedBatchPayload&&pending
     ? await api.trade.processFiscalMixedPurchaseBatch({...fiscalMixedBatchPayload,p_operation_id:pending.operationId,p_invoice_number:pending.invoiceNumber})
     : fiscalRawBatchPayload&&pending
     ? await api.trade.processFiscalRawPurchaseBatch({...fiscalRawBatchPayload,p_operation_id:pending.operationId,p_invoice_number:pending.invoiceNumber})
     : fiscalBatchPayload&&pending
     ? await api.trade.processFiscalProductPurchaseBatch({...fiscalBatchPayload,p_operation_id:pending.operationId,p_invoice_number:pending.invoiceNumber})
     : fiscalPayload&&pending
     ? await api.trade.processFiscalPurchase({...fiscalPayload,p_operation_id:pending.operationId,p_invoice_number:pending.invoiceNumber})
     : await api.trade.processPurchase({
      p_invoice_number: invoiceNumber,
      p_supplier_id: form.supplier_id,
      p_branch_id: form.branch_id || null,
      p_warehouse_id: form.warehouse_id || null,
      p_subtotal: totalValue,
      p_discount_amount: 0,
      p_tax_amount: 0,
      p_total: totalValue,
      p_paid_amount: totalValue,
      p_payment_method: form.payment_method,
      p_status: 'completed',
      p_notes: form.notes,
      p_items: rpcItems,
    });
    if (error) {
      const handled = interceptDbError(error, 'purchase_create', 'تسجيل مشتريات', 'Create Purchase Invoice', { form, lineItems });
      if (!handled) {
        show(error.message, 'error');
      }
      return;
    }
    const result = data as RpcResult | null;
    if (!result?.success) {
      if((fiscalPayload||fiscalBatchPayload||fiscalRawBatchPayload||fiscalMixedBatchPayload)&&result?.success===false&&typeof result.error==='string'&&result.error!=='FISCAL_PURCHASE_OPERATION_CONFLICT'){try{sessionStorage.removeItem(storageKey);}catch{/* retain exact retry if storage fails */}}
      const handled = interceptDbError(result?.detail || result?.error, 'purchase_create', 'تسجيل مشتريات', 'Create Purchase Invoice', { form, lineItems });
      if (!handled) {
        show(result?.detail || result?.error || t('error'), 'error');
      }
      return;
    }

    if((fiscalPayload||fiscalBatchPayload||fiscalRawBatchPayload||fiscalMixedBatchPayload)&&!result.purchase_id){show(lang==='ar'?'لم تتأكد نتيجة الحفظ. أعد نفس المحاولة.':'The purchase result was not verified. Retry the same intent.','error');return;}
    if(fiscalPayload||fiscalBatchPayload||fiscalRawBatchPayload||fiscalMixedBatchPayload){try{sessionStorage.removeItem(storageKey);}catch{/* committed operation remains replay-safe */}setFiscalFunding(null);}
    await refreshRawPrices();
    await logAudit('create', 'purchases', result.purchase_id || '', { invoice: invoiceNumber, total: totalValue });
    show(t('saveSuccess'), 'success');
    setModalOpen(false);
    reloadPurchases();
    }catch{show(lang==='ar'?'لم تتأكد نتيجة حفظ المشتريات':'Purchase save result was not verified','error');}
    finally{savingRef.current=false;setSaving(false);}
  };

  const viewPurchase = async (p: Purchase) => {
    setViewModal(p);
    const { data } = await fetchPurchaseViewItems(p.id);
    setViewItems((data || []).map((i: Record<string, unknown>) => ({
      name: (i.product as { name: string })?.name || (i.raw_material as { name: string })?.name || '-',
      quantity: Number(i.quantity),
      unit_name: String(i.unit_name || ''),
      unit_cost: Number(i.unit_cost),
      total: Number(i.total),
    })));
  };

  const handleExport = async () => {
    const all = await fetchAllPurchases();
    const exportRows = all.filter((p) => showCorrectionRevisions || !isCorrectionRevision(p));
    const names = await fetchMovementActors('purchases', exportRows.map(p => p.id)).catch((): LabelMap => new Map());
    exportToExcel(exportRows.map((p) => ({
      Invoice: p.invoice_number,
      PurchasedBy: movementActorLabel(names, p.id, 'buyer_id', lang === 'ar'),
      ApprovedBy: movementActorLabel(names, p.id, 'approved_by', lang === 'ar'),
      Date: formatDate(p.created_at, lang),
      Supplier: (p as Purchase & { supplier?: Supplier }).supplier?.name || '',
      Payment: purchasePaymentLabel(p.payment_method, lang as 'ar' | 'en'),
      Total: p.total,
      Paid: Number(p.paid_amount || 0),
      Returned: Number(p.returned_amount || 0),
      SupplierOutstanding: supplierOutstanding(p.total, p.paid_amount, p.returned_amount),
      Status: purchaseStatusLabel(p.status),
    })), 'purchases');
  };

  async function refreshRawPrices() {
    try {
      const prices = rawCurrentPriceMap(await loadRawMaterialDisplayPrices(branchFilter || null));
      setRawMaterials(current => current.map(raw => branchFilter && raw.branch_id !== branchFilter ? raw : ({ ...raw, default_cost: prices[raw.id] ?? raw.default_cost })));
    } catch (error) {
      show(error instanceof Error ? error.message : String(error), 'error');
    }
  }

  const changeOrderStatus = async (p: Purchase, status: string) => {
    const { data, error: err } = await api.procurement.updatePurchaseOrderStatus({ p_purchase_id: p.id, p_status: status });
    if (err) { show(err.message, 'error'); return; }
    const result = data as RpcResult | null;
    if (!result?.success) { show(result?.detail || result?.error || t('error'), 'error'); return; }
    show(t('saveSuccess'), 'success');
    reloadPurchases();
  };

  const deletePurchase = async (p: Purchase) => {
    const confirmed = window.confirm(
      lang === 'ar'
        ? `${p.status === 'returned' ? 'حذف الفاتورة المرتجعة' : 'حذف فاتورة الشراء'} ${p.invoice_number} نهائيًا؟`
        : `Permanently delete ${p.status === 'returned' ? 'returned ' : ''}purchase invoice ${p.invoice_number}?`
    );
    if (!confirmed) return;

    if (p.status === 'submitted') {
      const { data, error: err } = await api.procurement.updatePurchaseOrderStatus({ p_purchase_id: p.id, p_status: 'cancelled' });
      if (err) { show(err.message, 'error'); return; }
      const result = data as RpcResult | null;
      if (!result?.success) { show(result?.detail || result?.error || t('error'), 'error'); return; }
    } else {
      const { data, error: err } = await api.trade.deletePurchase({ p_purchase_id: p.id });
      if (err) { show(err.message, 'error'); return; }
      const result = data as RpcResult | null;
      if (!result?.success) { show(result?.detail || result?.error || t('error'), 'error'); return; }
    }

    await refreshRawPrices();
    show(lang === 'ar' ? 'تم حذف فاتورة الشراء' : 'Purchase invoice deleted', 'success');
    if (viewModal?.id === p.id) setViewModal(null);
    reloadPurchases();
  };

  const reversePurchase = async (p: Purchase) => {
    const confirmed = window.confirm(
      lang === 'ar'
        ? `سيتم عمل مرتجع كامل للفاتورة ${p.invoice_number} وعكس المخزون والأثر المحاسبي. هل تريد المتابعة؟`
        : `This will fully return ${p.invoice_number} and reverse its inventory/accounting impact. Continue?`
    );
    if (!confirmed) return;

    const reason = window.prompt(
      lang === 'ar' ? 'سبب إلغاء/عكس فاتورة الشراء:' : 'Reason for reversing this purchase invoice:',
      lang === 'ar' ? 'إلغاء فاتورة شراء' : 'Purchase invoice reversal'
    );
    if (reason === null) return;

    const { data, error: err } = await api.trade.processPurchaseReturn({
      p_purchase_id: p.id,
      p_items: null,
      p_reason: reason.trim() || (lang === 'ar' ? 'إلغاء فاتورة شراء' : 'Purchase invoice reversal'),
    });
    if (err) { show(err.message, 'error'); return; }
    const result = data as RpcResult | null;
    if (!result?.success) { show(result?.detail || result?.error || t('error'), 'error'); return; }

    await refreshRawPrices();
    show(lang === 'ar' ? 'تم عكس فاتورة الشراء بالكامل' : 'Purchase invoice fully reversed', 'success');
    if (viewModal?.id === p.id) setViewModal(null);
    reloadPurchases();
  };

  const canReversePurchase = can('purchases.manage');
  const purchaseStatusLabel = (status: string) => {
    const labels: Record<string, { ar: string; en: string }> = {
      draft: { ar: 'مسودة', en: 'Draft' },
      submitted: { ar: 'مرسلة', en: 'Submitted' },
      approved: { ar: 'معتمدة', en: 'Approved' },
      partial: { ar: 'استلام جزئي', en: 'Partial' },
      completed: { ar: 'مكتملة', en: 'Completed' },
      cancelled: { ar: 'ملغاة', en: 'Cancelled' },
      returned: { ar: 'مرتجع', en: 'Returned' },
    };
    return labels[status]?.[lang === 'ar' ? 'ar' : 'en'] || status;
  };

  const movementActors = useMovementActors('purchases', items);
  const columns: Column<Purchase>[] = [
    movementActors.column('buyer_id', lang === 'ar' ? 'منفذ الشراء' : 'Purchased by', lang === 'ar'),
    movementActors.column('approved_by', lang === 'ar' ? 'اعتمد بواسطة' : 'Approved by', lang === 'ar'),
    { key: 'invoice_number', header: t('invoice'), render: (p) => <span className="font-medium text-ui-text">{p.invoice_number}</span> },
    { key: 'supplier', header: t('supplier'), render: (p) => (p as Purchase & { supplier?: Supplier }).supplier?.name || '-' },
    { key: 'branch', header: t('branch'), render: (p) => <BranchBadge name={branches.find((b) => b.id === p.branch_id)?.name || '-'} /> },
    { key: 'created_at', header: t('date'), render: (p) => formatDate(p.created_at, lang) },
    { key: 'total', header: t('total'), render: (p) => <span className="font-semibold text-ui-text">{formatCurrency(p.total, currency, lang)}</span> },
    { key: 'supplier_outstanding', header: lang === 'ar' ? 'مستحق للمورد' : 'Supplier outstanding', render: (p) => {
      const outstanding = supplierOutstanding(p.total, p.paid_amount, p.returned_amount);
      return <span className={outstanding > 0 ? 'font-semibold text-ui-warning' : 'text-ui-subtle'}>{formatCurrency(outstanding, currency, lang)}</span>;
    }},
    { key: 'status', header: t('status'), render: (p) => <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${p.status === 'returned' ? 'bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-300' : 'bg-ui-success-soft text-ui-success'}`}>{purchaseStatusLabel(p.status)}</span> },
    { key: 'actions', header: t('actions'), render: (p) => (
      <div className="flex items-center gap-1 justify-end">
        {p.status === 'draft' && can('purchases.manage') && (
          <button title={t('submitOrder')} onClick={() => changeOrderStatus(p, 'submitted')} className="ui-icon-action ui-icon-action-info"><Send className="w-4 h-4" /></button>
        )}
        {p.status === 'submitted' && can('purchases.manage') && (
          <button title={t('approveOrder')} onClick={() => changeOrderStatus(p, 'approved')} className="p-1.5 rounded-md hover:bg-ui-success-soft text-ui-success"><Check className="w-4 h-4" /></button>
        )}
        {['draft', 'submitted'].includes(p.status) && can('purchases.manage') && (
          <button title={t('cancel')} onClick={() => changeOrderStatus(p, 'cancelled')} className="p-1.5 rounded-md hover:bg-ui-page-alt dark:hover:bg-ui-page-alt text-ui-subtle"><X className="w-4 h-4" /></button>
        )}
        {['approved', 'submitted', 'partial'].includes(p.status) && can('purchases.receiving') && (
          <button title={t('receive')} onClick={() => navigate(`/purchases/receiving?purchaseId=${encodeURIComponent(p.id)}`)} className="p-1.5 rounded-md hover:bg-purple-50 dark:hover:bg-purple-900/20 text-purple-500"><PackageOpen className="w-4 h-4" /></button>
        )}
        {p.status === 'completed' && can('purchases.manage') && (
          <button
            title={lang === 'ar' ? 'تعديل فاتورة المشتريات' : 'Edit purchase invoice'}
            onClick={(e) => { e.stopPropagation(); void openEdit(p); }}
            className="ui-icon-action ui-icon-action-info"
          >
            <Edit2 className="w-4 h-4" />
          </button>
        )}
        {['draft', 'submitted', 'cancelled', 'returned'].includes(p.status) && can('purchases.delete') && (
          <button
            title={lang === 'ar' ? (p.status === 'returned' ? 'حذف الفاتورة المرتجعة' : 'حذف فاتورة الشراء') : (p.status === 'returned' ? 'Delete returned purchase invoice' : 'Delete purchase invoice')}
            onClick={(e) => { e.stopPropagation(); void deletePurchase(p); }}
            className="ui-icon-action ui-icon-action-danger"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        )}
        {p.status === 'completed' && canReversePurchase && (
          <button
            title={lang === 'ar' ? 'إلغاء/عكس فاتورة الشراء' : 'Reverse purchase invoice'}
            onClick={(e) => { e.stopPropagation(); void reversePurchase(p); }}
            className="p-1.5 rounded-md hover:bg-amber-50 dark:hover:bg-amber-900/20 text-amber-600"
          >
            <RotateCcw className="w-4 h-4" />
          </button>
        )}
        <button onClick={() => viewPurchase(p)} className="ui-icon-action ui-icon-action-info"><Eye className="w-4 h-4" /></button>
      </div>
    )},
  ];

  return (
    <DesignSurface testId="purchases-page">
      <DesignPageHeader title={t('purchases')} actions={
        <>
          <Button variant="outline" size="sm" onClick={handleExport} disabled={applyingSearch || loading}><Download className="w-4 h-4" /> {t('exportExcel')}</Button>
          {can('purchases.manage') && (
            <Button size="sm" onClick={openAdd}><Plus className="w-4 h-4" /> {t('add')}</Button>
          )}
        </>
      } />

      {!history.unlimited && (
        <div className="mb-3 rounded-xl border border-ui-warning/30 bg-ui-warning-soft px-4 py-3 text-sm text-ui-warning">
          {lang === 'ar'
            ? 'سجل المشتريات التاريخي مقيد حسب صلاحية العرض. المستحق الظاهر لكل فاتورة صحيح للفاتورة المعروضة، أما إجماليات الفترات القديمة فتشمل فقط الفواتير المسموح لك برؤيتها.'
            : 'Historical purchases are visibility-limited. Outstanding shown per visible invoice is correct for that invoice; older-period totals include only invoices you are allowed to see.'}
        </div>
      )}

      {warehouses.length === 0 && !loading && (
        <PrerequisiteAlertBanner
          step={PREREQUISITE_STEPS.create_warehouse}
          onAction={() =>
            startGuidance(
              PREREQUISITE_STEPS.create_warehouse,
              'purchase_create',
              location.pathname,
              { form, lineItems },
              'تسجيل مشتريات',
              'Purchase Invoices'
            )
          }
        />
      )}

      {suppliers.length === 0 && !loading && (
        <PrerequisiteAlertBanner
          step={PREREQUISITE_STEPS.create_supplier}
          onAction={() =>
            startGuidance(
              PREREQUISITE_STEPS.create_supplier,
              'purchase_create',
              location.pathname,
              { form, lineItems },
              'تسجيل مشتريات',
              'Purchase Invoices'
            )
          }
        />
      )}

      <DesignPanel testId="purchases-search-panel" className="ui-accent-purchase">
        <DesignSearch value={search} onChange={setSearch} label={t('search')} placeholder={t('search')} testId="purchases-search" />
        <label className="mt-2 flex items-center gap-2 text-sm text-ui-subtle">
          <input type="checkbox" checked={showCorrectionRevisions} onChange={(event) => setShowCorrectionRevisions(event.target.checked)} />
          {lang === 'ar' ? 'إظهار نسخ الفواتير القديمة بعد التعديل (REV)' : 'Show previous corrected invoice versions (REV)'}
        </label>
      </DesignPanel>
      <DesignPanel testId="purchases-table-panel" className="ui-accent-purchase">
        <DataTable columns={columns} data={filtered} loading={loading || applyingSearch} error={error} emptyMessage={t('noData')} onRowClick={viewPurchase} />
        {!applyingSearch && <DesignPagination loaded={items.length} total={total} hasMore={hasMore} loadingMore={loadingMore} onLoadMore={loadMore} />}
      </DesignPanel>

      {/* Add / Edit Purchase Modal */}
      <Modal
        open={modalOpen}
        onClose={() => { setModalOpen(false); setEditingPurchase(null); }}
        title={editingPurchase ? (lang === 'ar' ? `تعديل فاتورة ${editingPurchase.invoice_number}` : `Edit ${editingPurchase.invoice_number}`) : t('purchaseInvoice')}
        size="xl"
      >
        <div className="space-y-4">
          {editingPurchase && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900/50 dark:bg-amber-900/20 dark:text-amber-200">
              {lang === 'ar'
                ? 'سيتم عكس النسخة الحالية وإعادة تسجيل النسخة المصححة داخل عملية واحدة آمنة، مع الاحتفاظ بالنسخة السابقة كمرتجع للمراجعة.'
                : 'The current version will be reversed and the corrected version posted atomically; the prior version remains as a returned audit revision.'}
            </div>
          )}
          <div className="grid grid-cols-2 gap-4">
            <Select label={t('supplier')} value={form.supplier_id} onChange={(e) => setForm({ ...form, supplier_id: e.target.value })} required>
              <option value="">--</option>
              {formSuppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
            <Select label={t('warehouse')} value={form.warehouse_id} onChange={(e) => setForm({ ...form, warehouse_id: e.target.value })}>
              <option value="">--</option>
              {formWarehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </Select>
            <Select
              label={t('branch')}
              value={form.branch_id}
              onChange={(e) => {
                const nextBranchId = e.target.value;
                setForm({
                  ...form,
                  branch_id: nextBranchId,
                  supplier_id: suppliers.find((supplier) => supplier.branch_id === nextBranchId)?.id || '',
                  warehouse_id: warehouses.find((warehouse) => warehouse.branch_id === nextBranchId)?.id || '',
                });
              }}
              disabled={!!editingPurchase}
            >
              <option value="">--</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </Select>
            <Select label={t('paymentMethod')} value={form.payment_method} onChange={(e) => setForm({ ...form, payment_method: e.target.value })}>
              <option value="cash">{t('cash')}</option>
              <option value="credit">{purchasePaymentLabel('credit', lang as 'ar' | 'en')}</option>
            </Select>
            {!editingPurchase&&form.payment_method==='cash'&&fiscalFunding?.branch===form.branch_id&&<Select label={lang==='ar'?'خزنة الفرع المحددة':'Exact branch cash account'} value={fiscalFunding.selected} onChange={e=>setFiscalFunding({...fiscalFunding,selected:e.target.value})}>
              <option value="">--</option><option value={fiscalFunding.id}>{fiscalFunding.name}</option>
            </Select>}
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="font-semibold text-ui-muted">{t('addProduct')}</h3>
              <Button size="sm" variant="outline" onClick={addLine}><Plus className="w-4 h-4" /> {t('add')}</Button>
            </div>
            {form.branch_id && (
              <PurchaseRawQuickPicker
                key={form.branch_id}
                materials={formRawMaterials}
                selectedIds={selectedRawIds}
                onAdd={addQuickRawMaterial}
                onStartQuantities={() => focusQuantity(rawQuantityInputs()[0])}
                lang={lang}
              />
            )}
            <div ref={lineGrid} className="space-y-2">
              {lineItems.map((l, i) => (
                <div key={i} className="grid grid-cols-12 gap-2 items-center">
                  <select aria-label={lang==='ar'?('نوع البند '+(i+1)):('Line type '+(i+1))} value={l.line_type} onChange={(e) => updateLine(i, 'line_type', e.target.value)} className="col-span-2 rounded-md border border-ui-border bg-ui-surface px-2 py-1.5 text-sm">
                    <option value="product">{t('product')}</option>
                    <option value="raw">{t('rawMaterial')}</option>
                  </select>
                  <div className="col-span-3">
                    {l.line_type === 'product' ? (
                      <select aria-label={lang==='ar'?('الصنف '+(i+1)):('Product '+(i+1))} value={l.product_id} onChange={(e) => updateLine(i, 'product_id', e.target.value)} className="w-full rounded-md border border-ui-border bg-ui-surface px-2 py-1.5 text-sm">
                        <option value="">--</option>
                        {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </select>
                    ) : (
                      <div className="flex gap-1">
                        <select aria-label={lang==='ar'?('الخامة '+(i+1)):('Raw material '+(i+1))} value={l.raw_material_id} onChange={(e) => updateRawMaterial(i, e.target.value)} className="min-w-0 flex-1 rounded-md border border-ui-border bg-ui-surface px-2 py-1.5 text-sm">
                          <option value="">--</option>
                          {rawMaterials.map((rm) => <option key={rm.id} value={rm.id}>{rm.name}</option>)}
                        </select>
                        {can('raw_materials.manage') && (
                          <button
                            type="button"
                            title={lang === 'ar' ? 'إنشاء خامة جديدة' : 'Create raw material'}
                            onClick={() => openInlineRaw(i)}
                            className="shrink-0 rounded-md border border-ui-border px-2 text-ui-info hover:bg-ui-info-soft"
                          >
                            <Plus className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  {l.line_type === 'raw' ? (
                    <select
                      value={l.unit_name}
                      onChange={(e) => updateLine(i, 'unit_name', e.target.value)}
                      className="col-span-2 rounded-md border border-ui-border bg-ui-surface px-2 py-1.5 text-sm"
                      title={`${lang === 'ar' ? 'وحدة الشراء' : 'Purchase unit'} · ${lang === 'ar' ? 'وحدة التخزين' : 'Stock unit'}: ${rawUnitName(l.raw_material_id)}`}
                    >
                      {purchaseUnitOptions(l.raw_material_id).map((unit) => <option key={unit.value} value={unit.value}>{unit.label}</option>)}
                    </select>
                  ) : (
                    <input value={l.unit_name} onChange={(e) => updateLine(i, 'unit_name', e.target.value)} className="col-span-2 rounded-md border border-ui-border bg-ui-surface px-2 py-1.5 text-sm" placeholder={lang === 'ar' ? 'الوحدة' : 'Unit'} />
                  )}
                  <input
                    type="number"
                    step="any"
                    placeholder={t('quantity')}
                    aria-label={`${t('quantity')} ${i + 1}`}
                    value={l.quantity || ''}
                    data-purchase-raw-quantity={l.line_type === 'raw' && l.raw_material_id ? '' : undefined}
                    onKeyDown={moveRawQuantity}
                    onChange={(e) => updateLine(i, 'quantity', parseFloat(e.target.value) || 0)}
                    className="col-span-1 rounded-md border border-ui-border bg-ui-surface px-2 py-1.5 text-sm"
                  />
                  <input type="number" aria-label={`${t('cost')} ${i + 1}`} placeholder={t('cost')} step="0.01" value={l.line_type === 'raw' && l.raw_material_id ? l.unit_cost : l.unit_cost || ''} onChange={(e) => updateLine(i, 'unit_cost', parseFloat(e.target.value) || 0)} className="col-span-2 rounded-md border border-ui-border bg-ui-surface px-2 py-1.5 text-sm" />
                  <span className="col-span-1 text-sm text-ui-muted text-end">{formatCurrency(l.quantity * l.unit_cost, currency, lang)}</span>
                  <button onClick={() => removeLine(i)} className="col-span-1 p-1.5 text-ui-danger hover:bg-ui-danger-soft rounded-md"><Trash2 className="w-4 h-4" /></button>
                </div>
              ))}
            </div>
          </div>

          <div className="flex justify-between items-center pt-2 border-t border-ui-border">
            <span className="text-lg font-bold">{t('total')}: {formatCurrency(subtotal, currency, lang)}</span>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => { setModalOpen(false); setEditingPurchase(null); }}>{t('cancel')}</Button>
              <Button onClick={save} disabled={saving}>{editingPurchase ? (lang === 'ar' ? 'حفظ التعديل' : 'Save changes') : t('save')}</Button>
            </div>
          </div>
        </div>
      </Modal>

      <Modal open={rawModalOpen} onClose={() => setRawModalOpen(false)} title={lang === 'ar' ? 'إضافة خامة أثناء الفاتورة' : 'Add raw material'} size="sm">
        <div className="space-y-4">
          <div>
            <label className="mb-1 block text-sm font-medium text-ui-muted">{lang === 'ar' ? 'كود الخامة' : 'Raw code'}</label>
            <input value={rawForm.code} onChange={(e) => setRawForm({ ...rawForm, code: e.target.value })} className="w-full rounded-md border border-ui-border bg-ui-surface px-3 py-2 text-sm" />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium text-ui-muted">{lang === 'ar' ? 'اسم الخامة' : 'Raw-material name'}</label>
            <input value={rawForm.name} onChange={(e) => setRawForm({ ...rawForm, name: e.target.value })} className="w-full rounded-md border border-ui-border bg-ui-surface px-3 py-2 text-sm" />
          </div>
          <Select label={lang === 'ar' ? 'وحدة القياس' : 'Measurement unit'} value={rawForm.unit_id} onChange={(e) => setRawForm({ ...rawForm, unit_id: e.target.value })} required>
            <option value="">--</option>
            {rawUnits.map((unit) => <option key={unit.id} value={unit.id}>{unit.name}{unit.symbol ? ` (${unit.symbol})` : ''}</option>)}
          </Select>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setRawModalOpen(false)}>{t('cancel')}</Button>
            <Button onClick={saveInlineRaw}>{t('save')}</Button>
          </div>
        </div>
      </Modal>

      {/* View Purchase Modal */}
      <Modal open={!!viewModal} onClose={() => setViewModal(null)} title={t('purchaseInvoice')} size="lg">
        {viewModal && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div><span className="text-ui-subtle">{t('invoice')}: </span><span className="font-medium">{viewModal.invoice_number}</span></div>
              <div><span className="text-ui-subtle">{t('date')}: </span><span className="font-medium">{formatDate(viewModal.created_at, lang)}</span></div>
              <div><span className="text-ui-subtle">{t('supplier')}: </span><span className="font-medium">{(viewModal as Purchase & { supplier?: Supplier }).supplier?.name || '-'}</span></div>
              <div><span className="text-ui-subtle">{t('paymentMethod')}: </span><span className="font-medium">{purchasePaymentLabel(viewModal.payment_method, lang as 'ar' | 'en')}</span></div>
              <div><span className="text-ui-subtle">{lang === 'ar' ? 'مستحق للمورد' : 'Supplier outstanding'}: </span><span className="font-semibold">{formatCurrency(supplierOutstanding(viewModal.total, viewModal.paid_amount, viewModal.returned_amount), currency, lang)}</span></div>
              <div><span className="text-ui-subtle">{t('status')}: </span><span className={`font-semibold ${viewModal.status === 'returned' ? 'text-amber-700 dark:text-amber-300' : ''}`}>{purchaseStatusLabel(viewModal.status)}</span></div>
            </div>
            <div className="border-t border-ui-border pt-3">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-ui-border">
                  <th className="text-start py-2 font-semibold text-ui-muted">{t('productName')}</th>
                  <th className="text-center py-2 font-semibold text-ui-muted">{t('quantity')}</th>
                  <th className="text-center py-2 font-semibold text-ui-muted">{t('cost')}</th>
                  <th className="text-end py-2 font-semibold text-ui-muted">{t('total')}</th>
                </tr></thead>
                <tbody>
                  {viewItems.map((i, idx) => (
                    <tr key={idx} className="border-b border-ui-border">
                      <td className="py-2 text-ui-text">{i.name}</td>
                      <td className="py-2 text-center text-ui-text">{i.quantity} {i.unit_name}</td>
                      <td className="py-2 text-center text-ui-text">{formatCurrency(i.unit_cost, currency, lang)}</td>
                      <td className="py-2 text-end font-medium text-ui-text">{formatCurrency(i.total, currency, lang)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex justify-between text-lg font-bold pt-2 border-t border-ui-border">
              <span>{t('total')}</span>
              <span className="text-brand-600 dark:text-brand-400">{formatCurrency(viewModal.total, currency, lang)}</span>
            </div>
            {viewModal.status === 'completed' && can('purchases.manage') && (
              <div className="flex justify-end">
                <Button variant="outline" onClick={() => void openEdit(viewModal)}><Edit2 className="h-4 w-4" /> {lang === 'ar' ? 'تعديل الفاتورة' : 'Edit invoice'}</Button>
              </div>
            )}
          </div>
        )}
      </Modal>
    </DesignSurface>
  );
}