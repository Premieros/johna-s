import { CompactReportToolbar } from '@/features/reporting/CompactReportToolbar';
import { clearReportRequestCache } from '@/lib/reportRequestCache';
import { useReportPermissionVersion } from '@/hooks/useReportPermissionVersion';
import { requireReportData } from '@/features/reporting/services/reportResult';
import { userFacingErrorMessage } from '@/lib/userFacingError';
import { useAuth } from '@/context/AuthContext';
import { useEffect, useState, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { APP_ROUTES } from '@/core/navigation/routes';
import { useCan } from '@/lib/permissions';
import { Scale, BookOpen, TrendingUp, PieChart, Clock, Download, BadgeCheck, BadgeAlert, Landmark, ArrowLeftRight, Receipt, WalletCards, PackageSearch } from 'lucide-react';
import * as api from '@/api';
import type { FiscalObligationReport, FiscalRecordedFinancialArchive } from '@/api/domains/reporting';
import { useLanguage } from '@/context/LanguageContext';
import { DesignSurface, DesignPageHeader, DesignPanel } from '@/components/design';
import { Card } from '@/components/PageHeader';
import { Button } from '@/components/Button';
import { Input, Select } from '@/components/Input';
import { formatCurrency, formatFinancialCurrency, formatQuantity, todayISO, formatDate } from '@/lib/format';
import { exportToExcelAdvanced } from '@/lib/excel';
import { useBranchFilter } from '@/lib/useBranchFilter';
import { useSettings } from '@/context/SettingsContext';
import { useHistoryAccess } from '@/lib/useHistoryAccess';
import { businessMetricLabel } from '@/lib/businessMetrics';
import {
  loadInventoryStatementOptions,
  loadLedgerAccounts,
  loadPartyStatementOptions,
  loadTreasuryAccounts,
} from '../services/financialReportSelectors';
import type {
  TrialBalanceRow, GeneralLedgerRow, TrialBalanceSummary,
  IncomeStatementResult, BalanceSheetResult, ArAgingRow, ApAgingRow,
  AgingSummaryResult, CashFlowRow, PartyStatementResult,
  Customer, Supplier, ChartOfAccount, TreasuryStatementResult, InventoryItemStatementResult,
} from '@/lib/types';

type View = 'trial_balance' | 'ledger' | 'treasury_statement' | 'inventory_movement' | 'income' | 'balance_sheet' | 'ar_aging' | 'ap_aging' | 'aging_summary' | 'cash_flow' | 'party_statement';

export function FinancialReportsPage({ hideViewPicker = false, fixedView }: { hideViewPicker?: boolean; fixedView?: View } = {}) {
  const { t, lang } = useLanguage();
  const branchFilter = useBranchFilter();
  const isAr = lang === 'ar';
  const accountingDebitLabel = isAr ? 'مدين' : 'Debit';
  const accountingCreditLabel = isAr ? 'دائن' : 'Credit';
  const [searchParams] = useSearchParams();
  const history = useHistoryAccess();
  const can = useCan();
  const requestedCustomer = searchParams.get('customer') || '';
  const [statementMode, setStatementMode] = useState<'movements' | 'daily'>('movements');
  const statementPrintRef = useRef<HTMLDivElement>(null);
  const [statementPrintError, setStatementPrintError] = useState('');

  const requestedView = fixedView ?? searchParams.get('view');
  const validViews: View[] = ['trial_balance', 'ledger', 'treasury_statement', 'inventory_movement', 'income', 'balance_sheet', 'ar_aging', 'ap_aging', 'aging_summary', 'cash_flow', 'party_statement'];
  const initialView = validViews.includes(requestedView as View) ? (requestedView as View) : 'trial_balance';

  const [view, setView] = useState<View>(initialView);
  useEffect(() => {
    if (validViews.includes(requestedView as View) && requestedView !== view) {
      setView(requestedView as View);
    }
  }, [requestedView, view]);
  const [from, setFrom] = useState(() => history.clampRange(searchParams.get('from') || todayISO(), searchParams.get('to') || todayISO()).from);
  const [to, setTo] = useState(() => history.clampRange(searchParams.get('from'), searchParams.get('to') || todayISO()).to);
  const [loading, setLoading] = useState(false);
  const { effectiveSettings } = useSettings();
  const [accounts, setAccounts] = useState<ChartOfAccount[]>([]);
  const [accountId, setAccountId] = useState('');
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [partySide, setPartySide] = useState<'ar' | 'ap'>('ar');
  const [partyId, setPartyId] = useState('');
  const [treasuryAccounts, setTreasuryAccounts] = useState<{ id: string; account_name: string; kind: string; scope: string }[]>([]);
  const [treasuryId, setTreasuryId] = useState('');
  const [inventoryItemType, setInventoryItemType] = useState<'product' | 'raw_material'>('product');
  const [inventoryItems, setInventoryItems] = useState<{ id: string; name: string }[]>([]);
  const [inventoryItemId, setInventoryItemId] = useState('');
  const [warehouses, setWarehouses] = useState<{ id: string; name: string }[]>([]);
  const [warehouseId, setWarehouseId] = useState('');
  const [selectorError, setSelectorError] = useState<unknown>(null);
  const [selectorRetry, setSelectorRetry] = useState(0);
  const [loadedSelectorContextKey, setLoadedSelectorContextKey] = useState('');
  const { user } = useAuth();
  const readController = useRef<AbortController | null>(null);
  const readGeneration = useRef(0);
  const [reportError, setReportError] = useState<unknown>(null);
  const [fiscalReview,setFiscalReview] = useState<FiscalObligationReport|null>(null);
  const [fiscalArchive,setFiscalArchive] = useState<FiscalRecordedFinancialArchive|null>(null);
  const [loadedReportScope, setLoadedReportScope] = useState('');
  const permissionVersion = useReportPermissionVersion();
  const reportScope = JSON.stringify([permissionVersion, user?.id, branchFilter, view, from, to, accountId, partySide, partyId, treasuryId, inventoryItemType, inventoryItemId, warehouseId, history.unlimited]);
  const effectiveBranchFilter = branchFilter;
  const currency = effectiveSettings(effectiveBranchFilter)?.currency || 'EGP';
  const selectorContextKey = `${effectiveBranchFilter || ''}|${view}|${partySide}|${inventoryItemType}`;

  const [tb, setTb] = useState<TrialBalanceRow[]>([]);
  const [tbSummary, setTbSummary] = useState<TrialBalanceSummary | null>(null);
  const [gl, setGl] = useState<GeneralLedgerRow[]>([]);
  const [income, setIncome] = useState<IncomeStatementResult | null>(null);
  const [sheet, setSheet] = useState<BalanceSheetResult | null>(null);
  const [arAging, setArAging] = useState<ArAgingRow[]>([]);
  const [apAging, setApAging] = useState<ApAgingRow[]>([]);
  const [agingSummary, setAgingSummary] = useState<AgingSummaryResult | null>(null);
  const [cashFlow, setCashFlow] = useState<CashFlowRow[]>([]);
  const [partyStmt, setPartyStmt] = useState<PartyStatementResult | null>(null);
  const [treasuryStmt, setTreasuryStmt] = useState<TreasuryStatementResult | null>(null);
  const [inventoryStmt, setInventoryStmt] = useState<InventoryItemStatementResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadedSelectorContextKey('');
    setSelectorError(null);
    const handleSelectorError = (error: unknown) => { if (!cancelled) setSelectorError(error); };

    if (!effectiveBranchFilter) {
      setAccounts([]);
      setAccountId('');
      setCustomers([]);
      setSuppliers([]);
      setPartyId('');
      setTreasuryAccounts([]);
      setTreasuryId('');
      setInventoryItems([]);
      setInventoryItemId('');
      setWarehouses([]);
      setWarehouseId('');
      return () => { cancelled = true; };
    }

    if (view === 'ledger') {
      void loadLedgerAccounts(effectiveBranchFilter).then((rows) => {
        if (cancelled) return;
        setAccounts(rows);
        setAccountId((prev) => rows.some((x) => x.id === prev) ? prev : (rows[0]?.id || ''));
        setLoadedSelectorContextKey(selectorContextKey);
      }).catch(handleSelectorError);
    } else if (view === 'treasury_statement') {
      void loadTreasuryAccounts(effectiveBranchFilter).then((rows) => {
        if (cancelled) return;
        setTreasuryAccounts(rows);
        setTreasuryId((prev) => rows.some((x) => x.id === prev) ? prev : (rows[0]?.id || ''));
        setLoadedSelectorContextKey(selectorContextKey);
      }).catch(handleSelectorError);
    } else if (view === 'inventory_movement') {
      void loadInventoryStatementOptions(effectiveBranchFilter, inventoryItemType).then(({ items, warehouses: warehouseRows }) => {
        if (cancelled) return;
        setInventoryItems(items);
        setInventoryItemId((prev) => items.some((x) => x.id === prev) ? prev : (items[0]?.id || ''));
        setWarehouses(warehouseRows);
        setWarehouseId((prev) => warehouseRows.some((x) => x.id === prev) ? prev : '');
        setLoadedSelectorContextKey(selectorContextKey);
      }).catch(handleSelectorError);
    } else if (view === 'party_statement') {
      void loadPartyStatementOptions(effectiveBranchFilter, partySide).then((rows) => {
        if (cancelled) return;
        if (partySide === 'ar') {
          const customers = rows as Customer[];
          setCustomers(customers);
          setPartyId((prev) => customers.some((x) => x.id === prev) ? prev : customers.some((x) => x.id === requestedCustomer) ? requestedCustomer : '');
        } else {
          const suppliers = rows as Supplier[];
          setSuppliers(suppliers);
          setPartyId((prev) => suppliers.some((x) => x.id === prev) ? prev : '');
        }
        setLoadedSelectorContextKey(selectorContextKey);
      }).catch(handleSelectorError);
    }

    return () => { cancelled = true; };
  }, [effectiveBranchFilter, view, partySide, inventoryItemType, selectorContextKey, selectorRetry, requestedCustomer]);

  const load = useCallback(async () => {
    const generation = ++readGeneration.current;
    readController.current?.abort();
    const controller = new AbortController(); readController.current = controller;
    const signal = controller.signal;
    const read = <T,>(result: { data: T | null; error: { message?: string } | null }) => {
      if (generation !== readGeneration.current) throw new DOMException('Stale report', 'AbortError');
      return requireReportData(result, signal);
    };
    setReportError(null); setFiscalReview(null); setFiscalArchive(null);
    if (!effectiveBranchFilter) {
      setTb([]); setTbSummary(null); setGl([]); setIncome(null); setSheet(null);
      setArAging([]); setApAging([]); setAgingSummary(null); setCashFlow([]); setPartyStmt(null); setTreasuryStmt(null); setInventoryStmt(null);
      setLoadedReportScope(reportScope); setLoading(false);
      return;
    }

    const selectorDependentView =
      view === 'ledger'
      || view === 'treasury_statement'
      || view === 'inventory_movement'
      || view === 'party_statement';
    if (selectorDependentView && loadedSelectorContextKey !== selectorContextKey) {
      return;
    }

    setLoading(true);
    try {
      const allowed = history.clampRange(from, to);
      if (allowed.from !== from) setFrom(allowed.from);
      if (allowed.to !== to) setTo(allowed.to);
      const safeFrom = allowed.from;
      const safeTo = allowed.to;
      if (view === 'trial_balance') {
        const data = read(await api.reporting.getTrialBalance({
          p_branch_id: effectiveBranchFilter,
          p_to_date: safeTo,
        }, signal));
        const rows = (data as TrialBalanceRow[]) || [];
        const totals = rows.reduce(
          (acc, row) => ({
            debit: acc.debit + Number(row.debit || 0),
            credit: acc.credit + Number(row.credit || 0),
          }),
          { debit: 0, credit: 0 },
        );
        const totalDebit = Math.round((totals.debit + Number.EPSILON) * 100) / 100;
        const totalCredit = Math.round((totals.credit + Number.EPSILON) * 100) / 100;
        setTb(rows);
        setTbSummary({
          to_date: safeTo,
          total_debit: totalDebit,
          total_credit: totalCredit,
          balanced: totalDebit === totalCredit,
        });
      } else if (view === 'ledger') {
        const data = read(await api.reporting.getGeneralLedger( {
          p_branch_id: effectiveBranchFilter,
          p_account_id: accountId || null,
          p_from_date: safeFrom,
          p_to_date: safeTo,
        }, signal));
        setGl((data as GeneralLedgerRow[]) || []);
      } else if (view === 'treasury_statement') {
        if (!treasuryId) { setTreasuryStmt(null); return; }
        const data = read(await api.reporting.getTreasuryAccountStatement({
          p_branch_id: effectiveBranchFilter,
          p_treasury_account_id: treasuryId,
          p_from_date: safeFrom,
          p_to_date: safeTo,
        }, signal));
        setTreasuryStmt((data as TreasuryStatementResult) || null);
      } else if (view === 'inventory_movement') {
        if (!inventoryItemId) { setInventoryStmt(null); return; }
        const data = read(await api.reporting.getInventoryItemStatement({
          p_branch_id: effectiveBranchFilter,
          p_item_type: inventoryItemType,
          p_item_id: inventoryItemId,
          p_warehouse_id: warehouseId || null,
          p_from_date: safeFrom || null,
          p_to_date: safeTo || null,
        }, signal));
        setInventoryStmt((data as InventoryItemStatementResult) || null);
      } else if (view === 'income') {
        const data = read(await api.reporting.getIncomeStatement( { p_branch_id: effectiveBranchFilter, p_from_date: safeFrom, p_to_date: safeTo }, signal));
        setIncome((data as IncomeStatementResult) || null);
      } else if (view === 'balance_sheet') {
        const data = read(await api.reporting.getBalanceSheet( { p_branch_id: effectiveBranchFilter, p_as_of: safeTo }, signal));
        setSheet((data as BalanceSheetResult) || null);
      } else if (view === 'ar_aging') {
        const data = read(await api.reporting.getArAging( { p_branch_id: effectiveBranchFilter, p_as_of: safeTo }, signal));
        setArAging((data as ArAgingRow[]) || []);
      } else if (view === 'ap_aging') {
        const data = read(await api.reporting.getApAging( { p_branch_id: effectiveBranchFilter, p_as_of: safeTo }, signal));
        setApAging((data as ApAgingRow[]) || []);
      } else if (view === 'aging_summary') {
        const data = read(await api.reporting.getAgingSummary( { p_branch_id: effectiveBranchFilter, p_as_of: safeTo }, signal));
        setAgingSummary((data as AgingSummaryResult) || null);
      } else if (view === 'cash_flow') {
        const data = read(await api.reporting.getCashFlow( { p_branch_id: effectiveBranchFilter, p_from_date: safeFrom, p_to_date: safeTo }, signal));
        setCashFlow((data as CashFlowRow[]) || []);
      } else if (view === 'party_statement') {
        const data = read(await api.reporting.getPartyStatement( {
          p_branch_id: effectiveBranchFilter,
          p_side: partySide,
          p_party_id: partyId || null,
          p_from_date: safeFrom || null,
          p_to_date: safeTo || null,
        }, signal));
        setPartyStmt((data as PartyStatementResult) || null);
      }
    } catch (failure) {
      if (!signal.aborted && generation === readGeneration.current) {
        if (failure instanceof Error && failure.message.includes('FISCAL_PERIOD_OBLIGATION_REPORT_REQUIRED') &&
            (view==='ar_aging'||view==='ap_aging'||view==='aging_summary')) {
          try {
            const p_side=view==='ar_aging'?'ar':view==='ap_aging'?'ap':'both';
            const scoped=read(await api.reporting.getFiscalObligationReport({p_branch_id:effectiveBranchFilter,p_as_of:history.clampRange(from,to).to,p_side},signal));
            if(scoped.receipt_exists!==true||scoped.branch_id!==effectiveBranchFilter||scoped.as_of!==history.clampRange(from,to).to||
                scoped.complete!==false||!scoped.accounts||
                (p_side!=='ap'&&scoped.accounts.ar?.whole_scope_certified!==false)||
                (p_side!=='ar'&&scoped.accounts.ap?.whole_scope_certified!==false))throw new Error('FISCAL_OBLIGATION_SCOPE_UNVERIFIED');
            setFiscalReview(scoped);
          } catch(e) { if(!signal.aborted&&generation===readGeneration.current)setReportError(e); }
        } else if(failure instanceof Error && failure.message.includes('FISCAL_PERIOD_FINANCIAL_ARCHIVE_REQUIRED') &&
            (view==='ledger'||view==='inventory_movement')) {
          try {
            const allowed=history.clampRange(from,to),p_mode=view==='ledger'?'ledger':'inventory';
            const archive=read(await api.reporting.getFiscalRecordedFinancialArchive({
              p_branch_id:effectiveBranchFilter,p_from:allowed.from,p_to:allowed.to,p_mode,
              p_account_id:view==='ledger'?accountId||null:null,p_item_type:view==='inventory_movement'?inventoryItemType:null,
              p_item_id:view==='inventory_movement'?inventoryItemId||null:null,p_warehouse_id:view==='inventory_movement'?warehouseId||null:null
            },signal));
            if(archive.branch_id!==effectiveBranchFilter||archive.mode!==p_mode||archive.period_start!==allowed.from||archive.period_end!==allowed.to||archive.complete!==false)
              throw new Error('FISCAL_ARCHIVE_SCOPE_UNVERIFIED');
            const terminal=archive.recorded_terminal_stock;
            if(terminal?.success===true&&(p_mode!=='inventory'||terminal.branch_id!==effectiveBranchFilter||terminal.item_kind!==(inventoryItemType==='raw_material'?'raw':'product')||terminal.item_id!==inventoryItemId||terminal.warehouse_id!==warehouseId||terminal.receipt_bound!==true||terminal.current_balance!==false||terminal.physical_count_verified!==false||terminal.complete!==false||(archive.period_side==='old'?terminal.terminal_date!==allowed.to:terminal.opening_date!==allowed.to)||!([terminal.terminal_quantity,terminal.terminal_recorded_value,terminal.new_movement_quantity_as_observed,terminal.quantity_as_observed].every(x=>x===null||typeof x==='number'&&Number.isFinite(x)))||!(terminal.recorded_currency===null||typeof terminal.recorded_currency==='string'&&/^[A-Z]{3}$/.test(terminal.recorded_currency))))throw new Error('FISCAL_STOCK_ARCHIVE_SCOPE_UNVERIFIED');
            setFiscalArchive(archive);
          }catch(e){if(!signal.aborted&&generation===readGeneration.current)setReportError(e);}
        } else setReportError(failure);
      }
    } finally {
      if (generation === readGeneration.current) { setLoadedReportScope(reportScope); setLoading(false); }
    }
  }, [reportScope, effectiveBranchFilter, view, to, accountId, from, partySide, partyId, treasuryId, inventoryItemType, inventoryItemId, warehouseId, history.unlimited, loadedSelectorContextKey, selectorContextKey]);

  const cancelRead = useCallback(() => { readGeneration.current++; readController.current?.abort(); }, []);
  useEffect(() => { cancelRead(); setLoading(false); setReportError(null); setFiscalReview(null); setFiscalArchive(null); return cancelRead; }, [reportScope, cancelRead]);

  const views: { key: View; label: string; icon: React.ReactNode }[] = [
    { key: 'trial_balance', label: t('trialBalance'), icon: <Scale className="w-4 h-4" /> },
    { key: 'ledger', label: t('generalLedger'), icon: <BookOpen className="w-4 h-4" /> },
    { key: 'treasury_statement', label: isAr ? 'كشف حساب بنك / خزنة' : 'Bank / Treasury Statement', icon: <WalletCards className="w-4 h-4" /> },
    { key: 'inventory_movement', label: isAr ? 'حركة صنف' : 'Item Movement', icon: <PackageSearch className="w-4 h-4" /> },
    { key: 'income', label: t('incomeStatement'), icon: <TrendingUp className="w-4 h-4" /> },
    { key: 'balance_sheet', label: t('balanceSheet'), icon: <PieChart className="w-4 h-4" /> },
    { key: 'ar_aging', label: isAr ? 'مستحق من العملاء' : 'Customer outstanding', icon: <Clock className="w-4 h-4" /> },
    { key: 'ap_aging', label: isAr ? 'مستحق للموردين' : 'Supplier outstanding', icon: <Landmark className="w-4 h-4" /> },
    { key: 'aging_summary', label: isAr ? 'ملخص المستحقات' : 'Outstanding summary', icon: <PieChart className="w-4 h-4" /> },
    { key: 'cash_flow', label: isAr ? 'ملخص حركة الخزائن والبنوك' : 'Treasury & Bank Movement Summary', icon: <ArrowLeftRight className="w-4 h-4" /> },
    { key: 'party_statement', label: t('partyStatement'), icon: <Receipt className="w-4 h-4" /> },
  ];

  const periodView = ['ledger','treasury_statement','inventory_movement','income','cash_flow','party_statement'].includes(view);
  const exportData = () => {
    const ar = (arabic: string, english: string) => isAr ? arabic : english;
    const currentTitle = views.find((item) => item.key === view)?.label || view;
    const base = {
      title: currentTitle,
      subtitle: periodView ? `${from} — ${to}` : `${t('asOf')}: ${to}`,
      lang: lang as 'ar' | 'en',
      sourceNote: ar(
        'الأرقام من نفس RPC المحاسبي المستخدم في الشاشة؛ لا يعاد حسابها داخل ملف Excel.',
        'Figures use the same accounting RPC as the screen; Excel does not recompute them differently.',
      ),
    };

    if (view === 'trial_balance') {
      const rows = tb.map((r) => ({
        [ar('كود الحساب', 'Account Code')]: r.code,
        [ar('اسم الحساب', 'Account Name')]: isAr ? r.name : (r.name_en || r.name),
        [ar('نوع الحساب', 'Account Type')]: r.account_type,
        [ar('مدين', 'Debit')]: r.debit,
        [ar('دائن', 'Credit')]: r.credit,
        [ar('الرصيد', 'Balance')]: r.balance,
      }));
      void exportToExcelAdvanced({
        ...base, data: rows, filename: `trial_balance_${to}`, sheetName: currentTitle,
        currencyColumns: [ar('مدين', 'Debit'), ar('دائن', 'Credit'), ar('الرصيد', 'Balance')],
        columns: [ar('كود الحساب', 'Account Code'), ar('اسم الحساب', 'Account Name'), ar('نوع الحساب', 'Account Type'), ar('مدين', 'Debit'), ar('دائن', 'Credit'), ar('الرصيد', 'Balance')],
        columnWidths: { [ar('كود الحساب', 'Account Code')]: 14, [ar('اسم الحساب', 'Account Name')]: 30, [ar('نوع الحساب', 'Account Type')]: 18 },
        totalRow: { [ar('مدين', 'Debit')]: tbTotals.debit, [ar('دائن', 'Credit')]: tbTotals.credit, [ar('الرصيد', 'Balance')]: tbTotals.debit - tbTotals.credit },
      });
    } else if (view === 'ledger') {
      const rows = gl.map((r) => ({
        [ar('التاريخ', 'Date')]: r.entry_date,
        [ar('رقم القيد', 'Entry')]: r.entry_number,
        [ar('البيان', 'Description')]: r.description || '',
        [ar('المرجع', 'Reference')]: r.reference_number || '',
        [ar('مدين', 'Debit')]: r.debit,
        [ar('دائن', 'Credit')]: r.credit,
        [ar('الرصيد', 'Balance')]: r.balance,
      }));
      void exportToExcelAdvanced({
        ...base, data: rows, filename: `general_ledger_${to}`, sheetName: currentTitle,
        totalRow: { [ar('مدين','Debit')]: sum(gl,row=>row.debit), [ar('دائن','Credit')]: sum(gl,row=>row.credit), [ar('الرصيد','Balance')]: gl.length ? gl[gl.length-1].balance : null },
        currencyColumns: [ar('مدين', 'Debit'), ar('دائن', 'Credit'), ar('الرصيد', 'Balance')],
        columns: [ar('التاريخ', 'Date'), ar('رقم القيد', 'Entry'), ar('البيان', 'Description'), ar('المرجع', 'Reference'), ar('مدين', 'Debit'), ar('دائن', 'Credit'), ar('الرصيد', 'Balance')],
        columnWidths: { [ar('التاريخ', 'Date')]: 16, [ar('رقم القيد', 'Entry')]: 18, [ar('البيان', 'Description')]: 38, [ar('المرجع', 'Reference')]: 20 },
      });
    } else if (view === 'treasury_statement' && treasuryStmt) {
      const rows = treasuryStmt.rows.map((r) => ({
        [ar('التاريخ', 'Date')]: r.entry_date,
        [ar('رقم القيد', 'Entry')]: r.entry_number,
        [ar('نوع الحركة', 'Movement')]: movementLabel(r.reference_type),
        [ar('المرجع', 'Reference')]: r.reference_number || '',
        [ar('البيان', 'Description')]: r.description || r.note || '',
        [ar('وارد', 'Inflow')]: r.inflow,
        [ar('منصرف', 'Outflow')]: r.outflow,
        [ar('الرصيد', 'Balance')]: r.balance,
      }));
      void exportToExcelAdvanced({
        ...base, data: rows, filename: `treasury_statement_${to}`, sheetName: currentTitle,
        totalRow: { [ar('وارد','Inflow')]:treasuryStmt.total_inflow, [ar('منصرف','Outflow')]:treasuryStmt.total_outflow, [ar('الرصيد','Balance')]:treasuryStmt.closing_balance },
        currencyColumns: [ar('وارد', 'Inflow'), ar('منصرف', 'Outflow'), ar('الرصيد', 'Balance')],
        columns: [ar('التاريخ', 'Date'), ar('رقم القيد', 'Entry'), ar('نوع الحركة', 'Movement'), ar('المرجع', 'Reference'), ar('البيان', 'Description'), ar('وارد', 'Inflow'), ar('منصرف', 'Outflow'), ar('الرصيد', 'Balance')],
        columnWidths: { [ar('التاريخ', 'Date')]: 16, [ar('رقم القيد', 'Entry')]: 18, [ar('نوع الحركة', 'Movement')]: 18, [ar('المرجع', 'Reference')]: 20, [ar('البيان', 'Description')]: 38 },
        sourceNote: ar('الحركة من دفتر الأستاذ المرتبط بحساب الخزنة/البنك المختار.', 'Movement comes directly from the general ledger account linked to the selected treasury/bank account.'),
      });
    } else if (view === 'inventory_movement' && inventoryStmt) {
      const rows = inventoryStmt.rows.map((r) => ({
        [ar('التاريخ', 'Date')]: r.created_at,
        [ar('نوع الحركة', 'Type')]: r.entry_type,
        [ar('المخزن', 'Warehouse')]: r.warehouse_name || '',
        [ar('المرجع', 'Reference')]: r.reference_number || '',
        [ar('التشغيلة', 'Batch')]: r.batch_number || '',
        [ar('وارد', 'In')]: r.in_qty,
        [ar('منصرف', 'Out')]: r.out_qty,
        [ar('الرصيد', 'Balance')]: r.balance,
        [ar('تكلفة الوحدة', 'Unit Cost')]: r.unit_cost,
        [ar('إجمالي التكلفة', 'Total Cost')]: r.total_cost,
      }));
      void exportToExcelAdvanced({
        ...base, data: rows, filename: `inventory_movement_${to}`, sheetName: currentTitle,
        totalRow: { [ar('وارد','In')]:inventoryStmt.total_in, [ar('منصرف','Out')]:inventoryStmt.total_out, [ar('الرصيد','Balance')]:inventoryStmt.closing_quantity },
        currencyColumns: [ar('تكلفة الوحدة', 'Unit Cost'), ar('إجمالي التكلفة', 'Total Cost')],
        columns: [ar('التاريخ', 'Date'), ar('نوع الحركة', 'Type'), ar('المخزن', 'Warehouse'), ar('المرجع', 'Reference'), ar('التشغيلة', 'Batch'), ar('وارد', 'In'), ar('منصرف', 'Out'), ar('الرصيد', 'Balance'), ar('تكلفة الوحدة', 'Unit Cost'), ar('إجمالي التكلفة', 'Total Cost')],
        columnWidths: { [ar('التاريخ', 'Date')]: 18, [ar('نوع الحركة', 'Type')]: 18, [ar('المخزن', 'Warehouse')]: 22, [ar('المرجع', 'Reference')]: 20, [ar('التشغيلة', 'Batch')]: 18 },
      });
    } else if (view === 'income' && income) {
      const rows = [
        { [ar('البند', 'Item')]: t('revenue'), [ar('القيمة', 'Amount')]: income.revenue },
        { [ar('البند', 'Item')]: t('discounts'), [ar('القيمة', 'Amount')]: income.discount },
        { [ar('البند', 'Item')]: t('netRevenue'), [ar('القيمة', 'Amount')]: income.net_revenue },
        { [ar('البند', 'Item')]: t('cogs'), [ar('القيمة', 'Amount')]: income.cogs },
        { [ar('البند', 'Item')]: t('grossProfit'), [ar('القيمة', 'Amount')]: income.gross_profit },
        ...(income.other_income === undefined ? [] : [{ [ar('البند', 'Item')]: ar('إيرادات أخرى وإضافية', 'Other and additional income'), [ar('القيمة', 'Amount')]: income.other_income }]),
        { [ar('البند', 'Item')]: t('expenses'), [ar('القيمة', 'Amount')]: income.expenses },
        { [ar('البند', 'Item')]: t('netIncome'), [ar('القيمة', 'Amount')]: income.net_income },
      ];
      void exportToExcelAdvanced({ ...base, data: rows, filename: `income_statement_${to}`, sheetName: currentTitle, currencyColumns: [ar('القيمة', 'Amount')], columns: [ar('البند', 'Item'), ar('القيمة', 'Amount')], columnWidths: { [ar('البند', 'Item')]: 32 } });
    } else if (view === 'balance_sheet' && sheet) {
      const rows = [
        { [ar('البند', 'Item')]: t('assets'), [ar('القيمة', 'Amount')]: sheet.assets },
        { [ar('البند', 'Item')]: t('liabilities'), [ar('القيمة', 'Amount')]: sheet.liabilities },
        { [ar('البند', 'Item')]: t('equity'), [ar('القيمة', 'Amount')]: sheet.equity },
      ];
      void exportToExcelAdvanced({ ...base, data: rows, filename: `balance_sheet_${to}`, sheetName: currentTitle, currencyColumns: [ar('القيمة', 'Amount')], columns: [ar('البند', 'Item'), ar('القيمة', 'Amount')], columnWidths: { [ar('البند', 'Item')]: 32 } });
    } else if (view === 'ar_aging' || view === 'ap_aging') {
      const partyLabel = view === 'ar_aging' ? ar('العميل', 'Customer') : ar('المورد', 'Supplier');
      const outstandingLabel = view === 'ar_aging' ? businessMetricLabel('customer_outstanding', lang as 'ar' | 'en') : businessMetricLabel('supplier_outstanding', lang as 'ar' | 'en');
      const source = view === 'ar_aging' ? arAging : apAging;
      const rows = source.map((r) => ({
        [partyLabel]: r.name,
        [ar('الهاتف', 'Phone')]: r.phone || '',
        [outstandingLabel]: r.open_amount,
        '0-30': r.bucket_0_30,
        '31-60': r.bucket_31_60,
        '61-90': r.bucket_61_90,
        '90+': r.bucket_90_plus,
      }));
      void exportToExcelAdvanced({
        ...base, data: rows, filename: `${view}_${to}`, sheetName: currentTitle,
        totalRow: { [outstandingLabel]:sum<ArAgingRow | ApAgingRow>(source,row=>row.open_amount), '0-30':sum<ArAgingRow | ApAgingRow>(source,row=>row.bucket_0_30), '31-60':sum<ArAgingRow | ApAgingRow>(source,row=>row.bucket_31_60), '61-90':sum<ArAgingRow | ApAgingRow>(source,row=>row.bucket_61_90), '90+':sum<ArAgingRow | ApAgingRow>(source,row=>row.bucket_90_plus) },
        currencyColumns: [outstandingLabel, '0-30', '31-60', '61-90', '90+'],
        columns: [partyLabel, ar('الهاتف', 'Phone'), outstandingLabel, '0-30', '31-60', '61-90', '90+'],
        columnWidths: { [partyLabel]: 30, [ar('الهاتف', 'Phone')]: 18 },
      });
    } else if (view === 'aging_summary' && agingSummary) {
      const rows = [
        { [ar('البند', 'Item')]: businessMetricLabel('customer_outstanding', lang as 'ar' | 'en'), [ar('القيمة', 'Amount')]: agingSummary.ar_open },
        { [ar('البند', 'Item')]: businessMetricLabel('supplier_outstanding', lang as 'ar' | 'en'), [ar('القيمة', 'Amount')]: agingSummary.ap_open },
      ];
      void exportToExcelAdvanced({ ...base, data: rows, filename: `aging_summary_${to}`, sheetName: currentTitle, currencyColumns: [ar('القيمة', 'Amount')], columns: [ar('البند', 'Item'), ar('القيمة', 'Amount')], columnWidths: { [ar('البند', 'Item')]: 30 } });
    } else if (view === 'cash_flow') {
      const rows = cashFlow.map((r) => ({
        [ar('الحساب', 'Account')]: r.account_name,
        [ar('النوع', 'Type')]: r.account_type,
        [ar('وارد', 'Inflow')]: r.inflow,
        [ar('منصرف', 'Outflow')]: r.outflow,
        [ar('الصافي', 'Net')]: r.net,
      }));
      void exportToExcelAdvanced({
        ...base, data: rows, filename: `cash_flow_${to}`, sheetName: currentTitle,
        totalRow: { [ar('وارد','Inflow')]:sum(cashFlow,row=>row.inflow), [ar('منصرف','Outflow')]:sum(cashFlow,row=>row.outflow), [ar('الصافي','Net')]:sum(cashFlow,row=>row.net) },
        currencyColumns: [ar('وارد', 'Inflow'), ar('منصرف', 'Outflow'), ar('الصافي', 'Net')],
        columns: [ar('الحساب', 'Account'), ar('النوع', 'Type'), ar('وارد', 'Inflow'), ar('منصرف', 'Outflow'), ar('الصافي', 'Net')],
        columnWidths: { [ar('الحساب', 'Account')]: 32, [ar('النوع', 'Type')]: 18 },
        sourceNote: ar('ملخص حركة حسابات الخزائن والبنوك من قيود الأستاذ فقط.', 'Summary of treasury and bank movements from ledger postings only.'),
      });
    } else if (view === 'party_statement' && partyStmt) {
      const rows = displayedStatementRows.map((r) => ({
        [ar('التاريخ', 'Date')]: r.entry_date,
        [ar('رقم القيد', 'Entry')]: statementMode === 'daily' ? '' : r.entry_number,
        [ar('البيان', 'Description')]: statementMode === 'daily' ? (isAr ? 'إجمالي اليوم' : 'Daily total') : r.description || '',
        [ar('المرجع', 'Reference')]: statementMode === 'daily' ? '' : r.reference_number || '',
        [ar('مدين', 'Debit')]: r.debit,
        [ar('دائن', 'Credit')]: r.credit,
        [ar('الرصيد', 'Balance')]: r.balance,
      }));
      void exportToExcelAdvanced({
        ...base, subtitle: `${partyList.find(p => p.id === partyId)?.name || ''} · ${from} — ${to}`, data: rows, filename: `party_statement_${to}`, sheetName: currentTitle,
        totalRow: { [ar('مدين','Debit')]:sum(partyStmt.rows,row=>row.debit), [ar('دائن','Credit')]:sum(partyStmt.rows,row=>row.credit), [ar('الرصيد','Balance')]:partyStmt.rows.length ? partyStmt.rows[partyStmt.rows.length-1].balance : partyStmt.opening },
        currencyColumns: [ar('مدين', 'Debit'), ar('دائن', 'Credit'), ar('الرصيد', 'Balance')],
        columns: [ar('التاريخ', 'Date'), ar('رقم القيد', 'Entry'), ar('البيان', 'Description'), ar('المرجع', 'Reference'), ar('مدين', 'Debit'), ar('دائن', 'Credit'), ar('الرصيد', 'Balance')],
        columnWidths: { [ar('التاريخ', 'Date')]: 16, [ar('رقم القيد', 'Entry')]: 18, [ar('البيان', 'Description')]: 38, [ar('المرجع', 'Reference')]: 20 },
      });
    }
  };

  const summaryCard = (label: string, value: number, color = 'text-ui-text dark:text-white') => (
    <div className="bg-ui-page-alt/60 rounded-xl p-4">
      <p className="text-xs font-medium text-ui-subtle dark:text-ui-subtle">{label}</p>
      <p className={`text-lg font-bold mt-1 ${color}`}>{formatCurrency(value, currency, lang)}</p>
    </div>
  );

  const incomeRows: { label: string; value: number; bold?: boolean }[] = income ? [
    { label: t('revenue'), value: income.revenue },
    { label: t('discounts'), value: income.discount },
    { label: t('netRevenue'), value: income.net_revenue, bold: true },
    { label: t('cogs'), value: income.cogs },
    { label: t('grossProfit'), value: income.gross_profit, bold: true },
    ...(income.other_income === undefined ? [] : [{ label: isAr ? 'إيرادات أخرى وإضافية' : 'Other and additional income', value: income.other_income }]),
    { label: t('expenses'), value: income.expenses },
    { label: t('netIncome'), value: income.net_income, bold: true },
  ] : [];

  const tbTotals = tb.reduce((acc, r) => ({ debit: acc.debit + Number(r.debit), credit: acc.credit + Number(r.credit) }), { debit: 0, credit: 0 });

  const footer = (cells: Array<string | number | null>) => <tfoot><tr>{cells.map((value,index)=><td key={index} className="text-end">{typeof value==='number'?formatCurrency(value,currency,lang):value ?? '—'}</td>)}</tr></tfoot>;
  const sum = <T,>(rows: T[], value: (row: T) => number) => rows.every(row=>Number.isFinite(value(row))) ? rows.reduce((total,row)=>total+value(row),0) : null;

  const partyList = partySide === 'ar' ? customers : suppliers;
  const invoiceHref = (extra: Record<string, string> = {}) => APP_ROUTES.sales + '?' + new URLSearchParams({ customer: partyId, from, to, ...extra }).toString();
  const statementRows = partyStmt?.rows || [];
  const dailyRows = Array.from(statementRows.reduce((days, row) => {
    const previous = days.get(row.entry_date);
    days.set(row.entry_date, { ...row, debit: Math.round((Number(previous?.debit || 0) + Number(row.debit)) * 100) / 100, credit: Math.round((Number(previous?.credit || 0) + Number(row.credit)) * 100) / 100 });
    return days;
  }, new Map<string, (typeof statementRows)[number]>()).values());
  const displayedStatementRows = statementMode === 'daily' ? dailyRows : statementRows;
  const saleReferencesForDay = (day: string) => Array.from(new Set(statementRows.filter(row => row.entry_date === day && row.reference_type === 'sale' && row.reference_number).map(row => row.reference_number!)));
  const printPartyStatement = () => {
    if (!statementPrintRef.current || !partyStmt || !partyId || loadedReportScope !== reportScope || loading || reportError) return;
    setStatementPrintError('');
    const popup = window.open('', '_blank', 'width=1000,height=750');
    if (!popup) { setStatementPrintError(isAr ? 'تعذر فتح نافذة الطباعة. اسمح بالنوافذ المنبثقة وحاول مجددًا.' : 'Could not open print window. Allow pop-ups and try again.'); return; }
    popup.opener = null;
    const doc = popup.document;
    doc.documentElement.dir = isAr ? 'rtl' : 'ltr';
    doc.title = isAr ? 'كشف حساب' : 'Account statement';
    const style = doc.createElement('style');
    style.textContent = '@page{size:A4;margin:12mm}body{font:12px Arial,sans-serif;color:#111}table{width:100%;border-collapse:collapse}th,td{border:1px solid #bbb;padding:6px;text-align:start}thead{display:table-header-group}tr{break-inside:avoid}a{color:inherit;text-decoration:none}button,select{display:none}';
    doc.head.appendChild(style);
    const header = doc.createElement('h1');
    header.textContent = doc.title + ' — ' + (partyList.find(p => p.id === partyId)?.name || '') + ' — ' + from + ' / ' + to;
    doc.body.appendChild(header);
    if (!history.unlimited) {
      const notice = doc.createElement('p');
      notice.textContent = isAr ? 'البيانات مقيدة بصلاحية التاريخ' : 'History access is restricted';
      doc.body.appendChild(notice);
    }
    doc.body.appendChild(doc.importNode(statementPrintRef.current, true));
    popup.focus();
    popup.print();
  };
  const movementLabel = (type: string | null | undefined) => {
    const labels: Record<string, [string, string]> = {
      sale: ['مبيعات', 'Sale'],
      purchase: ['مشتريات', 'Purchase'],
      expense: ['مصروف', 'Expense'],
      expense_reversal: ['عكس مصروف', 'Expense reversal'],
      customer_payment: ['تحصيل عميل', 'Customer payment'],
      supplier_payment: ['سداد مورد', 'Supplier payment'],
      treasury_transfer: ['تحويل خزينة', 'Treasury transfer'],
      transfer: ['تحويل', 'Transfer'],
      refund: ['مرتجع', 'Refund'],
      manual: ['قيد يدوي', 'Manual journal'],
    };
    const pair = labels[String(type || '')];
    return pair ? pair[isAr ? 0 : 1] : (type || '-');
  };

  return (
    <DesignSurface testId="financial-reports-page">
      <div className={hideViewPicker ? 'report-actions-only' : undefined}><DesignPageHeader title={t('financialReports')} actions={<Button variant="outline" size="sm" disabled={loading || !!reportError || !!fiscalReview || !!fiscalArchive || loadedReportScope !== reportScope} onClick={exportData}><Download className="w-4 h-4" /> {t('exportExcel')}</Button>} /></div>

      {!history.unlimited && (
        <div className="mb-3 rounded-xl border border-ui-warning/30 bg-ui-warning-soft px-4 py-3 text-sm text-ui-warning">
          {isAr
            ? 'الأرقام المالية المعروضة مقيدة بصلاحية التاريخ: آخر 7 أيام كاملة، وما قبلها حسب سياسة العرض. لا تعتبر أرقام الفترات القديمة إجمالي الفرع الكامل إلا مع صلاحية عرض التاريخ بالكامل.'
            : 'Financial figures are history-permission scoped: the last 7 days are complete, while older periods follow the visibility policy. Older-period figures are not the full branch totals unless full-history access is granted.'}
        </div>
      )}

      <div className="mb-2">
        <CompactReportToolbar
          lang={lang}
          summary={<>
            <span className="font-semibold text-ui-text">{periodView ? <bdi>{from} – {to}</bdi> : <>{t('asOf')}: <bdi>{to}</bdi></>}</span>
            {(view === 'treasury_statement' && !treasuryId || view === 'inventory_movement' && !inventoryItemId || view === 'party_statement' && !partyId) &&
              <span>{isAr ? 'اختَر تفاصيل التقرير من الفلاتر' : 'Choose report details in Filters'}</span>}
          </>}
          actions={<>
            <Button size="sm" data-testid="financial-run-report" disabled={loading || !effectiveBranchFilter || (['ledger', 'treasury_statement', 'inventory_movement', 'party_statement'].includes(view) && loadedSelectorContextKey !== selectorContextKey)} onClick={() => void load()}>{isAr ? 'عرض التقرير' : 'Run report'}</Button>
            <Button size="sm" variant="outline" disabled={loading || loadedReportScope !== reportScope} onClick={() => { clearReportRequestCache(); void load(); }}>{isAr ? 'تحديث التقرير' : 'Refresh report'}</Button>
          </>}
        >
        <DesignPanel testId="financial-reports-filters" className="ui-accent-finance">
        <div className="flex flex-col gap-2">
          {!hideViewPicker && (
            <div className="flex flex-wrap gap-2">
              {views.map((v) => (
                <button key={v.key} data-report-type={v.key} onClick={() => setView(v.key)}
                  className={`flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium transition-colors ${view === v.key ? 'bg-brand-600 text-white' : 'bg-ui-page-alt text-ui-muted hover:bg-ui-page-alt dark:hover:bg-ui-page-alt'}`}>
                  {v.icon} {v.label}
                </button>
              ))}
            </div>
          )}
          <div className="grid min-w-0 grid-cols-1 items-end gap-2 min-[360px]:grid-cols-2 sm:grid-cols-3 xl:grid-cols-6">
            {periodView && <Input label={t('from')} type="date" value={from} min={history.minDate} onChange={(e) => setFrom(history.clampRange(e.target.value, to).from)} />}
            <Input label={periodView ? t('to') : t('asOf')} type="date" value={to} onChange={(e) => { const allowed = history.clampRange(from, e.target.value); setFrom(allowed.from); setTo(allowed.to); }} />
            {view === 'ledger' && accounts.length > 0 && (
              <Select label={t('accountName')} value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">{t('allAccounts')}</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} - {isAr ? a.name : (a.name_en || a.name)}</option>)}
              </Select>
            )}
            {view === 'treasury_statement' && (
              <Select label={isAr ? 'الحساب' : 'Account'} value={treasuryId} onChange={(e) => setTreasuryId(e.target.value)}>
                <option value="">{isAr ? 'اختر البنك أو الخزنة' : 'Select bank or treasury'}</option>
                {treasuryAccounts.map((a) => <option key={a.id} value={a.id}>{a.account_name} · {a.kind === 'bank' ? (isAr ? 'بنك' : 'Bank') : (isAr ? 'خزنة' : 'Cash')}</option>)}
              </Select>
            )}
            {view === 'inventory_movement' && (
              <>
                <Select label={isAr ? 'نوع الصنف' : 'Item type'} value={inventoryItemType} onChange={(e) => { setInventoryItemType(e.target.value as 'product' | 'raw_material'); setInventoryItemId(''); }}>
                  <option value="product">{isAr ? 'منتج' : 'Product'}</option>
                  <option value="raw_material">{isAr ? 'خامة' : 'Raw material'}</option>
                </Select>
                <Select label={isAr ? 'الصنف' : 'Item'} value={inventoryItemId} onChange={(e) => setInventoryItemId(e.target.value)}>
                  <option value="">{isAr ? 'اختر الصنف' : 'Select item'}</option>
                  {inventoryItems.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </Select>
                <Select label={t('warehouse')} value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                  <option value="">{isAr ? 'كل المخازن' : 'All warehouses'}</option>
                  {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                </Select>
              </>
            )}
            {view === 'party_statement' && (
              <>
                <Select label={t('referenceType')} value={partySide} onChange={(e) => { setPartySide(e.target.value as 'ar' | 'ap'); setPartyId(''); }}>
                  <option value="ar">{t('customer')}</option>
                  <option value="ap">{t('supplier')}</option>
                </Select>
                <Select label={t('selectParty')} value={partyId} onChange={(e) => setPartyId(e.target.value)}>
                  <option value="">{t('selectParty')}</option>
                  {partyList.map((p) => <option key={p.id} value={p.id}>{isAr ? p.name : p.name}</option>)}
                </Select>
              </>
            )}
          </div>
        </div>
        </DesignPanel>
        </CompactReportToolbar>
      </div>
      <p className="mb-3 text-xs text-ui-muted">{isAr ? 'تتشارك الصفحات النتائج المتطابقة لمدة دقيقة. اضغط تحديث التقرير لطلب أحدث البيانات.' : 'Identical results are shared for up to one minute. Refresh report requests the latest data.'}</p>
      {!!selectorError && <div role="alert" className="rounded border border-ui-border p-3">{isAr ? 'تعذر تحميل خيارات التقرير؛ القائمة الفارغة لا تعني عدم وجود بيانات.' : 'Report options could not load; an empty list does not mean there are no records.'} {userFacingErrorMessage(selectorError, lang)} <Button size="sm" onClick={() => setSelectorRetry(value => value + 1)}>{isAr ? 'إعادة المحاولة' : 'Retry'}</Button></div>}
      {!!reportError && <div role="alert" className="rounded border border-ui-border p-3">{reportError instanceof Error && reportError.message.includes('FISCAL_PERIOD_FINANCIAL_ARCHIVE_REQUIRED')?(isAr?'لا يمكن عرض رصيد مختلط للفترتين قبل اعتماد مصادر الافتتاح.':'A mixed-period balance cannot be shown until opening sources are certified.'):userFacingErrorMessage(reportError, lang)} <Button size="sm" onClick={() => void load()}>{isAr ? 'إعادة المحاولة' : 'Retry'}</Button></div>}
      {reportError ? null : !loading && loadedReportScope !== reportScope ? (
        <DesignPanel testId="financial-reports-idle"><p className="py-12 text-center text-ui-subtle">{isAr ? 'اختر الفترة واضغط عرض التقرير' : 'Choose filters and run the report.'}</p></DesignPanel>
      ) : loading ? (
        <DesignPanel testId="financial-reports-loading"><div className="flex items-center justify-center py-12"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-600" /></div></DesignPanel>
      ) : !effectiveBranchFilter ? (
        <DesignPanel testId="financial-reports-placeholder"><div className="text-center py-12 text-ui-subtle text-sm">{t('filterByBranch')}</div></DesignPanel>
      ) : fiscalArchive ? (
        <DesignPanel testId="fiscal-recorded-financial-archive">
          <p className="font-semibold">{isAr?'المصدر المحفوظ للفترة':'Recorded period source'}</p>
          {fiscalArchive.mode==='ledger' ? <><p role="status">{isAr?'قيود محفوظة بحسب تاريخ التسجيل؛ الرصيد الأول والأخير والإجمالي الكامل غير معتمدة.':'Archived recorded posting dates; opening, closing and complete balance are not certified.'}</p>
            {!fiscalArchive.archive_available?<p>{fiscalArchive.source_status==='FISCAL_GL_SOURCE_CONTRADICTION'?(isAr?'تعارض في القيود المسجلة يمنع اعتماد الأرشيف.':'A contradiction in recorded journal sources prevents archive review.'):fiscalArchive.source_status==='FISCAL_GL_NEW_SOURCE_NOT_BOUND'?(isAr?'لم تُربط قيود الفترة الجديدة بمصادر افتتاح معتمدة.':'New-period journals are not yet bound to verified openings.'):(isAr?'لا يوجد أرشيف مطابق مرتبط بهذه الفترة.':'No bound archive exists for this period.')}</p>:
            <><p>{isAr?'تعارضات التواريخ المسجلة:':'Recorded date conflicts:'} {fiscalArchive.date_conflicts??'—'}</p>
            <div className="overflow-x-auto"><table className="whitespace-nowrap w-full text-sm"><thead><tr><th>{t('date')}</th><th>{isAr?'القيد':'Entry'}</th><th>{t('accountName')}</th><th>{accountingDebitLabel}</th><th>{accountingCreditLabel}</th></tr></thead><tbody>
              {(fiscalArchive.rows??[]).map((r,i)=><tr key={i}><td>{r.entry_date}</td><td>{r.entry_number}</td><td>{r.account_code} {r.account_name}</td><td>{formatFinancialCurrency(r.debit,currency,lang)}</td><td>{formatFinancialCurrency(r.credit,currency,lang)}</td></tr>)}
            </tbody></table></div></>}
          </>:<><p role="status">{isAr?'الكميات والقيم تخص التشغيلات المثبتة فقط، وليست جردًا فعليًا أو رصيد المخزون الكامل.':'Quantities and values cover proved lots only, not a physical count or full inventory balance.'}</p>
            <dl className="grid grid-cols-2 gap-2"><dt>{isAr?'تشغيلات مرشحة':'Candidate lots'}</dt><dd>{fiscalArchive.candidate_lots??'—'}</dd><dt>{isAr?'غير مغطاة':'Not covered'}</dt><dd>{fiscalArchive.candidate_lots_without_selected_proof??'—'}</dd>
              <dt>{isAr?'كمية سابقة مثبتة جزئيًا':'Known selected old quantity'}</dt><dd>{fiscalArchive.known_old_quantity??'—'}</dd><dt>{isAr?'قيمة سابقة مثبتة جزئيًا':'Known selected old value'}</dt><dd>{fiscalArchive.known_old_value==null?'—':formatFinancialCurrency(fiscalArchive.known_old_value,currency,lang)}</dd>
              <dt>{isAr?'كمية جديدة مثبتة جزئيًا':'Known selected new quantity'}</dt><dd>{fiscalArchive.known_new_quantity??'—'}</dd><dt>{isAr?'قيمة جديدة مثبتة جزئيًا':'Known selected new value'}</dt><dd>{fiscalArchive.known_new_value==null?'—':formatFinancialCurrency(fiscalArchive.known_new_value,currency,lang)}</dd></dl>
            {fiscalArchive.recorded_terminal_stock&&<section data-testid="fiscal-recorded-terminal-stock" className="mt-3 rounded border border-ui-border p-2">
              <p className="font-semibold">{isAr?'رصيد نهاية الفترة من المصدر المثبت':'Terminal stock from recorded source'}</p>
              {fiscalArchive.recorded_terminal_stock.success===true&&fiscalArchive.recorded_terminal_stock.receipt_bound===true&&fiscalArchive.recorded_terminal_stock.complete===false&&fiscalArchive.recorded_terminal_stock.current_balance===false&&fiscalArchive.recorded_terminal_stock.physical_count_verified===false?<>
               <dl className="grid grid-cols-2 gap-2"><dt>{isAr?'تاريخ نهاية الفترة':'Terminal date'}</dt><dd>{fiscalArchive.recorded_terminal_stock.terminal_date}</dd><dt>{isAr?'كمية نهاية الفترة':'Terminal quantity'}</dt><dd>{fiscalArchive.recorded_terminal_stock.terminal_quantity??'—'}</dd><dt>{isAr?'القيمة المسجلة لنهاية الفترة':'Recorded terminal value'}</dt><dd>{fiscalArchive.recorded_terminal_stock.terminal_recorded_value==null?'—':(fiscalArchive.recorded_terminal_stock.recorded_currency?formatFinancialCurrency(fiscalArchive.recorded_terminal_stock.terminal_recorded_value,fiscalArchive.recorded_terminal_stock.recorded_currency,lang):String(fiscalArchive.recorded_terminal_stock.terminal_recorded_value)+(isAr?' (العملة غير مسجلة)':' (Currency not recorded)'))}</dd><dt>{isAr?'تاريخ بداية الفترة التالية':'Next opening date'}</dt><dd>{fiscalArchive.recorded_terminal_stock.opening_date}</dd></dl>
               {fiscalArchive.period_side==='new'&&<p>{isAr?'حركة الكمية المرصودة عند إعداد الأرشيف':'Quantity movement at archive observation'}: {fiscalArchive.recorded_terminal_stock.new_movement_quantity_as_observed??'—'} · {isAr?'الكمية عند الرصد':'Quantity at observation'}: {fiscalArchive.recorded_terminal_stock.quantity_as_observed??'—'}</p>}
               <p>{isAr?'هذا مصدر ثابت للفترة وليس الجرد الفعلي أو رصيد اليوم. القيمة الناقصة لا تعامل كصفر.':'This is a fixed period source, not physical count or today’s balance. Missing value is not zero.'}</p></>:<p>{isAr?'مصدر رصيد نهاية الفترة غير مثبت لهذا الصنف والمخزن.':'Terminal stock evidence is unavailable for this item and warehouse.'}</p>}
            </section>}
            {fiscalArchive.recorded_raw_count_movement&&<section data-testid="fiscal-recorded-raw-count-movement" className="mt-3 rounded border border-ui-border p-2">
              <p>{isAr?'حركات جرد الخام المسجلة بسعر آخر اعتماد':'Recorded raw count movements at last approved price'}</p>
              {fiscalArchive.recorded_raw_count_movement.success===true&&fiscalArchive.recorded_raw_count_movement.recorded_count_available===true&&fiscalArchive.recorded_raw_count_movement.opening_assessed===false&&fiscalArchive.recorded_raw_count_movement.full_balance===false&&fiscalArchive.recorded_raw_count_movement.approved_price_basis===true?<>
               <p>{isAr?'عدد الجرد':'Count documents'}: {fiscalArchive.recorded_raw_count_movement.recorded_count_documents??'—'} · {isAr?'فرق الكمية المسجل':'Recorded quantity change'}: {fiscalArchive.recorded_raw_count_movement.recorded_quantity_delta==null?'—':fiscalArchive.recorded_raw_count_movement.recorded_quantity_delta===0?'0':formatQuantity(fiscalArchive.recorded_raw_count_movement.recorded_quantity_delta)} · {isAr?'قيمة حركة الجرد بسعر الاعتماد':'Approved-price movement value'}: {fiscalArchive.recorded_raw_count_movement.recorded_approved_movement_value==null?'—':formatFinancialCurrency(fiscalArchive.recorded_raw_count_movement.recorded_approved_movement_value,currency,lang)}</p>
               {typeof fiscalArchive.recorded_raw_count_movement.recorded_zero_net_documents==='number'&&fiscalArchive.recorded_raw_count_movement.recorded_zero_net_documents>0&&<p>{isAr?'جرد بصافي فرق صفري دون قيد جديد':'Zero-net count documents with no new journal'}: {fiscalArchive.recorded_raw_count_movement.recorded_zero_net_documents}</p>}
               <p>{isAr?'قيمة الحركة ليست رصيد المخزون أو قيمته النهائية.':'The movement value is not the full stock quantity or ending valuation.'}</p></>:<p>{isAr?'لا توجد حركة جرد مثبتة بالكامل في النطاق المحدد. لم يُفترض صفر أو رصيد نهائي.':'No fully proved count movement in this scope. No zero or ending stock balance was inferred.'}</p>}
            </section>}
            {fiscalArchive.recorded_product_waste_movement&&<section data-testid="fiscal-recorded-product-waste-movement" className="mt-3 rounded border border-ui-border p-2">
              <p>{isAr?'حركة الهالك المسجلة بتكلفة FIFO':'Recorded FIFO waste movement'}</p>
              {fiscalArchive.recorded_product_waste_movement.success===true&&fiscalArchive.recorded_product_waste_movement.recorded_waste_available===true&&fiscalArchive.recorded_product_waste_movement.opening_assessed===false&&fiscalArchive.recorded_product_waste_movement.full_balance===false&&fiscalArchive.recorded_product_waste_movement.gl_posted===false?<>
                <p>{isAr?'عدد المستندات':'Documents'}: {fiscalArchive.recorded_product_waste_movement.recorded_waste_documents??'—'} · {isAr?'الكمية المستبعدة':'Removed quantity'}: {fiscalArchive.recorded_product_waste_movement.recorded_quantity_removed==null?'—':formatQuantity(fiscalArchive.recorded_product_waste_movement.recorded_quantity_removed)} · {isAr?'قيمة التكلفة المسجلة':'Recorded FIFO value'}: {fiscalArchive.recorded_product_waste_movement.recorded_fifo_value==null?'—':formatFinancialCurrency(fiscalArchive.recorded_product_waste_movement.recorded_fifo_value,currency,lang)}</p>
                <p>{isAr?'حركة مخزون مثبتة وليست قيدًا ماليًا أو رصيدًا نهائيًا.':'This is recorded inventory movement, not a journal or ending balance.'}</p></>:<p>{isAr?'لا توجد حركة هالك مثبتة بالكامل في هذا النطاق. لم يُفترض صفر أو رصيد نهائي.':'No fully proved waste movement in this scope. No zero or ending balance was inferred.'}</p>}
            </section>}
            {fiscalArchive.recorded_procurement_grn_movement&&<section data-testid="fiscal-recorded-procurement-grn-movement" className="mt-3 rounded border border-ui-border p-2">
              <p>{isAr?'استلامات أوامر الشراء المثبتة':'Recorded purchase order receipts'}</p>
              {fiscalArchive.recorded_procurement_grn_movement.success===true&&fiscalArchive.recorded_procurement_grn_movement.recorded_receipt_available===true&&fiscalArchive.recorded_procurement_grn_movement.opening_assessed===false&&fiscalArchive.recorded_procurement_grn_movement.full_balance===false?<>
               <p>{isAr?'عدد الاستلامات':'Receipt documents'}: {fiscalArchive.recorded_procurement_grn_movement.recorded_receipts??'—'} · {isAr?'الاستلامات النهائية':'Completion receipts'}: {fiscalArchive.recorded_procurement_grn_movement.completed_receipts??'—'} · {isAr?'الكمية المستلمة':'Received quantity'}: {fiscalArchive.recorded_procurement_grn_movement.recorded_quantity==null?'—':formatQuantity(fiscalArchive.recorded_procurement_grn_movement.recorded_quantity)} · {isAr?'قيمة الاستلام':'Recorded receipt value'}: {fiscalArchive.recorded_procurement_grn_movement.recorded_value==null?'—':formatFinancialCurrency(fiscalArchive.recorded_procurement_grn_movement.recorded_value,currency,lang)}</p>
               <p>{isAr?'الاستلام الجزئي حركة مخزون، وليس بالضرورة قيد مورد مكتملًا. لا يمثل رصيدًا نهائيًا.':'A partial receipt records stock movement, not necessarily a completed payable. This is not an ending stock balance.'}</p></>:<p>{isAr?'لا توجد حركة استلام مثبتة بالكامل في النطاق المحدد. لم يُفترض صفر أو رصيد نهائي.':'No fully proved receipt movement in this scope. No zero or ending balance was inferred.'}</p>}
            </section>}
            {fiscalArchive.recorded_raw_direct_adjustment_movement&&<section data-testid="fiscal-recorded-raw-direct-adjustment-movement" className="mt-3 rounded border border-ui-border p-2">
              <p>{isAr?'التسويات المباشرة المسجلة بسعر آخر اعتماد':'Recorded direct raw adjustments at last approved price'}</p>
              {fiscalArchive.recorded_raw_direct_adjustment_movement.success===true&&fiscalArchive.recorded_raw_direct_adjustment_movement.recorded_adjustment_available===true&&fiscalArchive.recorded_raw_direct_adjustment_movement.opening_assessed===false&&fiscalArchive.recorded_raw_direct_adjustment_movement.full_balance===false&&fiscalArchive.recorded_raw_direct_adjustment_movement.approved_price_basis===true?<>
               <p>{isAr?'عدد التسويات':'Adjustment documents'}: {fiscalArchive.recorded_raw_direct_adjustment_movement.recorded_adjustment_documents??'—'} · {isAr?'فرق الكمية المسجل':'Recorded quantity change'}: {fiscalArchive.recorded_raw_direct_adjustment_movement.recorded_quantity_delta==null?'—':fiscalArchive.recorded_raw_direct_adjustment_movement.recorded_quantity_delta===0?'0':formatQuantity(fiscalArchive.recorded_raw_direct_adjustment_movement.recorded_quantity_delta)} · {isAr?'قيمة الحركة المعتمدة':'Approved-price movement value'}: {fiscalArchive.recorded_raw_direct_adjustment_movement.recorded_approved_movement_value==null?'—':formatFinancialCurrency(fiscalArchive.recorded_raw_direct_adjustment_movement.recorded_approved_movement_value,currency,lang)}</p>
               <p>{isAr?'قيمة الحركة ليست رصيد المخزون أو قيمته النهائية.':'The movement value is not the full stock quantity or ending valuation.'}</p></>:<p>{isAr?'لا توجد تسوية مثبتة بالكامل في النطاق المحدد. لم يُفترض صفر أو رصيد نهائي.':'No fully proved adjustment in this scope. No zero or ending balance was inferred.'}</p>}
            </section>}

          </>}
        </DesignPanel>
      ) : fiscalReview ? (
        <DesignPanel testId="fiscal-obligation-review">
          <p className="font-semibold">{isAr?'مديونيات الفترة من المصادر المرتبطة بالإغلاق فقط':'Period obligations from bound closing sources only'}</p>
          <p role="status">{isAr?'الأرقام أدناه تخص المستندات التي أمكن إثباتها فقط، وليست إجمالي المديونية. لم تُفترض أصفار ولم تُجمع الفترتان.':'Amounts below cover only proved documents, not the full outstanding balance. No zero is inferred and periods are not combined.'}</p>
          <table className="w-full text-sm"><thead><tr><th>{isAr?'النوع':'Side'}</th><th>{isAr?'مستندات مرشحة':'Candidate records'}</th><th>{isAr?'غير مغطاة':'Not covered'}</th><th>{isAr?'مستحق سابق مثبت جزئيًا':'Known selected old due'}</th><th>{isAr?'مستحق جديد مثبت جزئيًا':'Known selected new due'}</th><th>{isAr?'الإجمالي الكامل':'Full outstanding'}</th></tr></thead>
            <tbody>{(['ar','ap'] as const).map(side=>{const a=fiscalReview.accounts?.[side];if(!a)return null;
              const amount=(n:number|null)=>n===null?'—':formatFinancialCurrency(n,currency,lang);
              return <tr key={side}><td>{side==='ar'?(isAr?'العملاء':'Customers'):(isAr?'الموردون':'Suppliers')}</td>
                <td>{a.candidate_records??'—'}</td><td>{a.candidate_records_without_selected_proof??'—'}</td><td>{amount(a.known_selected_old_due)}</td>
                <td>{amount(a.known_selected_new_due)}</td><td>{isAr?'لم يكتمل التحقق':'Not fully verified'}</td></tr>;
            })}</tbody>
          </table>
        </DesignPanel>
      ) : view === 'trial_balance' ? (
        <Card className="p-4">
          <div className="flex items-center gap-2 mb-6">
            {tbSummary?.balanced ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-semibold bg-ui-success-soft text-ui-success  dark:text-ui-success"><BadgeCheck className="w-4 h-4" /> {t('balanced')}</span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-semibold bg-ui-danger-soft text-ui-danger"><BadgeAlert className="w-4 h-4" /> {t('notBalanced')}</span>
            )}
          </div>
          <div className="report-grid">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ui-border">
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('accountCode')}</th>
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('accountName')}</th>
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('accountType')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{accountingDebitLabel}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{accountingCreditLabel}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('balance')}</th>
                </tr>
              </thead>
              <tbody>
                {tb.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-ui-subtle">{t('noData')}</td></tr>}
                {tb.map((r) => (
                  <tr key={r.code} className="border-b border-ui-border hover:bg-ui-page-alt/50">
                    <td className="px-4 py-3 font-mono text-ui-text">{r.code}</td>
                    <td className="px-4 py-3 text-ui-text">{isAr ? r.name : (r.name_en || r.name)}</td>
                    <td className="px-4 py-3 text-ui-subtle dark:text-ui-subtle">{r.account_type}</td>
                    <td className="px-4 py-3 text-end text-ui-text">{r.debit > 0 ? formatCurrency(r.debit, currency, lang) : '-'}</td>
                    <td className="px-4 py-3 text-end text-ui-text">{r.credit > 0 ? formatCurrency(r.credit, currency, lang) : '-'}</td>
                    <td className={`px-4 py-3 text-end font-semibold ${r.balance < 0 ? 'text-ui-danger' : 'text-ui-text'}`}>{formatCurrency(r.balance, currency, lang)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                {tb.length > 0 && (
                  <tr className="bg-ui-page-alt/60 font-semibold text-ui-text">
                    <td className="px-4 py-3" colSpan={3}>{t('total')}</td>
                    <td className="px-4 py-3 text-end">{formatCurrency(tbTotals.debit, currency, lang)}</td>
                    <td className="px-4 py-3 text-end">{formatCurrency(tbTotals.credit, currency, lang)}</td>
                    <td className="px-4 py-3 text-end">{formatCurrency(tbTotals.debit - tbTotals.credit, currency, lang)}</td>
                  </tr>
                )}
              </tfoot>
            </table>
          </div>
        </Card>
      ) : view === 'ledger' ? (
        <Card className="p-4">
          <div className="report-grid">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ui-border">
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('date')}</th>
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('entryNumber')}</th>
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('description')}</th>
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('reference')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{accountingDebitLabel}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{accountingCreditLabel}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('balance')}</th>
                </tr>
              </thead>
              <tbody>
                {gl.length === 0 && <tr><td colSpan={7} className="px-4 py-8 text-center text-ui-subtle">{t('noData')}</td></tr>}
                {gl.map((r) => (
                  <tr key={r.line_id} className="border-b border-ui-border hover:bg-ui-page-alt/50">
                    <td className="px-4 py-3 text-ui-text">{r.entry_date}</td>
                    <td className="px-4 py-3 font-mono text-ui-text">{r.entry_number}</td>
                    <td className="px-4 py-3 text-ui-text">{r.description || '-'}</td>
                    <td className="px-4 py-3 text-ui-subtle dark:text-ui-subtle">{r.reference_number || '-'}</td>
                    <td className="px-4 py-3 text-end text-ui-text">{r.debit > 0 ? formatCurrency(r.debit, currency, lang) : '-'}</td>
                    <td className="px-4 py-3 text-end text-ui-text">{r.credit > 0 ? formatCurrency(r.credit, currency, lang) : '-'}</td>
                    <td className="px-4 py-3 text-end font-semibold text-ui-text">{formatCurrency(r.balance, currency, lang)}</td>
                  </tr>
                ))}
              </tbody>
              {footer([t('total'),'','','',sum(gl,row=>row.debit),sum(gl,row=>row.credit),gl.length ? gl[gl.length-1].balance : null])}
            </table>
          </div>
        </Card>
      ) : view === 'treasury_statement' ? (
        <Card className="p-4">
          {treasuryStmt && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-5">
                {summaryCard(isAr ? 'رصيد أول المدة' : 'Opening balance', treasuryStmt.opening_balance)}
                {summaryCard(isAr ? 'إجمالي الوارد' : 'Total inflow', treasuryStmt.total_inflow, 'text-ui-success')}
                {summaryCard(isAr ? 'إجمالي المنصرف' : 'Total outflow', treasuryStmt.total_outflow, 'text-ui-danger')}
                {summaryCard(isAr ? 'رصيد آخر المدة' : 'Closing balance', treasuryStmt.closing_balance)}
              </div>
              <p className="text-sm text-ui-muted mb-3">{isAr ? 'هذا كشف حركة مفهوم للبنك أو الخزنة: الوارد يزيد الرصيد والمنصرف يخفضه. لا توجد تسمية Credit كطريقة دفع.' : 'Readable bank/treasury movement: inflow increases balance and outflow decreases it.'}</p>
              <div className="report-grid">
                <table className="w-full text-sm">
                  <thead><tr className="border-b border-ui-border">
                    <th className="px-3 py-3 text-start">{t('date')}</th>
                    <th className="px-3 py-3 text-start">{isAr ? 'المصدر' : 'Source'}</th>
                    <th className="px-3 py-3 text-start">{t('reference')}</th>
                    <th className="px-3 py-3 text-start">{t('description')}</th>
                    <th className="px-3 py-3 text-end">{isAr ? 'وارد' : 'Inflow'}</th>
                    <th className="px-3 py-3 text-end">{isAr ? 'منصرف' : 'Outflow'}</th>
                    <th className="px-3 py-3 text-end">{t('balance')}</th>
                  </tr></thead>
                  <tbody>
                    {treasuryStmt.rows.length === 0 && <tr><td colSpan={7} className="px-4 py-8 text-center text-ui-subtle">{t('noData')}</td></tr>}
                    {treasuryStmt.rows.map((r) => <tr key={String(r.line_id)} className="border-b border-ui-border">
                      <td className="px-3 py-3">{formatDate(r.entry_date, lang)}</td>
                      <td className="px-3 py-3">{movementLabel(r.reference_type)}</td>
                      <td className="px-3 py-3">{r.reference_number || '-'}</td>
                      <td className="px-3 py-3">{r.description || r.note || '-'}</td>
                      <td className="px-3 py-3 text-end text-ui-success">{r.inflow > 0 ? formatCurrency(r.inflow, currency, lang) : '-'}</td>
                      <td className="px-3 py-3 text-end text-ui-danger">{r.outflow > 0 ? formatCurrency(r.outflow, currency, lang) : '-'}</td>
                      <td className="px-3 py-3 text-end font-semibold">{formatCurrency(r.balance, currency, lang)}</td>
                    </tr>)}
                  </tbody>
              {footer([t('total'),'','','',treasuryStmt.total_inflow,treasuryStmt.total_outflow,treasuryStmt.closing_balance])}
                </table>
              </div>
            </>
          )}
        </Card>
      ) : view === 'inventory_movement' ? (
        <Card className="p-4">
          {inventoryStmt && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-5">
                <div className="bg-ui-page-alt/60 rounded-xl p-4"><p className="text-xs text-ui-subtle">{isAr ? 'رصيد أول المدة' : 'Opening qty'}</p><p className="text-lg font-bold mt-1">{inventoryStmt.opening_quantity}</p></div>
                <div className="bg-ui-page-alt/60 rounded-xl p-4"><p className="text-xs text-ui-subtle">{isAr ? 'إجمالي الوارد' : 'Total in'}</p><p className="text-lg font-bold mt-1 text-ui-success">{inventoryStmt.total_in}</p></div>
                <div className="bg-ui-page-alt/60 rounded-xl p-4"><p className="text-xs text-ui-subtle">{isAr ? 'إجمالي المنصرف' : 'Total out'}</p><p className="text-lg font-bold mt-1 text-ui-danger">{inventoryStmt.total_out}</p></div>
                <div className="bg-ui-page-alt/60 rounded-xl p-4"><p className="text-xs text-ui-subtle">{isAr ? 'الرصيد الحالي للفترة' : 'Closing qty'}</p><p className="text-lg font-bold mt-1">{inventoryStmt.closing_quantity}</p></div>
              </div>
              <div className="report-grid">
                <table className="w-full text-sm">
                  <thead><tr className="border-b border-ui-border">
                    <th className="px-3 py-3 text-start">{t('date')}</th>
                    <th className="px-3 py-3 text-start">{isAr ? 'نوع الحركة' : 'Movement'}</th>
                    <th className="px-3 py-3 text-start">{t('warehouse')}</th>
                    <th className="px-3 py-3 text-start">{t('reference')}</th>
                    <th className="px-3 py-3 text-end">{isAr ? 'وارد' : 'In'}</th>
                    <th className="px-3 py-3 text-end">{isAr ? 'منصرف' : 'Out'}</th>
                    <th className="px-3 py-3 text-end">{t('balance')}</th>
                    <th className="px-3 py-3 text-end">{t('unitCost')}</th>
                  </tr></thead>
                  <tbody>
                    {inventoryStmt.rows.length === 0 && <tr><td colSpan={8} className="px-4 py-8 text-center text-ui-subtle">{t('noData')}</td></tr>}
                    {inventoryStmt.rows.map((r) => <tr key={String(r.id)} className="border-b border-ui-border">
                      <td className="px-3 py-3">{formatDate(r.created_at, lang)}</td>
                      <td className="px-3 py-3">{r.entry_type}</td>
                      <td className="px-3 py-3">{r.warehouse_name || '-'}</td>
                      <td className="px-3 py-3">{r.reference_number || '-'}</td>
                      <td className="px-3 py-3 text-end text-ui-success">{r.in_qty > 0 ? r.in_qty : '-'}</td>
                      <td className="px-3 py-3 text-end text-ui-danger">{r.out_qty > 0 ? r.out_qty : '-'}</td>
                      <td className="px-3 py-3 text-end font-semibold">{r.balance}</td>
                      <td className="px-3 py-3 text-end">{formatCurrency(r.unit_cost, currency, lang)}</td>
                    </tr>)}
                  </tbody><tfoot><tr><td>{t('total')}</td><td></td><td></td><td></td><td>{inventoryStmt.total_in}</td><td>{inventoryStmt.total_out}</td><td>{inventoryStmt.closing_quantity}</td><td></td></tr></tfoot>
                </table>
              </div>
            </>
          )}
        </Card>
      ) : view === 'income' ? (
        <Card className="p-4">
          <p className="mb-3 text-sm text-ui-muted">{isAr ? 'الربح المحاسبي من القيود المرحلة. تكلفة الوصفات تقدير بالأسعار والوصفات الحالية وقد تختلف؛ التحصيل ورصيد الخزنة ليسا ربحًا.' : 'Accounting profit comes from posted journals. Recipe cost uses current prices and recipes and may differ; collections and treasury balances are not profit.'}</p>
          {income && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
              {summaryCard(t('revenue'), income.revenue)}
              {summaryCard(t('cogs'), income.cogs)}
              {summaryCard(t('grossProfit'), income.gross_profit, 'text-brand-600 dark:text-brand-400')}
              {summaryCard(t('netIncome'), income.net_income, income.net_income >= 0 ? 'text-ui-success dark:text-ui-success' : 'text-ui-danger')}
            </div>
          )}
          <div className="report-grid">
            <table className="w-full text-sm">
              <tbody>
                {incomeRows.map((r) => (
                  <tr key={r.label} className={`border-b border-ui-border ${r.bold ? 'bg-ui-page-alt/60' : ''}`}>
                    <td className="px-4 py-3 text-ui-text font-medium">{r.label}</td>
                    <td className={`px-4 py-3 text-end ${r.bold ? 'font-bold text-ui-text dark:text-white' : 'text-ui-text'}`}>{formatCurrency(r.value, currency, lang)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : view === 'balance_sheet' ? (
        <Card className="p-4">
          {sheet && (
            <>
              <div className="flex items-center gap-2 mb-6">
                {sheet.balanced ? (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-semibold bg-ui-success-soft text-ui-success  dark:text-ui-success"><BadgeCheck className="w-4 h-4" /> {t('balanced')}</span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-semibold bg-ui-danger-soft text-ui-danger"><BadgeAlert className="w-4 h-4" /> {t('notBalanced')}</span>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {summaryCard(t('assets'), sheet.assets)}
                {summaryCard(t('liabilities'), sheet.liabilities)}
                {summaryCard(t('equity'), sheet.equity)}
                {summaryCard(t('capital'), sheet.capital)}
                {summaryCard(t('retainedEarnings'), sheet.retained)}
                {summaryCard(t('netIncome'), sheet.net_income, 'text-brand-600 dark:text-brand-400')}
              </div>
            </>
          )}
        </Card>
      ) : view === 'ar_aging' ? (
        <Card className="p-4">
          <div className="report-grid">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ui-border">
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('customer')}</th>
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('phone')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('openBalance')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days30')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days60')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days90')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days90Plus')}</th>
                </tr>
              </thead>
              <tbody>
                {arAging.length === 0 && <tr><td colSpan={7} className="px-4 py-8 text-center text-ui-subtle">{t('noData')}</td></tr>}
                {arAging.map((r) => (
                  <tr key={r.customer_id} className="border-b border-ui-border hover:bg-ui-page-alt/50">
                    <td className="px-4 py-3 font-medium text-ui-text">{r.name}</td>
                    <td className="px-4 py-3 text-ui-subtle dark:text-ui-subtle">{r.phone || '-'}</td>
                    <td className="px-4 py-3 text-end font-semibold text-ui-danger">{formatCurrency(r.open_amount, currency, lang)}</td>
                    <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(r.bucket_0_30, currency, lang)}</td>
                    <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(r.bucket_31_60, currency, lang)}</td>
                    <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(r.bucket_61_90, currency, lang)}</td>
                    <td className={`px-4 py-3 text-end ${r.bucket_90_plus > 0 ? 'text-ui-danger font-semibold' : 'text-ui-text'}`}>{formatCurrency(r.bucket_90_plus, currency, lang)}</td>
                  </tr>
                ))}
              </tbody>
              {footer([t('total'),'',sum(arAging,row=>row.open_amount),sum(arAging,row=>row.bucket_0_30),sum(arAging,row=>row.bucket_31_60),sum(arAging,row=>row.bucket_61_90),sum(arAging,row=>row.bucket_90_plus)])}
            </table>
          </div>
        </Card>
      ) : view === 'ap_aging' ? (
        <Card className="p-4">
          <div className="report-grid">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ui-border">
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('supplier')}</th>
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('phone')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('openBalance')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days30')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days60')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days90')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days90Plus')}</th>
                </tr>
              </thead>
              <tbody>
                {apAging.length === 0 && <tr><td colSpan={7} className="px-4 py-8 text-center text-ui-subtle">{t('noData')}</td></tr>}
                {apAging.map((r) => (
                  <tr key={r.supplier_id} className="border-b border-ui-border hover:bg-ui-page-alt/50">
                    <td className="px-4 py-3 font-medium text-ui-text">{r.name}</td>
                    <td className="px-4 py-3 text-ui-subtle dark:text-ui-subtle">{r.phone || '-'}</td>
                    <td className="px-4 py-3 text-end font-semibold text-ui-danger">{formatCurrency(r.open_amount, currency, lang)}</td>
                    <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(r.bucket_0_30, currency, lang)}</td>
                    <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(r.bucket_31_60, currency, lang)}</td>
                    <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(r.bucket_61_90, currency, lang)}</td>
                    <td className={`px-4 py-3 text-end ${r.bucket_90_plus > 0 ? 'text-ui-danger font-semibold' : 'text-ui-text'}`}>{formatCurrency(r.bucket_90_plus, currency, lang)}</td>
                  </tr>
                ))}
              </tbody>
              {footer([t('total'),'',sum(apAging,row=>row.open_amount),sum(apAging,row=>row.bucket_0_30),sum(apAging,row=>row.bucket_31_60),sum(apAging,row=>row.bucket_61_90),sum(apAging,row=>row.bucket_90_plus)])}
            </table>
          </div>
        </Card>
      ) : view === 'aging_summary' ? (
        <Card className="p-4">
          {agingSummary && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                {summaryCard(t('arTotal'), agingSummary.ar_open, 'text-ui-info')}
                {summaryCard(t('apTotal'), agingSummary.ap_open, 'text-ui-warning')}
                <div className="bg-ui-page-alt/60 rounded-xl p-4">
                  <p className="text-xs font-medium text-ui-subtle dark:text-ui-subtle">{t('asOf')}</p>
                  <p className="text-lg font-bold mt-1 text-ui-text dark:text-white">{formatDate(agingSummary.as_of, lang)}</p>
                </div>
              </div>
              <div className="report-grid">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-ui-border">
                      <th className="px-4 py-3 text-start font-semibold text-ui-muted">{isAr ? 'البيان' : 'Description'}</th>
                      <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days30')}</th>
                      <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days60')}</th>
                      <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days90')}</th>
                      <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('days90Plus')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-ui-border">
                      <td className="px-4 py-3 font-medium text-ui-text">{t('arTotal')}</td>
                      <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(agingSummary.ar['0_30'], currency, lang)}</td>
                      <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(agingSummary.ar['31_60'], currency, lang)}</td>
                      <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(agingSummary.ar['61_90'], currency, lang)}</td>
                      <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(agingSummary.ar['90_plus'], currency, lang)}</td>
                    </tr>
                    <tr className="border-b border-ui-border">
                      <td className="px-4 py-3 font-medium text-ui-text">{t('apTotal')}</td>
                      <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(agingSummary.ap['0_30'], currency, lang)}</td>
                      <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(agingSummary.ap['31_60'], currency, lang)}</td>
                      <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(agingSummary.ap['61_90'], currency, lang)}</td>
                      <td className="px-4 py-3 text-end text-ui-text">{formatCurrency(agingSummary.ap['90_plus'], currency, lang)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </>
          )}
        </Card>
      ) : view === 'cash_flow' ? (
        <Card className="p-4">
          <p className="mb-4 text-sm text-ui-muted">{isAr ? 'ملخص من نفس القيود اليومية المستخدمة في كشف حساب البنك والخزنة. الوارد = مدين حساب الخزنة، والمنصرف = دائن حساب الخزنة.' : 'Summary from the same journal source used by bank/treasury statements.'}</p>
          <div className="report-grid">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ui-border">
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('accountName')}</th>
                  <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('accountType')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('inflow')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('outflow')}</th>
                  <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('netFlow')}</th>
                </tr>
              </thead>
              <tbody>
                {cashFlow.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-ui-subtle">{t('noData')}</td></tr>}
                {cashFlow.map((r) => (
                  <tr key={r.treasury_account_id} className="border-b border-ui-border hover:bg-ui-page-alt/50">
                    <td className="px-4 py-3 font-medium text-ui-text">{r.account_name}</td>
                    <td className="px-4 py-3 text-ui-subtle dark:text-ui-subtle">{r.account_type === 'cash' ? t('cash') : t('bank')}</td>
                    <td className="px-4 py-3 text-end text-ui-success dark:text-ui-success">{formatCurrency(r.inflow, currency, lang)}</td>
                    <td className="px-4 py-3 text-end text-ui-danger">{formatCurrency(r.outflow, currency, lang)}</td>
                    <td className={`px-4 py-3 text-end font-semibold ${r.net < 0 ? 'text-ui-danger' : 'text-ui-text'}`}>{formatCurrency(r.net, currency, lang)}</td>
                  </tr>
                ))}
              </tbody>
              {footer([t('total'),'',sum(cashFlow,row=>row.inflow),sum(cashFlow,row=>row.outflow),sum(cashFlow,row=>row.net)])}
            </table>
          </div>
        </Card>
      ) : (
        <Card className="p-4">
          {partyStmt && (
            <>
              <div className="flex flex-wrap gap-2 mb-4">
                <Button variant="outline" onClick={() => setStatementMode('movements')}>{isAr ? 'الحركات المالية' : 'Movements'}</Button>
                <Button variant="outline" onClick={() => setStatementMode('daily')}>{isAr ? 'إجمالي اليوم' : 'Daily totals'}</Button>
                <Button variant="outline" disabled={!partyId} onClick={printPartyStatement}>{isAr ? 'طباعة A4' : 'Print A4'}</Button>
                {partySide === 'ar' && partyId && can('sales.view') && <Link className="underline self-center" to={invoiceHref()}>{isAr ? 'فواتير الفترة' : 'Period invoices'}</Link>}
              </div>
              {statementPrintError && <p role="alert" className="mb-3 text-ui-danger">{statementPrintError}</p>}
              <div ref={statementPrintRef}>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
                {summaryCard(t('openingBalance'), partyStmt.opening)}
                {summaryCard(t('runningBalance'), partyStmt.rows.length ? partyStmt.rows[partyStmt.rows.length - 1].balance : partyStmt.opening)}
                <div className="bg-ui-page-alt/60 rounded-xl p-4">
                  <p className="text-xs font-medium text-ui-subtle dark:text-ui-subtle">{t('asOf')}</p>
                  <p className="text-lg font-bold mt-1 text-ui-text dark:text-white">{formatDate(to, lang)}</p>
                </div>
              </div>
              <div className="report-grid">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-ui-border">
                      <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('date')}</th>
                      <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('entryNumber')}</th>
                      <th className="px-4 py-3 text-start font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('description')}</th>
                      <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{accountingDebitLabel}</th>
                      <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{accountingCreditLabel}</th>
                      <th className="px-4 py-3 text-end font-semibold text-ui-muted text-xs uppercase tracking-wider">{t('balance')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {partyStmt.rows.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-ui-subtle">{t('noData')}</td></tr>}
                    {displayedStatementRows.map((r) => (
                      <tr key={r.line_id} className="border-b border-ui-border hover:bg-ui-page-alt/50">
                        <td className="px-4 py-3 text-ui-muted">{formatDate(r.entry_date, lang)}</td>
                        <td className="px-4 py-3 font-mono text-ui-text">{statementMode === 'daily' ? '—' : r.entry_number}</td>
                        <td className="px-4 py-3 text-ui-text">{statementMode === 'daily' ? (isAr ? 'إجمالي اليوم' : 'Daily total') : r.description || '-'}
                          {partySide === 'ar' && partyId && can('sales.view') && (statementMode === 'daily'
                            ? <><Link className="ms-2 underline" to={invoiceHref({ day: r.entry_date })}>{isAr ? 'فواتير بتاريخ اليوم (UTC)' : 'Day invoices'}</Link>{saleReferencesForDay(r.entry_date).map(reference => <Link key={reference} className="ms-2 underline" to={invoiceHref({ invoice: reference })}>{reference}</Link>)}</>
                            : r.reference_type === 'sale' && r.reference_number && <Link className="ms-2 underline" to={invoiceHref({ invoice: r.reference_number })}>{isAr ? 'عرض الفاتورة' : 'View invoice'}</Link>)}</td>
                        <td className="px-4 py-3 text-end text-ui-text">{r.debit > 0 ? formatCurrency(r.debit, currency, lang) : '-'}</td>
                        <td className="px-4 py-3 text-end text-ui-text">{r.credit > 0 ? formatCurrency(r.credit, currency, lang) : '-'}</td>
                        <td className="px-4 py-3 text-end font-semibold text-ui-text">{formatCurrency(r.balance, currency, lang)}</td>
                      </tr>
                    ))}
                  </tbody>
              {footer([t('total'),'','',sum(partyStmt.rows,row=>row.debit),sum(partyStmt.rows,row=>row.credit),partyStmt.rows.length ? partyStmt.rows[partyStmt.rows.length-1].balance : partyStmt.opening])}
                </table>
              </div>
              </div>
            </>
          )}
        </Card>
      )}
    </DesignSurface>
  );
}