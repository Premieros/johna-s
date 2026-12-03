import { useState } from 'react';
import { Plus, Edit2, Trash2 } from 'lucide-react';
import { useLanguage } from '@/context/LanguageContext';
import { useToast } from '@/components/Toast';
import { DesignSurface, DesignPageHeader } from '@/components/design/DesignSurface';
import { DesignPanel } from '@/components/design/DesignPanel';
import { DesignSearch } from '@/components/design';
import { DesignPagination } from '@/components/design/DesignPagination';
import { DataTable, type Column } from '@/components/DataTable';
import { Button } from '@/components/Button';
import { Input, Select } from '@/components/Input';
import { Modal } from '@/components/Modal';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BranchBadge } from '@/components/BranchBadge';
import { logAudit } from '@/lib/audit';
import { useBranchFilter } from '@/lib/useBranchFilter';
import { useCan } from '@/lib/permissions';
import { useBranches } from '@/hooks/useBranches';
import { usePaginatedRows } from '@/hooks/usePaginatedRows';
import { useDebouncedSearch } from '@/hooks/useDebouncedSearch';
import { useGuidedWorkflow } from '@/core/guard';
import type { Warehouse, Branch } from '@/lib/types';
import { deleteWarehouse, saveWarehouse } from '../services/warehouseCrud';

export function WarehousesPage() {
  const { t } = useLanguage();
  const { show } = useToast();
  const can = useCan();
  const branchFilter = useBranchFilter();
  const { guidedContext, completePrerequisiteAndReturn } = useGuidedWorkflow();
  const { search, setSearch, searchTerm, applyingSearch } = useDebouncedSearch();
  const { rows: items, loading, error, total, hasMore, loadMore, loadingMore, refresh: reloadWarehouses } = usePaginatedRows<Warehouse>({
    table: 'warehouses',
    select: '*, branch:branches(*)' + (searchTerm ? ', search_branch:branches()' : ''),
    order: { column: 'created_at', ascending: false },
    branch_id: branchFilter,
    search: { term: searchTerm, columns: ['name', 'address'], relations: { search_branch: ['name', 'name_en'] } },
    pageSize: 100,
  });
  const { branches } = useBranches();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Warehouse | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [form, setForm] = useState({ name: '', branch_id: '', address: '', is_active: true });

  const openAdd = () => { setEditing(null); setForm({ name: '', branch_id: branchFilter || '', address: '', is_active: true }); setModalOpen(true); };
  const openEdit = (w: Warehouse) => { setEditing(w); setForm({ name: w.name, branch_id: w.branch_id || '', address: w.address || '', is_active: w.is_active }); setModalOpen(true); };

  const save = async () => {
    if (!form.name) { show(t('required'), 'error'); return; }
    const payload = { ...form, branch_id: branchFilter || form.branch_id || null };
    try {
      await saveWarehouse({ id: editing?.id, payload });
    } catch (error) {
      show(error instanceof Error ? error.message : String(error), 'error');
      return;
    }
    if (editing) await logAudit('update', 'warehouses', editing.id);
    else await logAudit('create', 'warehouses');
    show(t('saveSuccess'), 'success');
    setModalOpen(false);
    reloadWarehouses();

    if (!editing && guidedContext?.missingStep.key.includes('warehouse')) {
      setTimeout(() => {
        completePrerequisiteAndReturn();
      }, 500);
    }
  };

  const remove = async () => {
    if (!deleteId) return;
    try {
      await deleteWarehouse(deleteId);
      show(t('deleteSuccess'), 'success');
      await logAudit('delete', 'warehouses', deleteId);
    } catch (error) {
      show(error instanceof Error ? error.message : String(error), 'error');
    }
    setDeleteId(null);
    reloadWarehouses();
  };

  const columns: Column<Warehouse>[] = [
    { key: 'name', header: t('name'), render: (w) => <span className="font-medium text-ui-text">{w.name}</span> },
    { key: 'branch', header: t('branch'), render: (w) => <BranchBadge name={(w as Warehouse & { branch?: Branch }).branch?.name || '-'} /> },
    { key: 'address', header: t('address'), render: (w) => w.address || '-' },
    { key: 'is_active', header: t('status'), render: (w) => (
      <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${w.is_active ? 'bg-ui-success-soft text-ui-success' : 'bg-ui-page-alt text-ui-subtle dark:text-ui-subtle'}`}>
        {w.is_active ? t('active') : t('inactive')}
      </span>
    )},
    { key: 'actions', header: t('actions'), render: (w) => (
      <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
        {can('warehouses.manage') && (
          <button onClick={() => openEdit(w)} className="ui-icon-action ui-icon-action-info"><Edit2 className="w-4 h-4" /></button>
        )}
        {can('warehouses.manage') && (
          <button onClick={() => setDeleteId(w.id)} className="ui-icon-action ui-icon-action-danger"><Trash2 className="w-4 h-4" /></button>
        )}
      </div>
    )},
  ];

  return (
    <DesignSurface testId="warehouses-page">
      <DesignPageHeader title={t('warehouses')} actions={
        can('warehouses.manage') && <Button size="sm" onClick={openAdd} data-testid="warehouses-add"><Plus className="w-4 h-4" /> {t('add')}</Button>
      } />
      <DesignPanel testId="warehouses-search-panel">
        <DesignSearch value={search} onChange={setSearch} label={t('search')} placeholder={t('search')} testId="warehouses-search" />
      </DesignPanel>
      <DesignPanel testId="warehouses-table-panel">
        <DataTable columns={columns} data={items} loading={loading || applyingSearch} error={error} emptyMessage={t('noData')} onRowClick={can('warehouses.manage') ? openEdit : undefined} />
        {!applyingSearch && <DesignPagination loaded={items.length} total={total} hasMore={hasMore} loadingMore={loadingMore} onLoadMore={loadMore} />}
      </DesignPanel>
      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={editing ? t('edit') : t('add')}>
        <div className="space-y-4">
          <Input label={t('name')} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          {!branchFilter && (
            <Select label={t('branch')} value={form.branch_id} onChange={(e) => setForm({ ...form, branch_id: e.target.value })}>
              <option value="">--</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </Select>
          )}
          <Input label={t('address')} value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} />
          <Select label={t('status')} value={form.is_active ? '1' : '0'} onChange={(e) => setForm({ ...form, is_active: e.target.value === '1' })}>
            <option value="1">{t('active')}</option>
            <option value="0">{t('inactive')}</option>
          </Select>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setModalOpen(false)}>{t('cancel')}</Button>
            <Button onClick={save}>{t('save')}</Button>
          </div>
        </div>
      </Modal>
      <ConfirmDialog open={!!deleteId} onClose={() => setDeleteId(null)} onConfirm={remove} title={t('delete')} message={t('confirmDelete')} confirmLabel={t('delete')} cancelLabel={t('cancel')} />
    </DesignSurface>
  );
}
