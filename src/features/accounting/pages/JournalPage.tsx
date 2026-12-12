import { useMovementActors } from '@/hooks/useMovementActors';
import { useEffect, useState, useLayoutEffect } from 'react';
import { Eye, Scale, Plus, Trash2 } from 'lucide-react';
import * as api from '@/api';
import { useLanguage } from '@/context/LanguageContext';
import { useAuth } from '@/context/AuthContext';
import { useToast } from '@/components/Toast';
import { DesignSurface, DesignPageHeader, DesignSearch, DesignPanel } from '@/components/design';
import { StatCard } from '@/components/PageHeader';
import { DataTable, type Column } from '@/components/DataTable';
import { Input, Select } from '@/components/Input';
import { Modal } from '@/components/Modal';
import { Button } from '@/components/Button';
import { formatCurrency, formatDateTime } from '@/lib/format';
import { logAudit } from '@/lib/audit';
import { useBranchFilter } from '@/lib/useBranchFilter';
import { useCan } from '@/lib/permissions';
import { useHistoryAccess } from '@/lib/useHistoryAccess';
import { useSettings } from '@/context/SettingsContext';
import { useBranches } from '@/hooks/useBranches';
import type { JournalDto, ChartOfAccount } from '@/lib/types';
import { useJournalPageRead } from '../useJournalPageRead';
import { userFacingErrorMessage } from '@/lib/userFacingError';
import { fetchActiveJournalAccounts } from '../services/journalAccounts';

interface ManualLine {
  account_id: string;
  debit: string;
  credit: string;
  note: string;
}

const REF_TYPE_KEYS: Record<string, string> = {
  opening: 'entryOpening',
  purchase: 'entryPurchase',
  sale: 'entrySale',
  refund: 'entryRefund',
  production: 'entryProduction',
  waste: 'entryWaste',
  transfer: 'entryTransfer',
  adjustment: 'entryAdjustment',
  payment: 'receivePayment',
  manual: 'entryManual',
  supplier_payment: 'entrySupplierPayment',
  purchase_return: 'entryPurchaseReturn',
  treasury_deposit: 'entryTreasuryDeposit',
  treasury_withdrawal: 'entryTreasuryWithdrawal',
  expense: 'entryExpense',
  general: 'journal',
};

export function JournalPage() {
  const { t, lang } = useLanguage();
  const { user } = useAuth();
  const { show } = useToast();
  const branchFilter = useBranchFilter();
  const can = useCan();
  const canPostJournal = can('accounting.journal.post');
  const history = useHistoryAccess();
  const { effectiveSettings } = useSettings();
  const { branches } = useBranches();
  const [search, setSearch] = useState('');
  const [refType, setRefType] = useState('');
  const [viewing, setViewing] = useState<JournalDto | null>(null);
  const [selectedBranchFilter, setSelectedBranchFilter] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const primaryBranchId = user?.branch_id && branches.some((branch) => branch.id === user.branch_id)
    ? user.branch_id
    : null;
  const selectedIsAccessible = branches.some(branch => branch.id === selectedBranchFilter);
  const effectiveBranchFilter = (selectedIsAccessible ? selectedBranchFilter : null)
    || branchFilter
    || primaryBranchId
    || (branches.length === 1 ? branches[0].id : null);
  const currency = effectiveSettings(effectiveBranchFilter)?.currency || 'EGP';
  const isAr = lang === 'ar';

  const [manualOpen, setManualOpen] = useState(false);
  const [accounts, setAccounts] = useState<ChartOfAccount[]>([]);
  const [manualDesc, setManualDesc] = useState('');
  const [manualLines, setManualLines] = useState<ManualLine[]>([]);
  const [saving, setSaving] = useState(false);

  const allowed = history.clampRange(from, to);
  const journal = useJournalPageRead({ branchId: effectiveBranchFilter, userId: user?.id,
    from: allowed.from, to: allowed.to, referenceType: refType, search, unlimited: history.unlimited });
  const { error: loadError, loading, refresh: load } = journal;
  const items = journal.data?.rows || [];
  const summary = journal.data?.summary;
  useLayoutEffect(() => { setViewing(null); }, [journal.scope]);

  useEffect(() => {
    let cancelled = false;

    if (!effectiveBranchFilter) {
      setAccounts([]);
      return () => { cancelled = true; };
    }

    void fetchActiveJournalAccounts(effectiveBranchFilter).then((rows) => {
      if (!cancelled) setAccounts(rows);
    });

    return () => { cancelled = true; };
  }, [effectiveBranchFilter]);

  useEffect(() => {
    if (manualOpen && manualLines.length === 0) {
      setManualLines([{ account_id: '', debit: '', credit: '', note: '' }]);
    }
  }, [manualOpen, manualLines.length]);

  const refLabel = (type: string) => {
    const key = REF_TYPE_KEYS[type];
    if (!key) return type;
    return t(key as never);
  };

  const movementActors = useMovementActors('journal_entries', items);
  const columns: Column<JournalDto>[] = [
    movementActors.column('created_by', lang === 'ar' ? 'منفذ القيد' : 'Posted by', lang === 'ar'),
    { key: 'entry_number', header: t('entryNumber'), render: (e) => <span className="font-mono font-semibold text-ui-text">{e.entry_number}</span> },
    { key: 'entry_date', header: t('date'), render: (e) => formatDateTime(e.entry_date, lang) },
    { key: 'reference_type', header: t('referenceType'), render: (e) => (
      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-brand-100 text-brand-700 dark:bg-brand-900/30 dark:text-brand-300">{refLabel(e.reference_type)}</span>
    ) },
    { key: 'reference_number', header: t('invoice'), render: (e) => e.reference_number || '-' },
    { key: 'description', header: t('description'), render: (e) => e.description || '-' },
    { key: 'balance', header: t('balance'), render: (e) => {
      const ok = Math.abs(Number(e.debit_total) - Number(e.credit_total)) < 0.01;
      return ok ? <span className="inline-flex items-center gap-1 text-ui-success dark:text-ui-success text-xs font-semibold"><Scale className="w-3.5 h-3.5" />{formatCurrency(Number(e.debit_total), currency, lang)}</span> : <span className="text-ui-danger text-xs font-semibold">{t('notBalanced')}</span>;
    } },
    { key: 'actions', header: t('actions'), render: (e) => <Button size="sm" variant="outline" onClick={() => setViewing(e)}><Eye className="w-4 h-4" /> {t('view')}</Button> },
  ];

  const manualTotals = manualLines.reduce((acc, l) => ({
    debit: acc.debit + Number(l.debit || 0),
    credit: acc.credit + Number(l.credit || 0),
  }), { debit: 0, credit: 0 });
  const manualBalanced = Math.abs(manualTotals.debit - manualTotals.credit) < 0.01 && manualTotals.debit > 0;

  const addManualLine = () => setManualLines((ls) => [...ls, { account_id: '', debit: '', credit: '', note: '' }]);

  const submitManual = async () => {
    if (!canPostJournal) return;
    if (!manualDesc.trim()) { show(t('required'), 'error'); return; }
    const lines = manualLines
      .map((l) => ({
        account_code: accounts.find((a) => a.id === l.account_id)?.code || '',
        debit: Number(l.debit || 0),
        credit: Number(l.credit || 0),
        note: l.note || null,
      }))
      .filter((l) => (l.debit > 0 || l.credit > 0) && l.account_code);
    if (lines.length === 0) { show(t('required'), 'error'); return; }
    const db = lines.reduce((s, l) => s + l.debit, 0);
    const cr = lines.reduce((s, l) => s + l.credit, 0);
    if (Math.abs(db - cr) > 0.001) { show(t('journalUnbalanced'), 'error'); return; }

    setSaving(true);
    const { data, error } = await api.accounting.postManualJournal({
      p_branch_id: effectiveBranchFilter,
      p_description: manualDesc.trim(),
      p_lines: lines,
    });
    setSaving(false);
    if (error) { show(error.message, 'error'); return; }
    const r = data as { success: boolean; error?: string; detail?: string; entry_id?: string; entry_number?: string } | null;
    if (!r?.success) { show(r?.detail || r?.error || t('error'), 'error'); return; }
    show(`${t('manualJournal')} ${r.entry_number || ''}`, 'success');
    await logAudit('create', 'journal_entries', r.entry_id, { entry_number: r.entry_number, amount: db });
    setManualOpen(false);
    setManualDesc('');
    setManualLines([]);
    load();
  };

  return (
    <DesignSurface testId="journal-page">
      <DesignPageHeader
        title={t('journalEntries')}
        subtitle={t('journal')}
        actions={canPostJournal && (
          <Button size="sm" onClick={() => setManualOpen(true)}><Plus className="w-4 h-4" /> {t('postManualJournal')}</Button>
        )}
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <StatCard title={t('journalEntries')} value={loading || loadError ? '—' : String(summary?.total_count ?? 0)} icon={<Scale className="w-5 h-5" />} color="brand" />
        <StatCard title={t('totalDebit')} value={loading || loadError ? '—' : formatCurrency(summary?.debit_total ?? 0, currency, lang)} icon={<Scale className="w-5 h-5" />} color="blue" />
        <StatCard title={t('totalCredit')} value={loading || loadError ? '—' : formatCurrency(summary?.credit_total ?? 0, currency, lang)} icon={<Scale className="w-5 h-5" />} color="amber" />
        <StatCard title={t('balance')} value={loading || loadError ? '—' : formatCurrency(summary?.balance ?? 0, currency, lang)} icon={<Scale className="w-5 h-5" />} color="green" />
      </div>

      <DesignPanel testId="journal-search-panel">
        <div className="flex flex-col sm:flex-row gap-4 items-end justify-between">
          <DesignSearch value={search} onChange={setSearch} className="flex-1 w-full" label={t('search')} placeholder={t('search')} testId="journal-search" />
          <div className="flex flex-wrap items-end gap-3">
            <Select label={t('referenceType')} value={refType} onChange={(e) => setRefType(e.target.value)}>
              <option value="">{t('allTypes')}</option>
              {Object.entries(REF_TYPE_KEYS).map(([value, key]) => <option key={value} value={value}>{t(key as never)}</option>)}
            </Select>
            <Input label={t('from')} type="date" value={from} min={history.minDate} onChange={(e) => setFrom(history.clampRange(e.target.value, to).from)} />
            <Input label={t('to')} type="date" value={to} onChange={(e) => { const allowed = history.clampRange(from, e.target.value); setFrom(allowed.from); setTo(allowed.to); }} />
            {branches.length > 1 && (
              <div>
                <label className="block text-sm font-medium text-ui-muted mb-1">{t('filterByBranch')}</label>
                <select value={effectiveBranchFilter || ''} onChange={(e) => setSelectedBranchFilter(e.target.value)}
                  className="px-3 py-2 rounded-lg text-sm border border-ui-border bg-ui-surface text-ui-text">
                  {branches.map((b) => <option key={b.id} value={b.id}>{isAr ? b.name : (b.name_en || b.name)}</option>)}
                </select>
              </div>
            )}
          </div>
        </div>
      </DesignPanel>

      <DesignPanel testId="journal-table-panel">
        <DataTable columns={columns} data={items} loading={loading} error={loadError ? userFacingErrorMessage(loadError, lang) : null} emptyMessage={t('noData')} />
        <div className="flex flex-wrap items-center justify-between gap-3 mt-3" aria-label={isAr ? 'صفحات القيود' : 'Journal pages'}>
          <span className="text-sm text-ui-muted">{isAr ? 'الصفحة' : 'Page'} {journal.index + 1}</span>
          <div className="flex gap-2">
            <Button variant="outline" disabled={loading || journal.index === 0} onClick={journal.previous}>{isAr ? 'السابق' : 'Previous'}</Button>
            <Button variant="outline" disabled={loading || !!loadError || !journal.data?.has_more} onClick={journal.next}>{isAr ? 'التالي' : 'Next'}</Button>
          </div>
        </div>
        <p className="text-xs text-ui-muted mt-2">{isAr ? 'فلاتر الأعمدة وترتيبها تخص الصفحة المعروضة؛ إجماليات الفترة تتبع الفلاتر أعلاه.' : 'Column filters and sorting apply to this page; period totals follow the filters above.'}</p>
        {!!loadError && <Button variant="outline" onClick={() => { void journal.reload(); }}>{isAr ? 'إعادة المحاولة' : 'Retry'}</Button>}
      </DesignPanel>

      <Modal open={!!viewing} onClose={() => setViewing(null)} title={viewing ? `${viewing.entry_number} - ${viewing.description || ''}` : ''} size="lg">
        {viewing && (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-4 text-sm">
              <div><span className="text-ui-subtle">{t('date')}: </span><span className="font-medium text-ui-text">{formatDateTime(viewing.entry_date, lang)}</span></div>
              <div><span className="text-ui-subtle">{t('referenceType')}: </span><span className="font-medium text-ui-text">{refLabel(viewing.reference_type)} {viewing.reference_number || ''}</span></div>
            </div>
            <div className="overflow-x-auto rounded-xl border border-ui-border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-ui-border bg-ui-page-alt/60">
                    <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('accountCode')}</th>
                    <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('accountName')}</th>
                    <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('debit')}</th>
                    <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('credit')}</th>
                    <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('notes')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(viewing.lines || []).map((l) => (
                    <tr key={l.id} className="border-b border-ui-border">
                      <td className="px-4 py-3 font-mono text-ui-text">{l.code}</td>
                      <td className="px-4 py-3 text-ui-text">{l.account_name}</td>
                      <td className="px-4 py-3 text-ui-text">{l.debit > 0 ? formatCurrency(l.debit, currency, lang) : '-'}</td>
                      <td className="px-4 py-3 text-ui-text">{l.credit > 0 ? formatCurrency(l.credit, currency, lang) : '-'}</td>
                      <td className="px-4 py-3 text-ui-subtle dark:text-ui-subtle">{l.note || '-'}</td>
                    </tr>
                  ))}
                  <tr className="bg-ui-page-alt/60 font-semibold text-ui-text">
                    <td className="px-4 py-3" colSpan={2}>{t('total')}</td>
                    <td className="px-4 py-3">{formatCurrency((viewing.lines || []).reduce((s, l) => s + Number(l.debit), 0), currency, lang)}</td>
                    <td className="px-4 py-3">{formatCurrency((viewing.lines || []).reduce((s, l) => s + Number(l.credit), 0), currency, lang)}</td>
                    <td className="px-4 py-3"></td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={() => setViewing(null)}>{t('close')}</Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={manualOpen && canPostJournal} onClose={() => { setManualOpen(false); setManualDesc(''); setManualLines([]); }} title={t('postManualJournal')} size="lg">
        <div className="space-y-4">
          <Input label={t('description')} value={manualDesc} onChange={(e) => setManualDesc(e.target.value)} placeholder={t('description')} />
          <div className="space-y-3">
            {manualLines.map((l, i) => (
              <div key={i} className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end p-3 rounded-xl bg-ui-page-alt dark:bg-navy-800/60">
                <div className="sm:col-span-5">
                  <Select label={t('accountName')} value={l.account_id} onChange={(e) => setManualLines((ls) => ls.map((x, j) => j === i ? { ...x, account_id: e.target.value } : x))}>
                    <option value="">{t('selectAccount')}</option>
                    {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} - {isAr ? a.name : (a.name_en || a.name)}</option>)}
                  </Select>
                </div>
                <div className="sm:col-span-2">
                  <Input label={t('debit')} type="number" value={l.debit} onChange={(e) => setManualLines((ls) => ls.map((x, j) => j === i ? { ...x, debit: e.target.value } : x))} />
                </div>
                <div className="sm:col-span-2">
                  <Input label={t('credit')} type="number" value={l.credit} onChange={(e) => setManualLines((ls) => ls.map((x, j) => j === i ? { ...x, credit: e.target.value } : x))} />
                </div>
                <div className="sm:col-span-2">
                  <Input label={t('notes')} value={l.note} onChange={(e) => setManualLines((ls) => ls.map((x, j) => j === i ? { ...x, note: e.target.value } : x))} />
                </div>
                <div className="sm:col-span-1">
                  <Button variant="danger" size="sm" onClick={() => setManualLines((ls) => ls.length > 1 ? ls.filter((_, j) => j !== i) : ls)} disabled={manualLines.length === 1}><Trash2 className="w-4 h-4" /></Button>
                </div>
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between">
            <Button variant="outline" size="sm" onClick={addManualLine}><Plus className="w-4 h-4" /> {t('addLine')}</Button>
            <div className="text-sm">
              <span className="text-ui-subtle">{t('totalDebit')}: </span>
              <span className={`font-bold ${manualBalanced ? 'text-ui-success dark:text-ui-success' : 'text-ui-danger'}`}>{formatCurrency(manualTotals.debit, currency, lang)}</span>
              <span className="mx-2 text-ui-muted">|</span>
              <span className="text-ui-subtle">{t('totalCredit')}: </span>
              <span className={`font-bold ${manualBalanced ? 'text-ui-success dark:text-ui-success' : 'text-ui-danger'}`}>{formatCurrency(manualTotals.credit, currency, lang)}</span>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => { setManualOpen(false); setManualDesc(''); setManualLines([]); }}>{t('cancel')}</Button>
            <Button onClick={submitManual} disabled={saving}><Plus className="w-4 h-4" /> {saving ? t('loading') : t('postManualJournal')}</Button>
          </div>
        </div>
      </Modal>
    </DesignSurface>
  );
}
