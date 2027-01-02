import { useMovementActors } from '@/hooks/useMovementActors';
import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { ArrowLeftRight, PiggyBank, HandCoins, Wallet, FileText } from 'lucide-react';
import * as api from '@/api';
import { useLanguage } from '@/context/LanguageContext';
import { useToast } from '@/components/Toast';
import { useAuth } from '@/context/AuthContext';
import { DesignSurface, DesignPageHeader, DesignPanel, DesignPagination } from '@/components/design';
import { DataTable, type Column } from '@/components/DataTable';
import { Button } from '@/components/Button';
import { Input, Select, Textarea } from '@/components/Input';
import { Modal } from '@/components/Modal';
import { formatCurrency, formatDateTime, formatFinancialCurrency } from '@/lib/format';
import { logAudit } from '@/lib/audit';
import { useBranchFilter } from '@/lib/useBranchFilter';
import { useCan } from '@/lib/permissions';
import { useHistoryAccess } from '@/lib/useHistoryAccess';
import { isAdminRole } from '@/lib/permissions';
import { useSettings } from '@/context/SettingsContext';
import { useBranches } from '@/hooks/useBranches';
import { usePaginatedRows } from '@/hooks/usePaginatedRows';
import type { TreasurySource, TreasuryTransaction } from '@/lib/types';
import { buildA4DayClosingReportHtml, fetchDayClosingReportServer } from '@/features/trade/services/dayClosingReport';

import { useFinanceScope } from '../hooks/useFinanceScope';
import { TreasuryAccountMovementStatement } from '../components/TreasuryAccountMovementStatement';
import { FiscalTreasuryPeriodReview } from '../components/FiscalTreasuryPeriodReview';
import { financeRejectionMessage, type FinanceResult } from '../services/financeFeedback';
import { userFacingErrorMessage } from '@/lib/userFacingError';

type ModalType = 'transfer' | 'deposit' | 'withdrawal' | null;
type TreasuryScopeView = 'branch' | 'main';

type FinalClosesPayload = NonNullable<Awaited<ReturnType<typeof api.accounting.getBranchTreasuryFinalCloses>>['data']>;
type TreasuryDayCloseRow = NonNullable<FinalClosesPayload['rows']>[number];

export function safeTreasuryCalculatedValue(amount:number|null,review?:boolean,windowReview?:boolean,unverified='Unverified',unavailable='Unavailable'):number|string {
  return review || windowReview ? unverified : typeof amount==='number' && Number.isFinite(amount) ? amount : unavailable;
}

type ClosingAmountField = 'net_sales'|'cash_purchases'|'cash_expenses'|'cash_after_outflows'|'card'|'cash_effect'|'bank_effect';
/** Subtotal of the exact retrieved rows only, before local table filters.
 * Unknown values remain unknown; no aggregation of opening/closing balances. */
export function sumRetrievedClosingAmounts(rows: TreasuryDayCloseRow[], kind: TreasuryDayCloseRow['kind'], field: ClosingAmountField): number | null {
  const relevant = rows.filter(row => row.kind === kind);
  if (!relevant.length) return null;
  let cents = 0;
  for (const row of relevant) {
    const value = row[field];
    if (kind === 'transfer' && row.effect_verified === false) return null;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    cents += Math.round(value * 100);
    if (!Number.isSafeInteger(cents)) return null;
  }
  return cents / 100;
}

export function TreasuryPage() {
  const { t, lang } = useLanguage();
  const { show } = useToast();
  const { user } = useAuth();
  const branchFilter = useBranchFilter();
  const can = useCan();
  const history = useHistoryAccess();
  const { effectiveSettings } = useSettings();
  const { branches } = useBranches();
  const isAr = lang === 'ar';

  const [storedBalances, setBalances] = useState<TreasurySource[]>([]);
  const [storedAccounts, setAccounts] = useState<TreasurySource[]>([]);
  const [loading, setLoading] = useState(true);
  const [adminBranchFilter, setAdminBranchFilter] = useState('');
  const [storedDayCloses, setDayCloses] = useState<TreasuryDayCloseRow[]>([]);
  const [storedPeriodBoundary,setPeriodBoundary]=useState<{through:string;nextStart:string}|null>(null);
  const [storedTotals, setTotals] = useState<NonNullable<FinalClosesPayload['totals']> | null>(null);
  const [treasuryView, setTreasuryView] = useState<TreasuryScopeView>('branch');
  const [showReconciliationDetails, setShowReconciliationDetails] = useState(false);
  const [showPostedMovements, setShowPostedMovements] = useState(false);
  useEffect(() => {
    if (!isAdminRole(user?.role) || adminBranchFilter || branches.length === 0) return;
    const preferred = user?.branch_id && branches.some((b) => b.id === user.branch_id)
      ? user.branch_id
      : branches[0].id;
    setAdminBranchFilter(preferred);
  }, [user?.role, user?.branch_id, branches, adminBranchFilter]);

  const effectiveBranchFilter = isAdminRole(user?.role) ? (adminBranchFilter || null) : branchFilter;
  const currency = effectiveSettings(effectiveBranchFilter)?.currency || 'EGP';
  const { key: scopeKey, capture } = useFinanceScope(effectiveBranchFilter);
  const [loadedScope, setLoadedScope] = useState('');
  const [dialogScope, setDialogScope] = useState('');
  const [daysScope, setDaysScope] = useState('');
  const [dayLoading, setDayLoading] = useState(false);
  const [overviewError, setOverviewError] = useState('');
  const [dayError, setDayError] = useState('');
  const [outcomeUnconfirmed, setOutcomeUnconfirmed] = useState(false);
  const submitting = useRef(false);
  const balances = loadedScope === scopeKey ? storedBalances : [];
  const accounts = loadedScope === scopeKey ? storedAccounts : [];
  const dayCloses = useMemo(() => daysScope === scopeKey ? storedDayCloses : [], [daysScope, scopeKey, storedDayCloses]);
  const totals = daysScope === scopeKey ? storedTotals : null;
  const periodBoundary = daysScope === scopeKey ? storedPeriodBoundary : null;
  const mainTreasuryAccounts = balances.filter((b) => b.scope === 'organization');
  const mainAccountIds = mainTreasuryAccounts.map((account) => account.id);
  const transactionScope = treasuryView === 'main'
    ? (mainAccountIds.length > 0 ? `from_account_id.in.(${mainAccountIds.join(',')}),to_account_id.in.(${mainAccountIds.join(',')})` : undefined)
    : (effectiveBranchFilter
      ? `branch_id.eq.${effectiveBranchFilter},from_branch_id.eq.${effectiveBranchFilter},to_branch_id.eq.${effectiveBranchFilter}`
      : undefined);
  const { rows: transactions, loading: txLoading, error: txError, total: txTotal, hasMore: txHasMore, loadMore: loadMoreTx, loadingMore: loadingMoreTx, refresh: reloadTx } = usePaginatedRows<TreasuryTransaction>({
    table: 'treasury_transactions',
    select: '*, from_account:treasury_accounts!from_account_id(account_name,branch_id,scope,kind), to_account:treasury_accounts!to_account_id(account_name,branch_id,scope,kind)',
    order: { column: 'created_at', ascending: false },
    or: transactionScope,
    min: history.minIso ? { column: 'created_at', value: history.minIso } : undefined,
    pageSize: 100,
    cursorPagination: true,
    enabled: treasuryView === 'main' && mainAccountIds.length > 0 && daysScope===scopeKey && !dayLoading && !periodBoundary,
  });

  const [modal, setModal] = useState<ModalType>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ from_account_id: '', to_account_id: '', account_id: '', amount: '', notes: '' });

  const loadOverview = useCallback(async (balanceOnly = false) => {
    const isCurrent = capture('overview');
    setLoading(true); setOverviewError(''); setLoadedScope('');
    if (!balanceOnly) { setDayLoading(true); setDayError(''); setDaysScope(''); }
    const branchId = effectiveBranchFilter;
    if (!branchId) {
      setBalances([]); setAccounts([]); setDayCloses([]); setTotals(null); setPeriodBoundary(null);
      setLoading(false); setDayLoading(false);
      return;
    }
    const readAccounts = async () => {
      try {
        const { data, error } = await api.accounting.getAccessibleTreasuryAccounts({ p_branch_id: branchId });
        if (!isCurrent()) return;
        if (error || !Array.isArray(data)) throw new Error('FINANCE_BALANCE_UNAVAILABLE');
        const sourceRows = data as TreasurySource[];
        setBalances(sourceRows); setAccounts(sourceRows); setLoadedScope(scopeKey);
      } catch {
        if (isCurrent()) { setOverviewError(userFacingErrorMessage('FINANCE_BALANCE_UNAVAILABLE', lang)); setLoadedScope(''); }
      } finally { if (isCurrent()) setLoading(false); }
    };
    const readCloses = async () => {
      const isCloseCurrent = capture('closes');
      try {
        const { data: closeData, error: closeError } = await api.accounting.getBranchTreasuryFinalCloses({ p_branch_id: branchId, p_limit: 365 });
        if (!isCloseCurrent()) return;
        const validClose = !closeError && closeData?.success && closeData.branch_id === branchId && Array.isArray(closeData.rows);
        const boundary = !closeError && closeData?.error==='FISCAL_PERIOD_EXPLICIT_RANGE_REQUIRED' && closeData.branch_id===branchId && typeof closeData.through_date==='string' && typeof closeData.next_start==='string'
          ? {through:closeData.through_date,nextStart:closeData.next_start}:null;
        setPeriodBoundary(boundary);
        setDayError(validClose || boundary ? '' : userFacingErrorMessage('FINANCE_BALANCE_UNAVAILABLE', lang));
        setDayCloses(validClose ? closeData.rows! : []);
        setTotals(validClose ? closeData.totals || null : null);
        setDaysScope(scopeKey);
      } catch {
        if (isCloseCurrent()) { setDayError(userFacingErrorMessage('FINANCE_BALANCE_UNAVAILABLE', lang)); setDaysScope(''); }
      } finally { if (isCloseCurrent()) setDayLoading(false); }
    };
    await Promise.all([readAccounts(), ...(balanceOnly ? [] : [readCloses()])]);
  }, [effectiveBranchFilter, capture, scopeKey, lang]);

  useEffect(() => { void loadOverview(); }, [loadOverview]);

  useEffect(() => { setModal(null); setOutcomeUnconfirmed(false); setShowReconciliationDetails(false); setShowPostedMovements(false); }, [scopeKey]);

  const openDayCloseDetail = async (row: Pick<TreasuryDayCloseRow,'kind'|'daily_close_id'|'business_date'|'cash_after_outflows'|'card'> & {fiscal_source?:string}) => {
    if (!effectiveBranchFilter || row.kind !== 'close' || !row.daily_close_id) return;
    const isCurrent = capture('day-detail');
    try {
      const report = row.fiscal_source==='immutable_late_archive_original'
        ? await fetchDayClosingReportServer(effectiveBranchFilter, row.business_date)
        : await fetchDayClosingReportServer(effectiveBranchFilter, row.business_date, row.daily_close_id);
      if (!isCurrent()) return;
      if (!report.snapshot || report.dailyCloseStatus !== 'closed' || report.branchId !== effectiveBranchFilter || report.businessDate !== row.business_date) {
        throw new Error(isAr ? 'لا يتوفر تقرير الإغلاق النهائي لهذا اليوم.' : 'The final closing report is unavailable for this day.');
      }
      const reportCard = report.paymentMethods.filter(p => p.method === 'card').reduce((sum, p) => sum + p.salesTotal, 0);
      if ((row.cash_after_outflows !== null && Math.round(report.cashAfterOutflows * 100) !== Math.round(row.cash_after_outflows * 100))
          || (row.card !== null && Math.round(reportCard * 100) !== Math.round(row.card * 100))) {
        throw new Error(isAr ? 'التقرير الحالي يختلف عن الإغلاق المحفوظ؛ يلزم مطابقة المصدر دون تغيير التاريخ.' : 'The current report differs from the recorded close; reconciliation is required.');
      }
      const html = buildA4DayClosingReportHtml(report, currency, lang);
      const w = window.open('', '_blank', 'width=1000,height=850');
      if (!w) {
        show(isAr ? 'تعذر فتح تقرير إغلاق اليوم. اسمح بالنوافذ المنبثقة ثم حاول مرة أخرى.' : 'Could not open the day-closing report. Allow pop-ups and try again.', 'error');
        return;
      }
      w.document.write(html);
      w.document.close();
    } catch (err: unknown) {
      if (!isCurrent()) return;
      show(err instanceof Error ? err.message : (isAr ? 'تعذر تحميل تقرير إغلاق اليوم' : 'Could not load day-closing report'), 'error');
    }
  };

  const openModal = (m: Exclude<ModalType, null>) => {
    if (!can(m === 'transfer' ? 'accounting.treasury.transfer' : 'accounts.manage')) return;
    if (loadedScope !== scopeKey || overviewError || submitting.current) return;
    setDialogScope(scopeKey); setOutcomeUnconfirmed(false);
    setForm({ from_account_id: '', to_account_id: '', account_id: '', amount: '', notes: '' });
    setModal(m);
  };

  const submit = async () => {
    if (!modal || !can(modal === 'transfer' ? 'accounting.treasury.transfer' : 'accounts.manage')) return;
    if (!effectiveBranchFilter || dialogScope !== scopeKey || loadedScope !== scopeKey || submitting.current || outcomeUnconfirmed) return;
    const amount = Number(form.amount);
    if (!Number.isFinite(amount) || amount <= 0) { show(t('required'), 'error'); return; }
    if (modal === 'transfer' && (!form.from_account_id || !form.to_account_id)) { show(t('required'), 'error'); return; }
    if (modal === 'transfer' && form.from_account_id === form.to_account_id) { show(isAr ? 'اختر حسابين مختلفين للتحويل.' : 'Choose two different accounts.', 'error'); return; }
    if (modal !== 'transfer' && !form.account_id) { show(t('required'), 'error'); return; }
    const branchId = effectiveBranchFilter;
    const source = accounts.find((account) => account.id === (modal === 'transfer' ? form.from_account_id : form.account_id));
    const isCurrent = capture();
    submitting.current = true; setSaving(true);
    try {
      const result = modal === 'transfer'
        ? await api.accounting.processTreasuryTransferV2({ p_from_account_id: form.from_account_id, p_to_account_id: form.to_account_id, p_amount: amount, p_notes: form.notes || null })
        : modal === 'deposit'
          ? await api.accounting.processTreasuryDeposit({ p_branch_id: branchId, p_account_id: form.account_id, p_amount: amount, p_notes: form.notes || null })
          : await api.accounting.processTreasuryWithdrawal({ p_branch_id: branchId, p_account_id: form.account_id, p_amount: amount, p_notes: form.notes || null });
      if (result.error || !result.data) throw result.error || new Error('FINANCE_RESULT_UNCONFIRMED');
      const data = result.data as FinanceResult;
      // Transfer RPC owns its audit; deposit/withdrawal still need a branch-attributed UI audit.
      if (data.success && modal !== 'transfer') await logAudit('create', 'treasury_transactions', undefined, { type: modal, amount, reference: data.reference_number }, source?.branch_id || branchId);
      if (!isCurrent()) return;
      if (!data.success) {
        show(financeRejectionMessage(data, currency, lang), 'error', { source: data, branchId });
        if (data.error === 'INSUFFICIENT_TREASURY_BALANCE') void loadOverview(true);
        return;
      }
      show(`${formatCurrency(amount, currency, lang)} (${data.reference_number || ''})`, 'success');
      setModal(null); void loadOverview(); reloadTx();
    } catch (error) {
      if (isCurrent()) { setOutcomeUnconfirmed(true); reloadTx(); show(userFacingErrorMessage('FINANCE_RESULT_UNCONFIRMED', lang), 'error', { source: error, branchId }); }
    } finally { submitting.current = false; setSaving(false); }
  };

  const localAccounts = accounts.filter(
    (a) => a.scope === 'branch' && a.branch_id === effectiveBranchFilter,
  );
  const accountLabel = (a: TreasurySource) => {
    if (a.scope === 'organization') {
      const type = a.account_type === 'cash' ? (isAr ? 'نقدي' : 'Cash') : (isAr ? 'بنك' : 'Bank');
      return `${isAr ? 'الخزنة الرئيسية' : 'Main Treasury'} - ${type}${a.account_name ? ` - ${a.account_name}` : ''}`;
    }
    return `${a.branch_name || ''} - ${a.account_name}`.replace(/^ - /, '');
  };
  // The account header and picker intentionally share the same scoped, authorized load.
  // Do not present a missing or malformed value as zero or imply it is a physical count.
  const accountMoney = (value: number | null | undefined) => typeof value === 'number' && Number.isFinite(value)
    ? formatFinancialCurrency(value, currency, lang) : (isAr ? 'غير متاح' : 'Unavailable');
  const accountTone = (value: number) => typeof value === 'number' && Number.isFinite(value) && value < 0 ? 'text-ui-danger' : 'text-ui-text';
  const closureSubtotals = useMemo(() => [
    { key:'net_sales', kind:'close', ar:'صافي المبيعات', en:'Net sales' },
    { key:'cash_purchases', kind:'close', ar:'المشتريات النقدية', en:'Cash purchases' },
    { key:'cash_expenses', kind:'close', ar:'المصروفات النقدية', en:'Cash expenses' },
    { key:'cash_after_outflows', kind:'close', ar:'صافي الكاش', en:'Net cash' },
    { key:'card', kind:'close', ar:'صافي الفيزا', en:'Net card' },
    { key:'cash_effect', kind:'transfer', ar:'أثر التحويلات النقدية (+/−)', en:'Cash transfer effects (+/−)' },
    { key:'bank_effect', kind:'transfer', ar:'أثر التحويلات البنكية (+/−)', en:'Bank transfer effects (+/−)' },
  ].map(item => ({...item, value:sumRetrievedClosingAmounts(dayCloses,item.kind as TreasuryDayCloseRow['kind'],item.key as ClosingAmountField)})), [dayCloses]);
  const loadedCashNet = closureSubtotals.find(item=>item.key==='cash_after_outflows')?.value ?? null;
  const loadedCashTransfers = dayCloses.some(row=>row.kind==='transfer') ? closureSubtotals.find(item=>item.key==='cash_effect')?.value ?? null : 0;
  const loadedCashMovement = loadedCashNet!==null && loadedCashTransfers!==null && Number.isSafeInteger(Math.round(loadedCashNet*100)+Math.round(loadedCashTransfers*100))
    ? (Math.round(loadedCashNet*100)+Math.round(loadedCashTransfers*100))/100 : null;
  // The additive API calculates these before its row limit. Never substitute
  // a retrieved subtotal for an unavailable full-source category.
  const hasAllCategoryTotals = totals !== null && Object.prototype.hasOwnProperty.call(totals,'cash_sales');
  const allCategoryValues = hasAllCategoryTotals && totals ? [
    {key:'gross_sales', ar:'إجمالي المبيعات', en:'Gross sales', value:totals.gross_sales},
    {key:'net_sales', ar:'صافي المبيعات', en:'Net sales', value:totals.net_sales},
    {key:'cash_sales', ar:'الكاش المحصل', en:'Cash collected', value:totals.cash_sales},
    {key:'card', ar:'الفيزا', en:'Card', value:totals.card},
    {key:'expenses', ar:'إجمالي المصروفات', en:'Total expenses', value:totals.expenses},
    {key:'cash_expenses', ar:'المصروفات النقدية', en:'Cash expenses', value:totals.cash_expenses},
    {key:'cash_purchases', ar:'المشتريات النقدية', en:'Cash purchases', value:totals.cash_purchases},
    {key:'cash_after_outflows', ar:'صافي كاش الإقفالات', en:'Saved net closing cash', value:totals.cash_after_outflows},
    {key:'cash_transfer_effect', ar:'صافي التحويلات النقدية', en:'Net cash transfers', value:totals.cash_transfer_effect},
    {key:'bank_transfer_effect', ar:'صافي التحويلات البنكية', en:'Net bank transfers', value:totals.bank_transfer_effect},
    {key:'cash', ar:'صافي حركة الكاش (الإقفالات والتحويلات)', en:'Net cash movement (closes and transfers)', value:totals.cash},
  ] : [];
  const categoryMoney = (value:number|null|undefined) => typeof value==='number'&&Number.isFinite(value) ? accountMoney(value) : '—';
  const statementPanel = <TreasuryAccountMovementStatement key={JSON.stringify([scopeKey,treasuryView])} accounts={accounts} branch={effectiveBranchFilter} view={treasuryView} currency={currency} lang={lang} minIso={history.minIso} initiallyOpen={treasuryView==='branch'} />;
  const earliestRetrieved = dayCloses[dayCloses.length-1];
  const latestRetrieved = dayCloses[0];
  const branchCashRows = localAccounts.filter(account => account.account_type === 'cash');
  const recordedBranchCash = branchCashRows.length===1 ? branchCashRows[0].balance : null;
  const reportedClosingCash = totals?.count && typeof totals.cash==='number' && Number.isFinite(totals.cash) ? totals.cash : null;
  const cashSourceDifference = typeof recordedBranchCash==='number' && Number.isFinite(recordedBranchCash) && reportedClosingCash!==null
    && Number.isSafeInteger(Math.round(recordedBranchCash*100)-Math.round(reportedClosingCash*100))
    ? (Math.round(recordedBranchCash*100)-Math.round(reportedClosingCash*100))/100 : null;

  const balanceColumns: Column<TreasurySource>[] = [
    { key: 'account_name', header: t('accountName'), render: (b) => <span className="font-medium text-ui-text">{b.account_name}</span> },
    { key: 'account_type', header: t('accountType'), render: (b) => <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${b.account_type === 'cash' ? 'bg-ui-warning-soft text-ui-warning' : 'bg-ui-info-soft text-ui-info dark:text-ui-info'}`}>{b.account_type === 'cash' ? t('cash') : t('bank')}</span> },
    { key: 'account_number', header: t('accountCode'), render: (b) => <span className="font-mono text-xs">{b.code || '-'}</span> },
    { key: 'opening_balance', header: t('openingBalance'), render: (b) => accountMoney(b.opening_balance) },
    { key: 'balance', header: t('balance'), render: (b) => <span className={`font-semibold ${accountTone(b.balance)}`}>{accountMoney(b.balance)}</span> },
  ];

  const movementActors = useMovementActors('treasury_transactions', transactions);
  const txColumns: Column<TreasuryTransaction>[] = [
    movementActors.column('created_by', lang === 'ar' ? 'منفذ الحركة' : 'Performed by', lang === 'ar'),
    { key: 'created_at', header: t('date'), render: (tx) => formatDateTime(tx.created_at, lang) },
    { key: 'transaction_type', header: t('referenceType'), render: (tx) => (
      <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${tx.transaction_type === 'deposit' ? 'bg-ui-success-soft text-ui-success dark:text-ui-success' : tx.transaction_type === 'withdrawal' ? 'bg-ui-danger-soft text-ui-danger dark:text-ui-danger' : 'bg-ui-info-soft text-ui-info dark:text-ui-info'}`}>
        {{ transfer: t('transfer'), deposit: t('deposit'), withdrawal: t('withdrawal') }[tx.transaction_type]}
      </span>
    ) },
    { key: 'reference_number', header: t('entryNumber'), render: (tx) => <span className="font-mono text-xs">{tx.reference_number || '-'}</span> },
    { key: 'notes', header: isAr ? 'البيان' : 'Details', render: (tx) => <span className="text-sm text-ui-muted">{tx.notes || '-'}</span> },
    { key: 'from', header: t('fromAccount'), render: (tx) => tx.from_account?.account_name || '-' },
    { key: 'to', header: t('toAccount'), render: (tx) => tx.to_account?.account_name || '-' },
    { key: 'amount', header: t('amount'), render: (tx) => <span className="font-semibold text-ui-text">{formatCurrency(tx.amount, currency, lang)}</span> },
  ];
  const closeMoney = (amount: number | null) => amount === null || !Number.isFinite(amount)
    ? (isAr ? 'غير متاح' : 'Unavailable')
    : hasAllCategoryTotals ? accountMoney(amount) : formatCurrency(amount, currency, lang);
  const unverifiedLabel = isAr ? 'غير مؤكد' : 'Unverified';
  const unavailableLabel = isAr ? 'غير متاح' : 'Unavailable';
  // Keep speculative amounts out of the ordinary view AND the filter/export values.
  // An explicit reconciliation-detail action reveals the original calculation only.
  const reviewedValue = (amount: number | null, requiresReview?: boolean, requiresCloseWindowReview?: boolean) =>
    safeTreasuryCalculatedValue(amount,requiresReview,requiresCloseWindowReview,unverifiedLabel,unavailableLabel);
  const reviewedBalance = (amount: number | null, requiresReview?: boolean, requiresCloseWindowReview?: boolean) => (requiresReview || requiresCloseWindowReview) ? (
    showReconciliationDetails ? <span className="block text-xs text-ui-muted">{amount !== null && Number.isFinite(amount) ? <>{isAr ? 'ناتج الحساب غير المؤكد' : 'Unverified calculated result'}: {closeMoney(amount)}</> : unavailableLabel}</span>
      : <span className="text-ui-muted" aria-label={unverifiedLabel} title={unverifiedLabel}>—</span>
  ) : closeMoney(amount);
  const hasReconciliationIssue = !!(totals?.cash_review_count || totals?.bank_review_count || totals?.close_window_review_count)
    || dayCloses.some(row => row.cash_before_review || row.cash_after_review || row.bank_after_review || row.cash_review_required || row.bank_review_required || row.close_window_review_reason || row.close_window_before_review || row.close_window_after_review);
  const sourceLabel = (scope: string | null, type: string | null) => {
    if (!scope) return isAr ? 'خارج الخزائن' : 'Outside treasury';
    const location = scope === 'main' ? (isAr ? 'الرئيسية' : 'Main') : scope === 'branch' ? (isAr ? 'الفرع' : 'Branch') : (isAr ? 'فرع آخر' : 'Another branch');
    const method = type === 'bank' ? (isAr ? 'بنك' : 'Bank') : type === 'cash' ? (isAr ? 'كاش' : 'Cash') : (isAr ? 'غير محدد' : 'Unknown');
    return `${location} (${method})`;
  };
  const closeOnly = (row: TreasuryDayCloseRow, key: 'net_sales' | 'gross_sales' | 'cash_sales' | 'expenses' | 'cash_purchases' | 'cash_expenses' | 'cash_after_outflows' | 'card') => row.kind === 'close' ? closeMoney(row[key] ?? null) : '—';
  const closeValue = (row: TreasuryDayCloseRow, key: 'net_sales' | 'gross_sales' | 'cash_sales' | 'expenses' | 'cash_purchases' | 'cash_expenses' | 'cash_after_outflows' | 'card') =>
    row.kind === 'close' ? reviewedValue(row[key] ?? null) : '—';
  const dailyColumns: Column<TreasuryDayCloseRow>[] = [
    { key: 'business_date', mobilePriority: true, header: isAr ? 'التاريخ' : 'Date', render: (row) => <span className="font-semibold text-ui-text">{row.business_date}</span> },
    { key: 'kind', mobilePriority: true, header: isAr ? 'الحركة' : 'Movement', render: (row) => row.kind === 'close' ? <div>
      <div>{isAr ? 'إغلاق اليوم' : 'Day close'}</div>
      {showReconciliationDetails && row.close_window_review_reason && <div className="text-xs text-ui-muted">
        {row.close_window_review_reason === 'FINALIZED_BEFORE_WINDOW_START'
          ? (isAr ? 'الإغلاق محفوظ قبل بداية الفترة المسجلة' : 'Close saved before its recorded window started')
          : (isAr ? 'الفترة المحفوظة تسبق تاريخ الإغلاق' : 'Recorded window precedes the business date')}
      </div>}
    </div> : <div className="min-w-40">
      <div className="font-semibold">{isAr ? 'تحويل' : 'Transfer'} {closeMoney(row.transfer_amount)}</div>
      <div className="text-xs text-ui-muted">{sourceLabel(row.from_scope,row.from_type)} {isAr ? '←' : '→'} {sourceLabel(row.to_scope,row.to_type)}</div>
      <div className="text-xs text-ui-muted">{formatDateTime(row.closed_at,lang)} {row.reference_number || ''}</div>
      {row.prior_period && <div className="text-xs font-semibold text-ui-info">{isAr ? 'ترحيل فترة سابقة؛ لا يؤثر على رصيد القفلات' : 'Prior period handover; excluded from closing balance'} {row.period_start} – {row.period_end}</div>}
      {(showReconciliationDetails || row.effect_verified) && row.cash_effect != null && row.cash_effect !== 0 && <div className="text-xs text-ui-muted">{isAr ? 'أثر الكاش' : 'Cash effect'}: {closeMoney(row.cash_effect)}</div>}
      {(showReconciliationDetails || row.effect_verified) && row.bank_effect != null && row.bank_effect !== 0 && <div className="text-xs text-ui-muted">{isAr ? 'أثر البنك' : 'Bank effect'}: {closeMoney(row.bank_effect)}</div>}
      {showReconciliationDetails && (row.cash_review_required || row.bank_review_required) && <div className="text-xs text-ui-muted">{isAr ? 'التحويل أكبر من رصيد القفلات؛ يلزم تحديد الفترة' : 'Transfer exceeds recorded balance; check its period'}</div>}
      {row.date_source === 'configured' && <div className="text-xs text-ui-muted">{isAr ? 'حسب إعدادات اليوم' : 'By day settings'}</div>}
    </div> },
    { key: 'cash_after_outflows', mobilePriority: true, header: isAr ? 'صافي الكاش' : 'Net cash', filterValue: row => closeValue(row,'cash_after_outflows'), exportValue: row => closeValue(row,'cash_after_outflows'), render: (row) => <b>{closeOnly(row,'cash_after_outflows')}</b> },
    { key: 'card', mobilePriority: true, header: isAr ? 'صافي الفيزا' : 'Net card', filterValue: row => closeValue(row,'card'), exportValue: row => closeValue(row,'card'), render: (row) => <b>{closeOnly(row,'card')}</b> },
    { key: 'report', mobilePriority: true, header: isAr ? 'التقرير' : 'Report', render: (row) => row.kind === 'close' ? (
      <Button size="sm" variant="outline" onClick={() => { void openDayCloseDetail(row); }}>
        <FileText className="h-4 w-4" /> {isAr ? 'تقرير' : 'Report'}
      </Button>
    ) : '—' },
    { key: 'cash_opening', header: isAr ? 'رصيد أول (كاش)' : 'Opening cash', filterValue: row => reviewedValue(row.cash_opening,row.cash_before_review,row.close_window_before_review), exportValue: row => reviewedValue(row.cash_opening,row.cash_before_review,row.close_window_before_review), render: (row) => reviewedBalance(row.cash_opening,row.cash_before_review,row.close_window_before_review) },
    ...(hasAllCategoryTotals ? [
      { key: 'cash_sales', header: isAr ? 'الكاش المحصل' : 'Cash collected', filterValue: (row:TreasuryDayCloseRow) => closeValue(row,'cash_sales'), exportValue: (row:TreasuryDayCloseRow) => closeValue(row,'cash_sales'), render: (row:TreasuryDayCloseRow) => row.kind==='close'?categoryMoney(row.cash_sales):'—' },
      { key: 'gross_sales', header: isAr ? 'إجمالي المبيعات' : 'Gross sales', filterValue: (row:TreasuryDayCloseRow) => closeValue(row,'gross_sales'), exportValue: (row:TreasuryDayCloseRow) => closeValue(row,'gross_sales'), render: (row:TreasuryDayCloseRow) => row.kind==='close'?categoryMoney(row.gross_sales):'—' },
      { key: 'expenses', header: isAr ? 'إجمالي المصروفات' : 'Total expenses', filterValue: (row:TreasuryDayCloseRow) => closeValue(row,'expenses'), exportValue: (row:TreasuryDayCloseRow) => closeValue(row,'expenses'), render: (row:TreasuryDayCloseRow) => row.kind==='close'?categoryMoney(row.expenses):'—' },
    ] : []),
    { key: 'net_sales', header: isAr ? 'صافي المبيعات' : 'Net sales', filterValue: row => closeValue(row,'net_sales'), exportValue: row => closeValue(row,'net_sales'), render: (row) => closeOnly(row,'net_sales') },
    { key: 'cash_purchases', header: isAr ? 'المشتريات النقدية' : 'Cash purchases', filterValue: row => closeValue(row,'cash_purchases'), exportValue: row => closeValue(row,'cash_purchases'), render: (row) => closeOnly(row,'cash_purchases') },
    { key: 'cash_expenses', header: isAr ? 'المصروفات النقدية' : 'Cash expenses', filterValue: row => closeValue(row,'cash_expenses'), exportValue: row => closeValue(row,'cash_expenses'), render: (row) => closeOnly(row,'cash_expenses') },
    { key: 'cash_closing', header: isAr ? 'رصيد آخر (كاش)' : 'Closing cash', filterValue: row => reviewedValue(row.cash_closing,row.cash_after_review,row.close_window_after_review), exportValue: row => reviewedValue(row.cash_closing,row.cash_after_review,row.close_window_after_review), render: (row) => <b>{reviewedBalance(row.cash_closing,row.cash_after_review,row.close_window_after_review)}</b> },
    { key: 'bank_closing', header: isAr ? 'فيزا + حركات البنك' : 'Card + bank movements', filterValue: row => reviewedValue(row.bank_closing,row.bank_after_review,row.close_window_after_review), exportValue: row => reviewedValue(row.bank_closing,row.bank_after_review,row.close_window_after_review), render: (row) => <b>{reviewedBalance(row.bank_closing,row.bank_after_review,row.close_window_after_review)}</b> },
  ];

  // The primary table is the recorded closing-based movement statement.
  // Separate posted account movements must not be deducted again from saved net cash.
  const cashDirection = (row:TreasuryDayCloseRow, incoming:boolean): number|null => {
    if (row.kind === 'transfer' && row.prior_period) return 0;
    const effect = row.kind === 'close' ? row.cash_after_outflows : row.effect_verified === false ? null : row.cash_effect;
    if (typeof effect !== 'number' || !Number.isFinite(effect) || !Number.isSafeInteger(Math.round(effect*100))) return null;
    return incoming ? Math.max(0,effect) : Math.max(0,-effect);
  };
  const directionTotal = (incoming:boolean):number|null => {
    if (!dayCloses.length) return null;
    let cents=0;
    for(const row of dayCloses) {
      const amount=cashDirection(row,incoming);
      if(amount===null)return null;
      cents+=Math.round(amount*100);
      if(!Number.isSafeInteger(cents))return null;
    }
    return cents/100;
  };
  const directionColumn = (incoming:boolean):Column<TreasuryDayCloseRow> => ({
    key:incoming?'cash_in':'cash_out',
    mobilePriority:true,
    header:incoming?(isAr?'وارد':'In'):(isAr?'صادر':'Out'),
    filterValue:row=>cashDirection(row,incoming)??unavailableLabel,
    exportValue:row=>cashDirection(row,incoming)??unavailableLabel,
    render:row=>{const value=cashDirection(row,incoming);return value===null?'—':closeMoney(value);},
  });
  const primaryColumns:Column<TreasuryDayCloseRow>[]=[
    ...dailyColumns.filter(col=>col.key==='business_date'||col.key==='kind'||col.key==='cash_opening'),
    directionColumn(true),directionColumn(false),
    ...dailyColumns.filter(col=>col.key==='cash_closing'||col.key==='report').sort((a,b)=>a.key==='report'?1:b.key==='report'?-1:0),
  ];
  const defaultDailyColumns=showReconciliationDetails?dailyColumns:primaryColumns;

  return (
    <DesignSurface testId="treasury-page">
      <DesignPageHeader
        title={t('treasury')}
        subtitle={t('treasuryTransactions')}
        actions={(can('accounts.manage') || can('accounting.treasury.transfer')) && (
          <div className="flex flex-wrap gap-2">
            {can('accounts.manage') && (
              <>
                <Button size="sm" onClick={() => openModal('deposit')}><PiggyBank className="w-4 h-4" /> {t('deposit')}</Button>
                <Button size="sm" variant="warning" onClick={() => openModal('withdrawal')}><HandCoins className="w-4 h-4" /> {t('withdrawal')}</Button>
              </>
            )}
            {can('accounting.treasury.transfer') && (
              <Button size="sm" variant="outline" onClick={() => openModal('transfer')}><ArrowLeftRight className="w-4 h-4" /> {t('transfer')}</Button>
            )}
          </div>
        )}
      />

      {overviewError && <p role="alert" className="text-ui-danger">{overviewError}<Button onClick={() => void loadOverview()}>{t('refresh')}</Button></p>}
      {isAdminRole(user?.role) && branches.length > 0 && (
        <DesignPanel testId="treasury-branch-panel" className="ui-accent-finance">
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-sm font-medium text-ui-muted">{t('filterByBranch')}</label>
            <select value={adminBranchFilter} onChange={(e) => setAdminBranchFilter(e.target.value)}
              className="min-w-0 flex-1 sm:flex-none px-3 py-2 rounded-lg text-sm border border-ui-border bg-ui-surface text-ui-text">
              <option value="" disabled>{t('filterByBranch')}</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{isAr ? b.name : (b.name_en || b.name)}</option>)}
            </select>
          </div>
        </DesignPanel>
      )}

      <DesignPanel testId="treasury-scope-switch-panel" className="ui-accent-finance">
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant={treasuryView === 'branch' ? 'primary' : 'outline'} onClick={() => setTreasuryView('branch')}>
            <Wallet className="h-4 w-4" /> {isAr ? 'خزنة الفرع' : 'Branch Treasury'}
          </Button>
          <Button size="sm" variant={treasuryView === 'main' ? 'primary' : 'outline'} onClick={() => setTreasuryView('main')}>
            <PiggyBank className="h-4 w-4" /> {isAr ? 'الخزنة الرئيسية' : 'Main Treasury'}
          </Button>
        </div>
      </DesignPanel>

      {treasuryView === 'branch' ? (
        <>
        <DesignPanel title={isAr ? 'رصيد الحساب المسجل / المستخدم للتحويل' : 'Recorded account balance / used for transfers'} testId="treasury-recorded-branch-balances" className="ui-accent-finance">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-ui-muted">{isAr ? 'نفس رصيد الحساب الظاهر في نافذة التحويل عند آخر تحميل، وليس رصيدًا فعليًا معدودًا أو ناتج الإقفالات.' : 'Same account balance shown in the transfer picker at last load, not physical cash or a closing-derived amount.'}</p>
            <Button size="sm" variant="outline" disabled={loading || !effectiveBranchFilter} onClick={() => void loadOverview(true)}>{isAr ? 'تحديث الرصيد' : 'Refresh recorded balance'}</Button>
          </div>
          {!effectiveBranchFilter ? <p role="status" className="mt-2 text-sm text-ui-muted">{isAr ? 'اختر فرعًا لعرض الأرصدة.' : 'Select a branch to see balances.'}</p>
            : loading || loadedScope !== scopeKey ? <p role="status" className="mt-2 text-sm text-ui-muted">{overviewError ? (isAr ? 'الرصيد المسجل غير متاح؛ أعد التحميل.' : 'Recorded balance unavailable; refresh to retry.') : (isAr ? 'جارٍ تحميل الرصيد المسجل…' : 'Loading recorded balance…')}</p>
            : <div className="mt-2 grid gap-3 sm:grid-cols-2">
              {(['cash','bank'] as const).map(type => {
                const rows = localAccounts.filter(account => account.account_type === type);
                return <div key={type} className="rounded border border-ui-border p-3" data-testid={`treasury-recorded-${type}`}>
                  <p className="text-sm font-medium text-ui-muted">{type === 'cash' ? (isAr ? 'نقدي الفرع' : 'Branch cash') : (isAr ? 'بنك الفرع' : 'Branch bank')}</p>
                  {rows.length ? rows.map(account => <div key={account.id} className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-sm">{account.account_name}</span>
                    <b className={`tabular-nums ${accountTone(account.balance)}`}>{accountMoney(account.balance)}</b>
                  </div>) : <p className="text-sm text-ui-muted">{isAr ? 'غير متاح' : 'Unavailable'}</p>}
                </div>;
              })}
            </div>}
        </DesignPanel>
        <DesignPanel title={isAr ? 'كشف حساب خزينة الفرع' : 'Branch treasury statement'} testId="treasury-day-close-reconciliation-panel">
          {periodBoundary && effectiveBranchFilter ? <FiscalTreasuryPeriodReview key={JSON.stringify([scopeKey,periodBoundary.through,periodBoundary.nextStart])}
            branch={effectiveBranchFilter} through={periodBoundary.through} nextStart={periodBoundary.nextStart} ar={isAr}
            owner={user?.role==='owner'&&user.is_active===true&&can('history.unlimited')&&can('accounts.view')&&can('reports.financial')&&can('accounting.reconciliation.manage')&&can('accounting.treasury.transfer')}
            onOpenRecord={row=>{if(row.kind==='close')void openDayCloseDetail({kind:row.kind,daily_close_id:row.daily_close_id,business_date:row.business_date,cash_after_outflows:row.cash,card:row.card,fiscal_source:row.fiscal_source});}}/> : <>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-ui-muted">{isAr?'صافي الإقفالات والتحويلات النقدية المسجلة؛ الفيزا والبنك منفصلان.':'Recorded net closings and cash transfers; card and bank are separate.'}</p>
            <Button size="sm" variant="outline" aria-expanded={showPostedMovements} onClick={()=>setShowPostedMovements(value=>!value)}>{showPostedMovements?(isAr?'العودة إلى كشف الإقفالات':'Back to closing statement'):(isAr?'عرض الحركات المسجلة':'Show posted movements')}</Button>
          </div>
          {hasAllCategoryTotals && totals && totals.count > 0 && <div className="mb-3 rounded-lg border border-ui-border p-3 text-sm" data-testid="treasury-all-source-category-totals">
            <p className="font-medium">{isAr?'إجماليات الإقفالات والتحويلات المسجلة':'All recorded closing and transfer totals'} · {totals.first_day} – {totals.last_day}</p>
            <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="treasury-four-summary-cards">
              {allCategoryValues.filter(item=>['cash_sales','cash_after_outflows','card','cash'].includes(item.key)).map(item=><div key={item.key} data-testid={`treasury-all-total-${item.key}`} className="rounded border border-ui-border bg-ui-page-alt p-3"><dt className="text-xs text-ui-muted">{isAr?item.ar:item.en}</dt><dd className="mt-1 font-bold tabular-nums">{categoryMoney(item.value)}</dd></div>)}
            </dl>
            <dl className="mt-3 divide-y divide-ui-border rounded border border-ui-border" data-testid="treasury-saved-line-items">
              {allCategoryValues.filter(item=>!['cash_sales','cash_after_outflows','card','cash'].includes(item.key)).map(item=><div key={item.key} data-testid={`treasury-all-total-${item.key}`} className="grid grid-cols-2 gap-3 p-2"><dt className="text-ui-muted">{isAr?item.ar:item.en}</dt><dd className="text-end font-semibold tabular-nums">{categoryMoney(item.value)}</dd></div>)}
            </dl>
            <p className="mt-2 text-xs text-ui-muted">{isAr?'السدادات والسحب والإيداع في الحركات المسجلة. — بند غير محفوظ بالكامل؛ صافي كاش الإقفال لا تخصم منه المصروفات والمشتريات مرتين.':'Payments, withdrawals and deposits are in posted movements. — means source incomplete; saved net closing cash already includes expenses and purchases.'}</p>
            {cashSourceDifference !== null && <p className="mt-2 text-ui-muted" data-testid="treasury-cash-source-difference">{isAr?'فرق حسابي للمطابقة (ليس رصيد افتتاحي أو تسوية)':'Arithmetic reconciliation difference (not an opening or adjustment)'}: {accountMoney(cashSourceDifference)}</p>}
          </div>}
          {!hasAllCategoryTotals && dayCloses.length > 0 && <div className="mb-3 rounded-lg border border-ui-border p-3 text-sm" data-testid="treasury-loaded-column-totals">
            <p className="font-medium">{isAr ? 'إجماليات السجلات المسترجعة (قبل فلاتر الجدول)' : 'Retrieved row subtotals (before table filters)'}</p>
            <p className="text-xs text-ui-muted">{dayCloses.length}{totals ? ` / ${totals.count+totals.movement_count}` : ''} · {isAr ? 'هذه مجاميع الحقول المسجلة فقط؛ لا تعني مطابقة الرصيد الفعلي. رصيد أول وآخر هما أول وآخر قيمة وليسا مجموعًا.' : 'Recorded field sums only, not a reconciled physical balance. Opening and closing are first and last values, never sums.'}</p>
            <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div><dt className="text-xs text-ui-muted">{isAr?'إجمالي الكاش المحصل قبل المصروفات والمشتريات':'Gross cash collected before outflows'}</dt><dd>{isAr?'غير متاح كحقل مستقل في هذه القراءة':'Unavailable as a separate field in this read'}</dd></div>
              {closureSubtotals.map(item => <div key={item.key} data-testid={`treasury-subtotal-${item.key}`}><dt className="text-xs text-ui-muted">{isAr?item.ar:item.en}</dt><dd className="font-semibold">{accountMoney(item.value)}</dd></div>)}
              <div><dt className="text-xs text-ui-muted">{isAr?'السدادات (بند مستقل)':'Payments / settlements (separate field)'}</dt><dd>{isAr?'غير متاح كحقل مستقل في هذه القراءة':'Unavailable as a separate field in this read'}</dd></div>
              <div data-testid="treasury-subtotal-net-cash-movement"><dt className="text-xs text-ui-muted">{isAr?'صافي حركة الكاش (القفلات + أثر التحويلات فقط)':'Net cash movement (closings + transfer effects only)'}</dt><dd className="font-semibold">{accountMoney(loadedCashMovement)}</dd></div>
              <div><dt className="text-xs text-ui-muted">{isAr?'رصيد أول سجل مسترجع (حساب كاش)':'First retrieved calculated opening cash'}</dt><dd>{earliestRetrieved ? (earliestRetrieved.cash_before_review || earliestRetrieved.close_window_before_review ? reviewedBalance(earliestRetrieved.cash_opening,earliestRetrieved.cash_before_review,earliestRetrieved.close_window_before_review) : accountMoney(earliestRetrieved.cash_opening)) : unavailableLabel}</dd></div>
              <div><dt className="text-xs text-ui-muted">{isAr?'رصيد آخر سجل مسترجع (حساب كاش)':'Last retrieved calculated closing cash'}</dt><dd>{latestRetrieved ? (latestRetrieved.cash_after_review || latestRetrieved.close_window_after_review ? reviewedBalance(latestRetrieved.cash_closing,latestRetrieved.cash_after_review,latestRetrieved.close_window_after_review) : accountMoney(latestRetrieved.cash_closing)) : unavailableLabel}</dd></div>
            </dl>
            {cashSourceDifference !== null && <p className="mt-2 text-ui-muted" data-testid="treasury-cash-source-difference">{isAr?'فرق حسابي للمطابقة (الحساب المسجل ناقص تجميع الإقفالات والتحويلات، ليس رصيد افتتاحي أو تسوية)':'Arithmetic reconciliation difference (recorded account minus all-source closings and transfers; not an opening or adjustment)'}: {accountMoney(cashSourceDifference)}</p>}
          </div>}
          {hasReconciliationIssue && <div className="mb-3 rounded-lg border border-ui-border bg-ui-page-alt p-3 text-sm">
            <p role="status" className="text-ui-text">{isAr ? 'إقفالات قديمة تحتاج مطابقة؛ أرقام الإقفالات والتحويلات الأصلية محفوظة، والحساب التاريخي ليس رصيدًا فعليًا.' : 'Old closings need reconciliation. Original amounts and transfers are unchanged; the historical calculation is not actual cash.'}</p>
            <Button size="sm" variant="outline" aria-expanded={showReconciliationDetails} onClick={() => setShowReconciliationDetails(value => !value)}>
              {showReconciliationDetails ? (isAr ? 'إخفاء تفاصيل المطابقة' : 'Hide reconciliation details') : (isAr ? 'عرض تفاصيل المطابقة' : 'Show reconciliation details')}
            </Button>
          </div>}
          {totals && totals.count > 0 && (!hasAllCategoryTotals || showReconciliationDetails) && <div className="mb-3 flex flex-wrap gap-4 text-sm">
            <span>{isAr ? 'رصيد الكاش من القفلات والتحويلات' : 'Cash after closings and transfers'}: <b>{reviewedBalance(totals.cash,!!totals.cash_review_count,!!totals.close_window_review_count)}</b></span>
            <span>{isAr ? 'إجمالي الفيزا من القفلات' : 'Cumulative closing card'}: <b>{reviewedBalance(totals.card,false,!!totals.close_window_review_count)}</b></span>
            <span>{isAr ? 'صافي الفيزا وحركات البنك' : 'Card and bank movements'}: <b>{reviewedBalance(totals.bank,!!totals.bank_review_count,!!totals.close_window_review_count)}</b></span>
            <span className="text-ui-muted">{totals.first_day} – {totals.last_day} ({totals.count} + {totals.movement_count})</span>
          </div>}
          {showPostedMovements ? statementPanel : <>
            <DataTable columns={defaultDailyColumns} data={dayCloses} loading={dayLoading} error={dayError} emptyMessage={isAr ? 'لا توجد إغلاقات نهائية' : 'No final closings'} />
            <div className="mt-2 flex flex-wrap gap-4 text-sm" data-testid="treasury-retrieved-direction-totals">
              <span>{isAr?'إجمالي السجلات المسترجعة (قبل الفلاتر)':'Retrieved movement totals (before filters)'}:</span>
              <span>{isAr?'وارد':'In'}: <b>{categoryMoney(directionTotal(true))}</b></span>
              <span>{isAr?'صادر':'Out'}: <b>{categoryMoney(directionTotal(false))}</b></span>
            </div>
          </>}
          </>}
        </DesignPanel>
        </>
      ) : (
        <>
          <DesignPanel title={isAr ? 'رصيد حساب الخزنة الرئيسية المسجل' : 'Recorded main treasury account balance'} testId="treasury-balances-panel">
            <p className="mb-2 text-sm text-ui-muted">{isAr ? 'نفس الأرصدة المسجلة المستخدمة للتحويل عند آخر تحميل، وليست جردًا فعليًا.' : 'Same recorded balances used for transfers at last load, not a physical count.'}</p>
            <Button size="sm" variant="outline" disabled={loading || !effectiveBranchFilter} onClick={() => void loadOverview(true)}>{isAr ? 'تحديث الرصيد' : 'Refresh recorded balance'}</Button>
            <DataTable columns={balanceColumns} data={mainTreasuryAccounts} loading={loading || (!!effectiveBranchFilter && loadedScope !== scopeKey && !overviewError)} error={overviewError} emptyMessage={t('noData')} />
          </DesignPanel>
          {periodBoundary?<p role="status" className="rounded border border-ui-border p-3">{isAr?'حركة الخزنة الرئيسية بين الفترات غير مرتبطة بمصدر الإغلاق بعد.':'Main treasury period movements are not yet bound to the closing source.'}</p>:<>
          {statementPanel}
          <DesignPanel title={isAr ? 'حركة الخزنة الرئيسية' : 'Main Treasury Movements'} testId="treasury-transactions-panel">
            <DataTable columns={txColumns} data={transactions} loading={txLoading} error={txError} emptyMessage={t('noData')} />
            <DesignPagination loaded={transactions.length} total={txTotal} hasMore={txHasMore} loadingMore={loadingMoreTx} onLoadMore={loadMoreTx} />
          </DesignPanel>
          </>}
        </>
      )}

      <Modal open={can('accounting.treasury.transfer') && modal === 'transfer' && dialogScope === scopeKey} onClose={() => setModal(null)} title={t('transfer')}>
        <div className="space-y-4">
          {outcomeUnconfirmed && <p role="alert" className="text-ui-danger">{userFacingErrorMessage('FINANCE_RESULT_UNCONFIRMED', lang)}</p>}
          {overviewError && <p role="alert" className="text-ui-danger">{overviewError}</p>}
          <p className="text-xs text-ui-muted">{isAr ? 'الرصيد المعروض وقت آخر تحميل. يُراجع الخادم الرصيد عند التنفيذ.' : 'Balance at last load. The server checks the current balance when submitting.'}</p>
          <Button variant="secondary" disabled={saving || loading} onClick={() => void loadOverview(true)}>{isAr ? 'تحديث الرصيد' : 'Refresh balance'}</Button>
          <Select label={t('fromAccount')} value={form.from_account_id} onChange={(e) => setForm({ ...form, from_account_id: e.target.value })}>
            <option value="">{t('selectAccount')}</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)} — {accountMoney(a.balance)}</option>)}
          </Select>
          <Select label={t('toAccount')} value={form.to_account_id} onChange={(e) => setForm({ ...form, to_account_id: e.target.value })}>
            <option value="">{t('selectAccount')}</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)} — {accountMoney(a.balance)}</option>)}
          </Select>
          <Input label={t('amount')} type="number" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} required />
          <Textarea label={t('notes')} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setModal(null)}>{t('cancel')}</Button>
            <Button onClick={submit} disabled={saving || loading || loadedScope !== scopeKey || outcomeUnconfirmed}><ArrowLeftRight className="w-4 h-4" /> {saving ? t('loading') : t('transfer')}</Button>
          </div>
        </div>
      </Modal>

      <Modal open={can('accounts.manage') && modal === 'deposit' && dialogScope === scopeKey} onClose={() => setModal(null)} title={t('deposit')}>
        <div className="space-y-4">
          {outcomeUnconfirmed && <p role="alert" className="text-ui-danger">{userFacingErrorMessage('FINANCE_RESULT_UNCONFIRMED', lang)}</p>}
          {overviewError && <p role="alert" className="text-ui-danger">{overviewError}</p>}
          <p className="text-xs text-ui-muted">{isAr ? 'الرصيد المعروض وقت آخر تحميل. يُراجع الخادم الرصيد عند التنفيذ.' : 'Balance at last load. The server checks the current balance when submitting.'}</p>
          <Button variant="secondary" disabled={saving || loading} onClick={() => void loadOverview(true)}>{isAr ? 'تحديث الرصيد' : 'Refresh balance'}</Button>
          <Select label={t('accountName')} value={form.account_id} onChange={(e) => setForm({ ...form, account_id: e.target.value })}>
            <option value="">{t('selectAccount')}</option>
            {localAccounts.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)} — {accountMoney(a.balance)}</option>)}
          </Select>
          <Input label={t('amount')} type="number" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} required />
          <Textarea label={t('notes')} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setModal(null)}>{t('cancel')}</Button>
            <Button onClick={submit} disabled={saving || loading || loadedScope !== scopeKey || outcomeUnconfirmed}><PiggyBank className="w-4 h-4" /> {saving ? t('loading') : t('deposit')}</Button>
          </div>
        </div>
      </Modal>

      <Modal open={can('accounts.manage') && modal === 'withdrawal' && dialogScope === scopeKey} onClose={() => setModal(null)} title={t('withdrawal')}>
        <div className="space-y-4">
          {outcomeUnconfirmed && <p role="alert" className="text-ui-danger">{userFacingErrorMessage('FINANCE_RESULT_UNCONFIRMED', lang)}</p>}
          {overviewError && <p role="alert" className="text-ui-danger">{overviewError}</p>}
          <p className="text-xs text-ui-muted">{isAr ? 'الرصيد المعروض وقت آخر تحميل. يُراجع الخادم الرصيد عند التنفيذ.' : 'Balance at last load. The server checks the current balance when submitting.'}</p>
          <Button variant="secondary" disabled={saving || loading} onClick={() => void loadOverview(true)}>{isAr ? 'تحديث الرصيد' : 'Refresh balance'}</Button>
          <Select label={t('accountName')} value={form.account_id} onChange={(e) => setForm({ ...form, account_id: e.target.value })}>
            <option value="">{t('selectAccount')}</option>
            {localAccounts.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)} — {accountMoney(a.balance)}</option>)}
          </Select>
          <Input label={t('amount')} type="number" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} required />
          <Textarea label={t('notes')} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setModal(null)}>{t('cancel')}</Button>
            <Button variant="warning" onClick={submit} disabled={saving || loading || loadedScope !== scopeKey || outcomeUnconfirmed}><HandCoins className="w-4 h-4" /> {saving ? t('loading') : t('withdrawal')}</Button>
          </div>
        </div>
      </Modal>
    </DesignSurface>
  );
}
