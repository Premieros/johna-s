import { useMovementActors } from '@/hooks/useMovementActors';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '@/context/AuthContext';
import { mayUseRawAdjustmentHandoff, rawAdjustmentActorScope, readRawAdjustmentHandoff, verifyRawAdjustmentTarget, type RawAdjustmentHandoff, type RawAdjustmentTarget } from '../services/rawAdjustmentHandoff';
import { ClipboardCheck, Plus, Eye, Send, CheckCircle2, XCircle, CheckCheck, Trash2, Download, Upload } from 'lucide-react';
import * as api from '@/api';
import { useLanguage } from '@/context/LanguageContext';
import { useToast } from '@/components/Toast';
import { useCan } from '@/lib/permissions';
import { useBranchFilter } from '@/lib/useBranchFilter';
import { useHistoryAccess } from '@/lib/useHistoryAccess';
import { DesignSurface, DesignPageHeader, DesignSearch, DesignPanel, DesignPagination } from '@/components/design';
import { DataTable, type Column } from '@/components/DataTable';
import { Button } from '@/components/Button';
import { Input, Select } from '@/components/Input';
import { Modal } from '@/components/Modal';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { formatNumber, formatDateTime } from '@/lib/format';
import { logAudit } from '@/lib/audit';
import { exportToExcelAdvanced, importFromExcel } from '@/lib/excel';
import { usePaginatedRows } from '@/hooks/usePaginatedRows';
import { useDebouncedSearch } from '@/hooks/useDebouncedSearch';
import type { StockCount, StockCountItem, Branch, Warehouse, Product, RawMaterial } from '@/lib/types';
import { loadRawMaterialWarehouseSnapshot, loadStockCountMetadata, loadStockCountReviewPrices, loadStockCountForReview } from '../services/stockCountData';
import { buildStockCountExcelRows, parseStockCountExcelRows, stockCountExcelColumns } from '../utils/stockCountExcel';

function fiscalCountMessage(code:string,isAr:boolean):string {
  switch(code){
   case 'FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED':
   case 'FISCAL_COUNT_DOCUMENT_SOURCE_UNSUPPORTED':
    return isAr?'هذا النوع من الجرد غير متاح للفترة الحالية. استخدم جرداً جزئياً أو دورياً بخامات محددة وكميات فعلية.':'This count type is not supported for the current period. Use a partial or cycle count with explicit measured raw items.';
   case 'FISCAL_RAW_MULTICOUNT_NOT_READY':
   case 'FISCAL_COUNT_DOCUMENT_PREFLIGHT_UNAVAILABLE':
   case 'FISCAL_COUNT_DOCUMENT_NOT_READY':
   case 'FISCAL_COUNT_DOCUMENT_FAILED':
    return isAr?'تعذر تأكيد مسار الجرد للفترة الحالية. لم يُعتمد التغيير.':'The current-period count path could not be confirmed. No change was approved.';
   case 'FISCAL_RAW_MULTICOUNT_NET_VARIANCE_UNSUPPORTED':
    return isAr?'صافي قيمة فروق الجرد غير مدعوم في هذا المسار. لم يتغير المخزون.':'The net count variance is not supported in this path. No stock was changed.';
   case 'FISCAL_RAW_COUNT_APPROVED_PRICE_UNAVAILABLE':
    return isAr?'لا توجد لكل الخامات أسعار معتمدة يمكن إثباتها. لم يتغير المخزون.':'Not every raw item has a verified approved price. No stock was changed.';
   case 'FISCAL_COUNT_DOCUMENT_SOURCE_CHANGED':
   case 'FISCAL_COUNT_DOCUMENT_OPERATION_CONFLICT':
    return isAr?'تغيرت بيانات الجرد أثناء الطلب. أعد فتح الجرد وراجع الكميات.':'The count changed during this request. Reopen it and review the quantities.';
   case 'FISCAL_COUNT_DOCUMENT_INTENT_REQUIRED':
    return isAr?'الجرد غير مرتبط بدورة اعتماد الفترة الحالية. لم يُطبق على المخزون.':'This count is not linked to the current period approval sequence. Stock was not changed.';
   case 'FISCAL_COUNT_MEASUREMENT_DATE_UNKNOWN':
    return isAr?'تاريخ الجرد لا يطابق يوم العمل الحالي. لم يُطبق أي تغيير.':'The count date does not match the current business day. No change was applied.';
   case 'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT':
    return isAr?'هذا الإجراء غير متاح بعد إغلاق الفترة؛ استخدم جرداً جديداً معتمداً.':'This action is unavailable after closing the period; use a new approved count.';
   default:return code;
  }
}

interface EditLine {
  product_id: string;
  counted_quantity: string;
  reason: string;
}

type CreateLine = { item_id: string; counted_quantity: string; reason: string };
type HandoffDraft = { request: RawAdjustmentHandoff; target: RawAdjustmentTarget };

// Preserve the existing month rule; only the UX of the blocker changes.
function isActiveWarehouseCount(count: StockCount): boolean {
  return count.status === 'draft' || count.status === 'submitted'
    || (count.status === 'approved' && (() => {
      const created = new Date(count.created_at);
      const now = new Date();
      return !Number.isNaN(created.getTime())
        && created.getFullYear() === now.getFullYear()
        && created.getMonth() === now.getMonth();
    })());
}

export function StockCountsPage() {
  const { t, lang } = useLanguage();
  const isAr = lang === 'ar';
  const { show } = useToast();
  const can = useCan();
  const branchFilter = useBranchFilter();
  const history = useHistoryAccess();
  const location = useLocation();
  const navigate = useNavigate();
  const { user, session } = useAuth();
  const actorScope = rawAdjustmentActorScope(user, session?.user?.id);
  const canHandoff = can('raw_materials.manage') && can('inventory.view') && can('inventory.count.create');
  const pendingHandoff = useMemo(() => readRawAdjustmentHandoff(location.state), [location.state]);

  const [statusFilter, setStatusFilter] = useState('all');
  const [branchId, setBranchId] = useState(branchFilter || '');
  const { search, setSearch, searchTerm, applyingSearch } = useDebouncedSearch();
  const { rows: counts, loading, error, total, hasMore, loadMore, loadingMore, refresh: reloadCounts } = usePaginatedRows<StockCount>({
    table: 'stock_counts',
    select: '*, branch:branches(*), warehouse:warehouses(*), items:stock_count_items(*, product:products(*), raw_material:raw_materials(*)), created_user:users!stock_counts_created_by_fkey(id, full_name, email)' + (searchTerm ? ', search_branch:branches(), search_warehouse:warehouses!stock_counts_warehouse_id_fkey()' : ''),
    order: { column: 'created_at', ascending: false },
    or: history.minIso ? `created_at.gte.${history.minIso},status.in.(draft,submitted,approved)` : undefined,
    search: { term: searchTerm, columns: ['count_number'], relations: { search_branch: ['name', 'name_en'], search_warehouse: ['name'] } },
    branch_id: branchId || null,
    filters: statusFilter === 'all' ? undefined : [{ column: 'status', value: statusFilter }],
    pageSize: 100,
  });

  const [branches, setBranches] = useState<Branch[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [rawMaterials, setRawMaterials] = useState<RawMaterial[]>([]);

  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState({ branch_id: '', warehouse_id: '', count_type: 'full', notes: '' });
  const [formItems, setFormItems] = useState<CreateLine[]>([{ item_id: '', counted_quantity: '', reason: '' }]);
  const [handoffForm, setHandoffForm] = useState<HandoffDraft | null>(null);
  const [handoffStatus, setHandoffStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const [handoffRetry, setHandoffRetry] = useState(0);
  const [handoffSaving, setHandoffSaving] = useState(false);
  const handoffBusy = useRef(false);
  const handoffAborted = useRef(false);
  const latestHandoff = useRef({ actorScope, branchFilter, canHandoff, handoffForm, createOpen, form, formItems });
  latestHandoff.current = { actorScope, branchFilter, canHandoff, handoffForm, createOpen, form, formItems };

  const [viewTarget, setViewTarget] = useState<StockCount | null>(null);
  const [activeCountReviewing, setActiveCountReviewing] = useState(false);
  const activeCountReviewToken = useRef(0);
  const [activeCountViewScope, setActiveCountViewScope] = useState<string | null>(null);
  const [reviewPrices, setReviewPrices] = useState<Record<string, { unit_cost: number | null; price_source: string }>>({});
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState('');

  useEffect(() => {
    if (!viewTarget) { setReviewPrices({}); setReviewError(''); setReviewLoading(false); return; }
    const materialIds = (viewTarget.items || []).map((item) => item.raw_material_id).filter((id): id is string => Boolean(id));
    if (!materialIds.length) { setReviewPrices({}); setReviewError(''); setReviewLoading(false); return; }
    let cancelled = false;
    setReviewLoading(true);
    setReviewError('');
    // Read the same canonical source as Cost Center through the feature service.
    // A missing price stays NULL in this review even when costing displays zero.
    loadStockCountReviewPrices(viewTarget.branch_id, materialIds)
      .then((next) => { if (!cancelled) setReviewPrices(next); })
      .catch((error: unknown) => {
        if (!cancelled) {
          setReviewError(error instanceof Error ? error.message : String(error));
          setReviewPrices({});
        }
      })
      .finally(() => { if (!cancelled) setReviewLoading(false); });
    return () => { cancelled = true; };
  }, [viewTarget]);

  const [editTarget, setEditTarget] = useState<StockCount | null>(null);
  const [editLines, setEditLines] = useState<EditLine[]>([]);
  const [confirmTarget, setConfirmTarget] = useState<{ count: StockCount; action: 'submit' | 'approve' | 'reject' | 'apply' } | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const countExcelInputRef = useRef<HTMLInputElement>(null);

  const statusOptions = [
    { key: 'draft', label: t('countStatusDraft') },
    { key: 'submitted', label: t('countStatusSubmitted') },
    { key: 'approved', label: t('countStatusApproved') },
    { key: 'applied', label: t('countStatusApplied') },
    { key: 'rejected', label: t('countStatusRejected') },
  ];
  const typeOptions = [
    { key: 'full', label: t('countFull') },
    { key: 'partial', label: t('countPartial') },
    { key: 'cycle', label: t('countCycle') },
  ];

  const visibleBranches = branchFilter ? branches.filter((b) => b.id === branchFilter) : branches;
  const formRawMaterials = form.branch_id ? rawMaterials.filter((r) => r.branch_id === form.branch_id) : [];
  const editProducts = editTarget ? products.filter((p) => p.branch_id === editTarget.branch_id) : [];

  const activeForWarehouse = form.branch_id && form.warehouse_id
    ? counts.find((count) => count.branch_id === form.branch_id
      && count.warehouse_id === form.warehouse_id && isActiveWarehouseCount(count))
    : undefined;
  const mayReviewActiveCount = can('inventory.count.create') && can('inventory.view')
    && visibleBranches.some((branch) => branch.id === form.branch_id)
    && warehouses.some((warehouse) => warehouse.id === form.warehouse_id && warehouse.branch_id === form.branch_id);
  const activeReviewScope = JSON.stringify([actorScope, branchFilter, can('inventory.view'), can('inventory.count.create')]);
  const latestActiveCount = useRef({ scope: activeReviewScope, form, mayReviewActiveCount, createOpen });
  latestActiveCount.current = { scope: activeReviewScope, form, mayReviewActiveCount, createOpen };

  useEffect(() => {
    if (activeCountViewScope !== null && activeCountViewScope !== activeReviewScope) {
      setViewTarget(null);
      setActiveCountViewScope(null);
    }
  }, [activeCountViewScope, activeReviewScope]);


  async function loadMeta() {
    const metadata = await loadStockCountMetadata();
    setBranches(metadata.branches);
    setWarehouses(metadata.warehouses);
    setProducts(metadata.products);
    setRawMaterials(metadata.rawMaterials);
  }
  useEffect(() => { loadMeta(); }, []);

  useEffect(() => {
    if (!createOpen) return;
    setForm((current) => {
      const candidateBranches = branchFilter ? branches.filter((b) => b.id === branchFilter) : branches;
      const nextBranchId = current.branch_id || branchFilter || (candidateBranches.length === 1 ? candidateBranches[0].id : '');
      if (!nextBranchId) return current;
      const branchWarehouses = warehouses.filter((w) => w.branch_id === nextBranchId);
      const nextWarehouseId = current.warehouse_id || (branchWarehouses.length === 1 ? branchWarehouses[0].id : '');
      if (nextBranchId === current.branch_id && nextWarehouseId === current.warehouse_id) return current;
      return { ...current, branch_id: nextBranchId, warehouse_id: nextWarehouseId };
    });
  }, [createOpen, branchFilter, branches, warehouses]);

  const resetCreateLines = () => setFormItems([{ item_id: '', counted_quantity: '', reason: '' }]);

  const discardCreate = () => {
    activeCountReviewToken.current += 1;
    setActiveCountReviewing(false);
    handoffAborted.current = true;
    setCreateOpen(false);
    setHandoffForm(null);
  };
  // Escape, backdrop and the header close button share this callback.
  // While the same authorized draft is being saved, keep it visible until the
  // outcome is known so a committed response cannot disappear with a stale list.
  const closeCreate = () => {
    const current = latestHandoff.current;
    if (handoffBusy.current && current.handoffForm
      && mayUseRawAdjustmentHandoff(current.handoffForm.request, current.actorScope, current.branchFilter, current.canHandoff)) return;
    discardCreate();
  };

  // Navigation state is a request to review an unsaved draft, not permission
  // or a record. Revalidate all source identities using exact scoped reads.
  useEffect(() => {
    if (!pendingHandoff) { setHandoffStatus('idle'); return; }
    const clearState = () => navigate(location.pathname + location.search, { replace: true, state: null });
    if (!mayUseRawAdjustmentHandoff(pendingHandoff, actorScope, branchFilter, canHandoff)) {
      show(isAr ? 'لم يعد مسار الجرد مصرحاً به للفرع النشط.' : 'The count handoff is no longer authorized for the active branch.', 'error');
      clearState();
      return;
    }
    let cancelled = false;
    handoffAborted.current = false;
    setHandoffStatus('loading');
    verifyRawAdjustmentTarget(pendingHandoff).then((target) => {
      const current = latestHandoff.current;
      if (cancelled || handoffAborted.current || !mayUseRawAdjustmentHandoff(pendingHandoff, current.actorScope, current.branchFilter, current.canHandoff)) return;
      if (!target) {
        show(isAr ? 'لم تعد الخامة أو المخزن متاحين في الفرع النشط.' : 'The material or warehouse is no longer available in the active branch.', 'error');
        clearState();
        return;
      }
      handoffAborted.current = false;
      setHandoffForm({ request: pendingHandoff, target });
      setBranchId(pendingHandoff.branchId);
      setForm({ branch_id: pendingHandoff.branchId, warehouse_id: pendingHandoff.warehouseId, count_type: 'partial', notes: '' });
      setFormItems([{ item_id: pendingHandoff.materialId, counted_quantity: '', reason: '' }]);
      setCreateOpen(true);
      clearState();
    }).catch(() => { if (!cancelled && !handoffAborted.current) setHandoffStatus('error'); });
    return () => { cancelled = true; };
  }, [pendingHandoff, actorScope, branchFilter, canHandoff, location.pathname, location.search, navigate, show, isAr, handoffRetry]);

  useEffect(() => {
    if (handoffForm && !mayUseRawAdjustmentHandoff(handoffForm.request, actorScope, branchFilter, canHandoff)) {
      handoffAborted.current = true;
      setCreateOpen(false);
      setHandoffForm(null);
      setFormItems([{ item_id: '', counted_quantity: '', reason: '' }]);
    }
  }, [handoffForm, actorScope, branchFilter, canHandoff]);


  const openCreate = () => {
    const current = latestHandoff.current;
    if (handoffBusy.current && current.handoffForm
      && mayUseRawAdjustmentHandoff(current.handoffForm.request, current.actorScope, current.branchFilter, current.canHandoff)) return;
    handoffAborted.current = true;
    if (pendingHandoff) navigate(location.pathname + location.search, { replace: true, state: null });
    setHandoffForm(null);
    const defaultBranchId = branchFilter || (visibleBranches.length === 1 ? visibleBranches[0].id : '');
    const branchWarehouses = warehouses.filter((w) => w.branch_id === defaultBranchId);
    setForm({ branch_id: defaultBranchId, warehouse_id: branchWarehouses.length === 1 ? branchWarehouses[0].id : '', count_type: 'full', notes: '' });
    resetCreateLines();
    setCreateOpen(true);
  };

  const addFormItem = () => setFormItems([...formItems, { item_id: '', counted_quantity: '', reason: '' }]);
  const updateFormItem = (idx: number, field: keyof CreateLine, value: string) => setFormItems(formItems.map((l, i) => i === idx ? { ...l, [field]: value } : l));
  const removeFormItem = (idx: number) => setFormItems(formItems.filter((_, i) => i !== idx));


  const handleCountExcelExport = async () => {
    if (!form.branch_id || !form.warehouse_id) {
      show(isAr ? 'اختر الفرع والمخزن أولاً قبل سحب ملف الجرد.' : 'Select branch and warehouse before exporting the count sheet.', 'error');
      return;
    }

    try {
      const snapshot = await loadRawMaterialWarehouseSnapshot(form.branch_id, form.warehouse_id);
      const branchName = branches.find((b) => b.id === form.branch_id)?.name || '';
      const warehouseName = warehouses.find((w) => w.id === form.warehouse_id)?.name || '';
      const columns = stockCountExcelColumns(isAr);
      await exportToExcelAdvanced({
        data: buildStockCountExcelRows({
          materials: formRawMaterials,
          snapshot,
          branchId: form.branch_id,
          warehouseId: form.warehouse_id,
          isAr,
        }),
        filename: `stock-count-${branchName || form.branch_id}-${warehouseName || form.warehouse_id}-${new Date().toISOString().slice(0, 10)}`,
        sheetName: isAr ? 'جرد الخامات' : 'Raw Material Count',
        columns: [
          columns.rawMaterialId,
          columns.code,
          columns.name,
          columns.systemQuantity,
          columns.countedQuantity,
          columns.reason,
          columns.branchId,
          columns.warehouseId,
        ],
        columnWidths: {
          [columns.rawMaterialId]: 38,
          [columns.code]: 18,
          [columns.name]: 32,
          [columns.systemQuantity]: 16,
          [columns.countedQuantity]: 18,
          [columns.reason]: 30,
          [columns.branchId]: 38,
          [columns.warehouseId]: 38,
        },
      });
    } catch (err) {
      show(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleCountExcelImport = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!form.branch_id || !form.warehouse_id) {
      show(isAr ? 'اختر الفرع والمخزن أولاً قبل رفع ملف الجرد.' : 'Select branch and warehouse before importing the count sheet.', 'error');
      return;
    }

    try {
      const rows = await importFromExcel(file);
      const parsed = parseStockCountExcelRows({
        rows,
        materials: formRawMaterials,
        branchId: form.branch_id,
        warehouseId: form.warehouse_id,
        requireComplete: form.count_type === 'full',
        isAr,
      });

      if (parsed.errors.length > 0) {
        const preview = parsed.errors.slice(0, 5).join('\n');
        const more = parsed.errors.length > 5
          ? (isAr ? `\n… و${parsed.errors.length - 5} أخطاء أخرى` : `\n… and ${parsed.errors.length - 5} more errors`)
          : '';
        show(preview + more, 'error');
        return;
      }
      if (parsed.lines.length === 0) {
        show(isAr ? 'لم يتم العثور على أي كمية فعلية في ملف الجرد.' : 'No counted quantities were found in the stock-count file.', 'error');
        return;
      }

      setFormItems(parsed.lines);
      show(
        isAr
          ? `تم تحميل ${parsed.lines.length} خامة إلى مسودة الجرد. لم يتم تعديل المخزون بعد.`
          : `Loaded ${parsed.lines.length} materials into the draft count. Stock has not been changed yet.`,
        'success',
      );
    } catch (err) {
      show(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const reviewActiveCount = async () => {
    if (!activeForWarehouse || !mayReviewActiveCount || activeCountReviewing || handoffSaving
      || loading || applyingSearch || error) return;
    const requested = activeForWarehouse;
    const scope = activeReviewScope;
    const requestedForm = form;
    const token = ++activeCountReviewToken.current;
    setActiveCountReviewing(true);
    const isCurrent = () => {
      const current = latestActiveCount.current;
      return token === activeCountReviewToken.current && current.createOpen
        && current.scope === scope && current.form === requestedForm && current.mayReviewActiveCount;
    };
    try {
      // Exact selected document/branch/warehouse; RLS still authorizes the read.
      // A stale list row is not opened without confirming its current status.
      const { count: current, error: readError } = await loadStockCountForReview(
        requested.id, requestedForm.branch_id, requestedForm.warehouse_id);
      if (!isCurrent()) return;
      if (readError || !current || current.id !== requested.id
        || current.branch_id !== requestedForm.branch_id || current.warehouse_id !== requestedForm.warehouse_id
        || !isActiveWarehouseCount(current)) {
        show(isAr ? 'تعذر تأكيد الجرد النشط. تم تحديث القائمة؛ راجع حالته قبل المتابعة.' : 'Could not confirm the active count. The list is being refreshed; review its status before continuing.', 'warning');
        void reloadCounts();
        return;
      }
      discardCreate();
      setActiveCountViewScope(scope);
      setViewTarget(current);
    } catch {
      if (isCurrent()) show(isAr ? 'تعذر مراجعة الجرد القائم. لم يتم حفظ مسودة؛ حاول مرة أخرى.' : 'Could not review the existing count. No draft was saved; try again.', 'warning');
    } finally {
      if (token === activeCountReviewToken.current) setActiveCountReviewing(false);
    }
  };

  const createCount = async () => {
    if (!form.branch_id || !form.warehouse_id) { show(t('required') + ': ' + t('branch') + ' / ' + t('warehouse'), 'error'); return; }
    if (activeForWarehouse) {
      show(
        isAr
          ? `يوجد جرد نشط بالفعل لهذا المخزن (${activeForWarehouse.count_number || activeForWarehouse.status}). يجب إنهاؤه أو رفضه قبل إنشاء جرد جديد.`
          : `An active stock count already exists for this warehouse (${activeForWarehouse.count_number || activeForWarehouse.status}). Finish or reject it before creating another count.`,
        'error',
      );
      return;
    }

    const selectedLines = formItems.filter((line) => line.item_id);
    const seen = new Set<string>();
    for (const line of selectedLines) {
      if (seen.has(line.item_id)) {
        const materialName = (handoffForm?.target.material.id === line.item_id ? handoffForm.target.material.name : formRawMaterials.find((material) => material.id === line.item_id)?.name) || line.item_id;
        show(isAr ? `الخامة "${materialName}" مكررة في مسودة الجرد.` : `Raw material "${materialName}" is duplicated in the count draft.`, 'error');
        return;
      }
      seen.add(line.item_id);
      const quantity = Number(line.counted_quantity);
      if (line.counted_quantity.trim() === '' || !Number.isFinite(quantity) || quantity < 0) {
        const materialName = (handoffForm?.target.material.id === line.item_id ? handoffForm.target.material.name : formRawMaterials.find((material) => material.id === line.item_id)?.name) || line.item_id;
        show(isAr ? `أدخل كمية فعلية صحيحة للخامة "${materialName}".` : `Enter a valid counted quantity for "${materialName}".`, 'error');
        return;
      }
    }

    if (form.count_type === 'full') {
      const countedIds = new Set(selectedLines.map((line) => line.item_id));
      const missing = formRawMaterials.filter((material) => !countedIds.has(material.id));
      if (missing.length > 0) {
        const preview = missing.slice(0, 5).map((material) => material.name).join('، ');
        show(
          isAr
            ? `الجرد الكامل غير مكتمل. متبقي ${missing.length} خامة: ${preview}${missing.length > 5 ? '…' : ''}`
            : `Full count is incomplete. Missing ${missing.length} materials: ${preview}${missing.length > 5 ? '…' : ''}`,
          'error',
        );
        return;
      }
    }

    const items = selectedLines.map((line) => ({
      product_id: null,
      raw_material_id: line.item_id,
      counted_quantity: Number(line.counted_quantity),
      reason: line.reason || null,
    }));
    // The handoff is intentionally a partial count of one exact material.
    // Recheck scope at save, suppress repeat clicks and never retry an
    // ambiguous create automatically. The ordinary count workflow is intact.
    if (handoffForm) {
      const draft = handoffForm;
      const request = draft.request;
      if (handoffBusy.current) return;
      if (!mayUseRawAdjustmentHandoff(request, actorScope, branchFilter, canHandoff)
        || form.branch_id !== request.branchId || form.warehouse_id !== request.warehouseId
        || form.count_type !== 'partial' || items.length !== 1 || items[0].raw_material_id !== request.materialId) {
        show(isAr ? 'تغير نطاق مسودة الجرد. أعد فتح التصحيح من الفرع النشط.' : 'The count draft scope changed. Reopen correction from the active branch.', 'error');
        closeCreate();
        return;
      }
      handoffBusy.current = true;
      setHandoffSaving(true);
      let dispatched = false;
      const stillCurrent = () => {
        const current = latestHandoff.current;
        return !handoffAborted.current && current.createOpen && current.handoffForm === draft
          && mayUseRawAdjustmentHandoff(request, current.actorScope, current.branchFilter, current.canHandoff)
          && current.form === form && current.formItems === formItems;
      };
      const uncertain = () => {
        // A transport failure does not prove the server did not create a
        // draft. Close the editor and let the user check the recorded counts.
        show(isAr ? 'تعذر تأكيد حفظ المسودة. راجع قائمة الجرد قبل إعادة المحاولة.' : 'Could not confirm that the draft was saved. Check the count list before retrying.', 'error');
        discardCreate();
        reloadCounts();
      };
      try {
        const verified = await verifyRawAdjustmentTarget(request);
        if (!stillCurrent()) return;
        if (!verified) {
          show(isAr ? 'لم تعد الخامة أو المخزن متاحين.' : 'The material or warehouse is no longer available.', 'error');
          discardCreate();
          return;
        }
        dispatched = true;
        const { data, error: err } = await api.inventory.createStockCount({
          p_branch_id: request.branchId, p_warehouse_id: request.warehouseId, p_count_type: 'partial',
          p_notes: form.notes || null, p_items: items,
        });
        if (!stillCurrent()) return;
        const result = data as { success?: boolean; error?: string; detail?: string } | null;
        if (err || typeof result?.success !== 'boolean') { uncertain(); return; }
        if (!result.success) { show(fiscalCountMessage(result.detail || result.error || t('error'),isAr), 'error'); return; }
        show(t('countSaved'), 'success');
        discardCreate();
        reloadCounts();
      } catch {
        if (!stillCurrent()) return;
        if (dispatched) uncertain();
        else show(isAr ? 'تعذر التحقق من المخزن. لم يُرسل طلب إنشاء الجرد. حاول مجدداً.' : 'Could not verify the warehouse. No create request was sent. Try again.', 'error');
      } finally {
        handoffBusy.current = false;
        setHandoffSaving(false);
      }
      return;
    }

    const { data, error: err } = await api.inventory.createStockCount({ p_branch_id: form.branch_id, p_warehouse_id: form.warehouse_id, p_count_type: form.count_type, p_notes: form.notes || null, p_items: items.length > 0 ? items : null });
    if (err) { show(err.message, 'error'); return; }
    const result = data as { success: boolean; error?: string; detail?: string } | null;
    if (!result?.success) { show(fiscalCountMessage(result?.detail || result?.error || t('error'),isAr), 'error'); return; }
    show(t('countSaved'), 'success');
    setCreateOpen(false);
    reloadCounts();
  };

  const openEdit = (count: StockCount) => {
    setEditTarget(count);
    setEditLines((count.items || []).map((it) => ({ product_id: it.product_id || '', counted_quantity: String(it.counted_quantity), reason: it.reason || '' })));
  };
  const addEditLine = () => setEditLines([...editLines, { product_id: '', counted_quantity: '', reason: '' }]);
  const updateEditLine = (idx: number, field: keyof EditLine, value: string) => setEditLines(editLines.map((l, i) => i === idx ? { ...l, [field]: value } : l));
  const removeEditLine = (idx: number) => setEditLines(editLines.filter((_, i) => i !== idx));

  const saveEdit = async () => {
    if (!editTarget) return;
    const original = new Map((editTarget.items || []).filter((it) => it.product_id).map((it) => [it.product_id as string, String(it.counted_quantity)]));
    for (const line of editLines) {
      if (!line.product_id) continue;
      const hasCount = line.counted_quantity.trim() !== '';
      const qty = parseFloat(line.counted_quantity);
      if (original.has(line.product_id)) {
        if (original.get(line.product_id) !== line.counted_quantity || line.reason) await api.inventory.updateStockCountItem({ p_stock_count_id: editTarget.id, p_product_id: line.product_id, p_counted_quantity: hasCount && !Number.isNaN(qty) ? qty : null, p_reason: line.reason || null });
      } else if (hasCount && !Number.isNaN(qty)) {
        await api.inventory.addStockCountItem({ p_stock_count_id: editTarget.id, p_product_id: line.product_id, p_counted_quantity: qty, p_reason: line.reason || null });
      }
    }
    const kept = new Set(editLines.filter((l) => l.product_id).map((l) => l.product_id));
    for (const it of editTarget.items || []) if (it.product_id && !kept.has(it.product_id)) await api.inventory.removeStockCountItem({ p_stock_count_id: editTarget.id, p_product_id: it.product_id });
    show(t('countSaved'), 'success');
    setEditTarget(null);
    reloadCounts();
  };

  const runWorkflow = async (action: 'submit' | 'approve' | 'reject' | 'apply') => {
    if (!confirmTarget) return;
    const { count } = confirmTarget;
    const id = count.id;
    let res: { data: { success?: boolean; error?: string; detail?: string } | null; error?: { message: string } | null };
    if (action === 'submit') res = await api.inventory.submitStockCount({ p_stock_count_id: id });
    else if (action === 'approve') res = await api.inventory.approveStockCount({ p_stock_count_id: id });
    else if (action === 'reject') res = await api.inventory.rejectStockCount({ p_stock_count_id: id, p_reason: rejectReason || null });
    else res = await api.inventory.applyStockCount({ p_stock_count_id: id });
    if (res.error) { show(res.error.message, 'error'); return; }
    if (!res.data?.success) { show(fiscalCountMessage(res.data?.detail || res.data?.error || t('error'),isAr), 'error'); return; }
    const keyMap = { submit: 'countSubmitted', approve: 'countApproved', reject: 'countRejected', apply: 'countApplied' } as const;
    show(t(keyMap[action as keyof typeof keyMap]), 'success');
    await logAudit('update', 'stock_counts', id, { action, count_number: count.count_number });
    setConfirmTarget(null); setRejectReason(''); reloadCounts();
  };

  const statusPill = (status: string) => {
    const map: Record<string, string> = { draft: 'bg-ui-page-alt text-ui-muted', submitted: 'bg-ui-info-soft text-ui-info', approved: 'bg-ui-success-soft text-ui-success dark:text-ui-success', applied: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400', rejected: 'bg-ui-danger-soft text-ui-danger' };
    const label = statusOptions.find((s) => s.key === status)?.label || status;
    return <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${map[status] || map.draft}`}>{label}</span>;
  };
  const typePill = (type: string) => <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-ui-page-alt text-ui-muted">{typeOptions.find((x) => x.key === type)?.label || type}</span>;

  const movementActors = useMovementActors('stock_counts', counts);
  const columns: Column<StockCount>[] = [
    movementActors.column('created_by', lang === 'ar' ? 'أنشأ الجرد' : 'Created by', lang === 'ar'),
    movementActors.column('submitted_by', lang === 'ar' ? 'أرسل الجرد' : 'Submitted by', lang === 'ar'),
    movementActors.column('approved_by', lang === 'ar' ? 'اعتمد الجرد' : 'Approved by', lang === 'ar'),
    { key: 'number', header: t('countNumber'), render: (c) => <div className="text-sm"><p className="font-medium text-ui-text">{c.count_number || '#' + String(c.id).slice(0, 8)}</p><p className="text-xs text-ui-subtle">{formatDateTime(c.created_at, lang)}</p></div> },
    { key: 'branch', header: t('branch'), render: (c) => c.branch?.name || '-' },
    { key: 'warehouse', header: t('warehouse'), render: (c) => c.warehouse?.name || '-' },
    { key: 'count_type', header: t('countType'), render: (c) => typePill(c.count_type) },
    { key: 'items_count', header: t('countItems'), render: (c) => c.items?.length || 0 },
    { key: 'status', header: t('status'), render: (c) => statusPill(c.status) },
    { key: 'actions', header: t('actions'), render: (c) => {
      const hasRaw = (c.items || []).some((i) => !!i.raw_material_id);
      return <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
        <button onClick={() => { setActiveCountViewScope(null); setViewTarget(c); }} className="p-1.5 rounded-md hover:bg-ui-page-alt text-ui-subtle" title={t('viewCountItems')}><Eye className="w-4 h-4" /></button>
        {can('inventory.count.create') && c.status === 'draft' && <>{!hasRaw && <button onClick={() => openEdit(c)} className="p-1.5 rounded-md hover:bg-ui-info-soft text-ui-info" title={t('addCountItem')}><Plus className="w-4 h-4" /></button>}<button onClick={() => setConfirmTarget({ count: c, action: 'submit' })} className="p-1.5 rounded-md hover:bg-ui-success-soft text-ui-success" title={t('submitCount')}><Send className="w-4 h-4" /></button></>}
        {can('inventory.count.approve') && c.status === 'submitted' && <button onClick={() => setConfirmTarget({ count: c, action: 'approve' })} className="p-1.5 rounded-md hover:bg-ui-success-soft text-ui-success" title={t('approveCount')}><CheckCircle2 className="w-4 h-4" /></button>}
        {can('inventory.count.reject') && c.status === 'submitted' && <button onClick={() => { setConfirmTarget({ count: c, action: 'reject' }); setRejectReason(''); }} className="p-1.5 rounded-md hover:bg-ui-danger-soft text-ui-danger" title={t('rejectCount')}><XCircle className="w-4 h-4" /></button>}
        {can('inventory.count.apply') && c.status === 'approved' && <button onClick={() => setConfirmTarget({ count: c, action: 'apply' })} className="p-1.5 rounded-md hover:bg-purple-50 text-purple-500" title={t('applyCount')}><CheckCheck className="w-4 h-4" /></button>}
      </div>;
    }},
  ];


  const itemColumns: Column<StockCountItem>[] = [
    { key: 'item', header: isAr ? 'الصنف / الخامة' : 'Item / Raw Material', render: (i) => { const product = i.product as Product | undefined; const rawMaterial = i.raw_material as RawMaterial | undefined; const name = product?.name || rawMaterial?.name || '-'; const sub = product?.barcode || (rawMaterial ? (isAr ? 'خامة' : 'Raw material') : ''); return <div className="flex items-center gap-2"><div className="w-8 h-8 rounded-lg bg-ui-page-alt flex items-center justify-center text-xs font-bold text-ui-subtle">{name[0] || '?'}</div><div><p className="font-medium text-ui-text">{name}</p><p className="text-xs text-ui-subtle">{sub}</p></div></div>; } },
    { key: 'system', header: t('systemQuantity'), render: (i) => formatNumber(Number(i.system_quantity)) },
    { key: 'counted', header: t('countedQuantity'), render: (i) => formatNumber(Number(i.counted_quantity)) },
    { key: 'variance', header: t('varianceQuantity'), render: (i) => <span className={`font-semibold ${Number(i.variance_quantity) >= 0 ? 'text-ui-success' : 'text-ui-danger'}`}>{Number(i.variance_quantity) >= 0 ? '+' : ''}{formatNumber(Number(i.variance_quantity))}</span> },
    { key: 'cost_center_price', header: isAr ? 'آخر سعر بمركز التكلفة' : 'Current cost-center price', render: (i) => {
      if (!i.raw_material_id) return '-';
      const price = reviewPrices[i.raw_material_id];
      if (!price || price.unit_cost == null) return <span className="text-ui-danger">{isAr ? 'بدون سعر معروف' : 'Unpriced'}</span>;
      return <span>{formatNumber(price.unit_cost, 2)} <span className="text-xs text-ui-subtle">({price.price_source})</span></span>;
    } },
    { key: 'review_value', header: isAr ? 'تقييم الفرق الحالي (غير مرحّل)' : 'Current variance estimate (not posted)', render: (i) => {
      if (!i.raw_material_id) return '-';
      const price = reviewPrices[i.raw_material_id];
      if (!price || price.unit_cost == null) return '-';
      return formatNumber((Number(i.counted_quantity) - Number(i.system_quantity)) * price.unit_cost, 2);
    } },
    { key: 'variance_value', header: t('varianceValue'), render: (i) => formatNumber(Number(i.variance_value), 2) },
    { key: 'reason', header: t('reason'), render: (i) => i.reason || '-' },
  ];

  const createChoices = handoffForm ? [handoffForm.target.material] : formRawMaterials;

  return (
    <DesignSurface testId="stock-counts-page">
      <DesignPageHeader title={t('stockCounts')} subtitle={isAr ? 'جرد الخامات بالمخزن مع الاعتماد وتطبيق الرصيد' : 'Raw-material warehouse counts with approval and stock adjustment'} actions={can('inventory.count.create') ? <Button size="sm" onClick={openCreate}><ClipboardCheck className="w-4 h-4" /> {t('newStockCount')}</Button> : undefined} />
      <DesignPanel testId="stock-counts-search-panel"><div className="flex flex-col sm:flex-row gap-3"><DesignSearch value={search} onChange={setSearch} className="flex-1" label={t('search')} placeholder={t('search')} testId="stock-counts-search" /><Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="sm:w-44"><option value="all">{t('all')}</option>{statusOptions.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}</Select><Select value={branchId} onChange={(e) => setBranchId(e.target.value)} className="sm:w-48"><option value="">{t('allBranches')}</option>{visibleBranches.map((br) => <option key={br.id} value={br.id}>{br.name}</option>)}</Select></div></DesignPanel>
      <DesignPanel testId="stock-counts-table-panel"><DataTable columns={columns} data={counts} loading={loading || applyingSearch} error={error} emptyMessage={t('noData')} />{!applyingSearch && <DesignPagination loaded={counts.length} total={total} hasMore={hasMore} loadingMore={loadingMore} onLoadMore={loadMore} />}</DesignPanel>

      {pendingHandoff && handoffStatus === 'loading' && <DesignPanel testId="raw-adjustment-target-loading"><p role="status">{isAr ? 'جارٍ التحقق من المخزن والخامة...' : 'Verifying the warehouse and material...'}</p></DesignPanel>}
      {pendingHandoff && handoffStatus === 'error' && <DesignPanel testId="raw-adjustment-target-error"><p role="alert">{isAr ? 'تعذر التحقق من مسار الجرد. لم يتم إنشاء جرد.' : 'Could not verify the count handoff. No count was created.'}</p><Button variant="secondary" size="sm" onClick={() => setHandoffRetry((value) => value + 1)}>{isAr ? 'إعادة المحاولة' : 'Retry'}</Button></DesignPanel>}
      <Modal open={createOpen && (!handoffForm || mayUseRawAdjustmentHandoff(handoffForm.request, actorScope, branchFilter, canHandoff))} onClose={closeCreate} title={t('newStockCount')} size="lg"><div className="space-y-4">
        {handoffForm && <p data-testid="raw-adjustment-count-context" className="rounded-lg border border-ui-border p-3 text-sm text-ui-muted">{isAr ? 'تصحيح الخامة عبر جرد جزئي للمخزن المختار. اكتب الكمية الفعلية؛ حفظ المسودة لا يغير المخزون، والتطبيق يحتاج الإرسال والاعتماد والصلاحيات المنفصلة.' : 'Correcting the material through a partial count of the selected warehouse. Enter the measured quantity; saving this draft does not change stock. Submit, approve and apply require their separate permissions.'}</p>}
        <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3"><Select label={t('branch')} disabled={!!handoffForm} value={form.branch_id} onChange={(e) => { const nextBranchId = e.target.value; const branchWarehouses = warehouses.filter((w) => w.branch_id === nextBranchId); setForm({ ...form, branch_id: nextBranchId, warehouse_id: branchWarehouses.length === 1 ? branchWarehouses[0].id : '' }); resetCreateLines(); }}><option value="">{t('branch')}</option>{(handoffForm ? [handoffForm.target.branch] : visibleBranches).map((br) => <option key={br.id} value={br.id}>{br.name}</option>)}</Select><Select label={t('warehouse')} disabled={!!handoffForm} value={form.warehouse_id} onChange={(e) => { setForm({ ...form, warehouse_id: e.target.value }); resetCreateLines(); }}><option value="">{t('warehouse')}</option>{(handoffForm ? [handoffForm.target.warehouse] : warehouses.filter((w) => !form.branch_id || w.branch_id === form.branch_id)).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</Select><Select label={t('countType')} disabled={!!handoffForm} value={form.count_type} onChange={(e) => setForm({ ...form, count_type: e.target.value })}>{typeOptions.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}</Select></div>
        <p className="text-xs text-ui-subtle">{isAr ? 'الجرد يطبق على الخامة داخل المخزن المحدد، وليس على رصيد منتج جاهز.' : 'The count applies to the raw material in the selected warehouse, not to finished-product stock.'}</p>
        {!handoffForm && <div className="rounded-lg border border-ui-border bg-ui-page-alt/40 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <input ref={countExcelInputRef} type="file" accept=".xlsx,.xls" className="hidden" onChange={handleCountExcelImport} data-testid="stock-count-excel-input" />
            <Button variant="outline" size="sm" onClick={handleCountExcelExport} disabled={!form.branch_id || !form.warehouse_id}>
              <Download className="w-4 h-4" /> {isAr ? 'سحب خامات Excel' : 'Export Count Excel'}
            </Button>
            <Button variant="outline" size="sm" onClick={() => countExcelInputRef.current?.click()} disabled={!form.branch_id || !form.warehouse_id}>
              <Upload className="w-4 h-4" /> {isAr ? 'رفع الجرد من Excel' : 'Import Count Excel'}
            </Button>
          </div>
          <p className="mt-2 text-xs text-ui-subtle">
            {isAr
              ? 'اسحب الملف بعد اختيار الفرع والمخزن، اكتب الكمية الفعلية فقط ثم ارفع نفس الملف. الرفع يملأ مسودة الجرد ولا يغيّر الرصيد حتى الإرسال ثم الاعتماد ثم التطبيق.'
              : 'Export after selecting branch and warehouse, fill Counted Quantity only, then upload the same file. Upload only fills the draft; stock changes only after submit, approval, and apply.'}
          </p>
        </div>}
        <Input label={t('notes')} disabled={handoffSaving} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder={isAr ? 'ملاحظات اختيارية' : 'Optional notes'} />
        <div><div className="flex items-center justify-between mb-2"><p className="text-sm font-medium text-ui-muted">{t('countItems')}</p>{!handoffForm && <Button variant="outline" size="sm" onClick={addFormItem}><Plus className="w-4 h-4" /> {t('addCountItem')}</Button>}</div><div className="space-y-2">{formItems.map((l, idx) => <div key={idx} className="grid grid-cols-12 gap-2 items-end"><div className="col-span-5"><Select label={idx === 0 ? (isAr ? 'الخامة' : 'Raw material') : undefined} disabled={!!handoffForm} value={l.item_id} onChange={(e) => updateFormItem(idx, 'item_id', e.target.value)}><option value="">{isAr ? 'اختر الخامة' : 'Choose raw material'}</option>{createChoices.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></div><div className="col-span-4"><Input label={idx === 0 ? t('countedQuantity') : undefined} type="number" step="0.0001" disabled={handoffSaving} value={l.counted_quantity} onChange={(e) => updateFormItem(idx, 'counted_quantity', e.target.value)} placeholder="0" /></div><div className="col-span-2"><Input label={idx === 0 ? t('reason') : undefined} disabled={handoffSaving} value={l.reason} onChange={(e) => updateFormItem(idx, 'reason', e.target.value)} placeholder={isAr ? 'سبب' : 'Reason'} /></div><div className="col-span-1 flex justify-end">{!handoffForm && <button onClick={() => removeFormItem(idx)} className="p-2 rounded-md hover:bg-ui-danger-soft text-ui-danger"><Trash2 className="w-4 h-4" /></button>}</div></div>)}</div></div>
        {handoffForm && handoffSaving && <p role="status" className="text-sm text-ui-muted">{isAr ? 'جارٍ تأكيد حفظ المسودة. انتظر نتيجة الطلب قبل الإغلاق.' : 'Confirming draft save. Wait for the result before closing.'}</p>}
        {(!form.branch_id || !form.warehouse_id) && <p role="status" className="text-sm text-ui-muted">{isAr ? 'اختر الفرع والمخزن قبل حفظ المسودة.' : 'Select branch and warehouse before saving the draft.'}</p>}
        {activeForWarehouse && <div data-testid="stock-count-active-conflict" className="rounded-lg border border-ui-border p-3 text-sm">
          <p role="status">{isAr ? 'يوجد جرد نشط لهذا المخزن. إنهاء الجرد القائم أو رفضه يتم من خلال صلاحياته المعتادة قبل إنشاء جرد جديد.' : 'This warehouse already has an active count. Finish or reject it through the usual permissions before creating another.'}</p>
          {mayReviewActiveCount && <Button variant="secondary" size="sm" disabled={activeCountReviewing || handoffSaving || loading || applyingSearch || !!error} onClick={() => void reviewActiveCount()}>{isAr ? 'مراجعة الجرد القائم (إغلاق المسودة غير المحفوظة)' : 'Review existing count (close unsaved draft)'}</Button>}
          <Button variant="outline" size="sm" disabled={activeCountReviewing || handoffSaving || loading} onClick={() => void reloadCounts()}>{isAr ? 'تحديث قائمة الجرد' : 'Refresh count list'}</Button>
        </div>}
        <div className="flex justify-end gap-2"><Button variant="secondary" disabled={!!handoffForm && handoffSaving} onClick={closeCreate}>{t('cancel')}</Button><Button disabled={handoffSaving || activeCountReviewing || !form.branch_id || !form.warehouse_id || !!activeForWarehouse} onClick={createCount}>{isAr ? 'حفظ المسودة' : 'Save Draft'}</Button></div>
      </div></Modal>

      <Modal open={!!viewTarget && (activeCountViewScope === null || activeCountViewScope === activeReviewScope)} onClose={() => { setViewTarget(null); setActiveCountViewScope(null); }} title={t('countItems') + (viewTarget?.count_number ? ` - ${viewTarget.count_number}` : '')} size="lg">{viewTarget && <div className="space-y-3">
        <p className="text-sm text-ui-muted">{isAr
          ? 'مراجعة داخل النظام فقط، بدون تعديل المخزون أو القيود. الأسعار الحالية من نفس مصدر مركز التكلفة، وقد تختلف عن الأسعار بتاريخ الجرد. فروق الكميات محسوبة من الرصيد المسجل في مستند الجرد.'
          : 'In-system review only: no inventory or journal postings. Current prices use the same source as Cost Center and may differ from count-date prices. Quantity differences use the recorded count snapshot.'}</p>
        {reviewLoading && <p className="text-sm text-ui-subtle">{isAr ? 'جارٍ تحميل أسعار مركز التكلفة...' : 'Loading Cost Center prices...'}</p>}
        {reviewError && <p role="alert" className="text-sm text-ui-danger">{reviewError}</p>}
        {!reviewLoading && !reviewError && <p className="text-sm font-medium text-ui-text">{isAr ? 'بنود بلا سعر معروف: ' : 'Unpriced lines: '}
          {(viewTarget.items || []).filter((i) => i.raw_material_id && reviewPrices[i.raw_material_id]?.unit_cost == null).length}
          {' · '}{isAr ? 'قيمة الفروق المسعّرة (تقريبية): ' : 'Priced variance total (estimate): '}
          {formatNumber((viewTarget.items || []).reduce((sum, i) => {
            const price = i.raw_material_id ? reviewPrices[i.raw_material_id] : undefined;
            return sum + (price?.unit_cost == null ? 0 : (Number(i.counted_quantity) - Number(i.system_quantity)) * price.unit_cost);
          }, 0), 2)}
        </p>}
        <DataTable columns={itemColumns} data={viewTarget.items || []} emptyMessage={t('noData')} />
      </div>}</Modal>
      <Modal open={!!editTarget} onClose={() => setEditTarget(null)} title={t('editCountItem')} size="lg">{editTarget && <div className="space-y-4"><div className="flex items-center justify-between"><p className="text-sm font-medium text-ui-muted">{t('countItems')}</p><Button variant="outline" size="sm" onClick={addEditLine}><Plus className="w-4 h-4" /> {t('addCountItem')}</Button></div><div className="space-y-2">{editLines.map((l, idx) => <div key={idx} className="grid grid-cols-12 gap-2 items-end"><div className="col-span-6"><Select label={idx === 0 ? t('product') : undefined} value={l.product_id} onChange={(e) => updateEditLine(idx, 'product_id', e.target.value)}><option value="">{t('product')}</option>{editProducts.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></div><div className="col-span-3"><Input label={idx === 0 ? t('countedQuantity') : undefined} type="number" step="0.0001" value={l.counted_quantity} onChange={(e) => updateEditLine(idx, 'counted_quantity', e.target.value)} placeholder="0" /></div><div className="col-span-2"><Input label={idx === 0 ? t('reason') : undefined} value={l.reason} onChange={(e) => updateEditLine(idx, 'reason', e.target.value)} placeholder={isAr ? 'سبب' : 'Reason'} /></div><div className="col-span-1 flex justify-end"><button onClick={() => removeEditLine(idx)} className="p-2 rounded-md hover:bg-ui-danger-soft text-ui-danger"><Trash2 className="w-4 h-4" /></button></div></div>)}</div><div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setEditTarget(null)}>{t('cancel')}</Button><Button onClick={saveEdit}>{t('save')}</Button></div></div>}</Modal>
      <ConfirmDialog open={!!confirmTarget && confirmTarget.action !== 'reject'} onClose={() => setConfirmTarget(null)} onConfirm={() => confirmTarget && runWorkflow(confirmTarget.action)} title={confirmTarget?.action ? t(confirmTarget.action === 'submit' ? 'submitCount' : confirmTarget.action === 'approve' ? 'approveCount' : 'applyCount') : ''} message={confirmTarget?.action ? (confirmTarget.action === 'submit' ? t('submitCountConfirm') : confirmTarget.action === 'approve' ? t('approveCountConfirm') : t('applyCountConfirm')) : ''} confirmLabel={t('save')} cancelLabel={t('cancel')} />
      <Modal open={!!confirmTarget && confirmTarget.action === 'reject'} onClose={() => setConfirmTarget(null)} title={t('rejectCount')} size="sm"><div className="space-y-4"><p className="text-sm text-ui-subtle">{t('rejectCountConfirm')}</p><Input label={t('reason')} value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} placeholder={isAr ? 'سبب الرفض' : 'Rejection reason'} /><div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setConfirmTarget(null)}>{t('cancel')}</Button><Button variant="danger" onClick={() => runWorkflow('reject')}>{t('rejectCount')}</Button></div></div></Modal>
    </DesignSurface>
  );
}