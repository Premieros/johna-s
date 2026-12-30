import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ branch: 'smouha', role:'cashier', lang: 'en' as 'en' | 'ar', denied: new Set<string>(), show: vi.fn(), ap: vi.fn(), ar: vi.fn(), sources: vi.fn(), pay: vi.fn(), collect: vi.fn(), transfer: vi.fn(), invoices: vi.fn(), audit: vi.fn(), refresh: vi.fn(), closes: vi.fn(), dayReport: vi.fn(), dayHtml: vi.fn() }));
vi.mock('@/api', () => ({ accounting: { receivePayment: mocks.collect, getApAging: mocks.ap, getArAging: mocks.ar, getAccessibleTreasuryAccounts: mocks.sources, paySupplierFromTreasury: mocks.pay, processTreasuryTransferV2: mocks.transfer, getBranchTreasuryFinalCloses: mocks.closes } }));
vi.mock('@/context/LanguageContext', () => ({ useLanguage: () => ({ lang: mocks.lang, t: (key: string) => key }) }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ show: mocks.show }) }));
vi.mock('@/lib/useBranchFilter', () => ({ useBranchFilter: () => mocks.branch }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'actor', role: mocks.role, is_active:true, branch_id: mocks.branch } }) }));
vi.mock('@/lib/permissions', () => ({ useCan: () => (permission: string) => !mocks.denied.has(permission), isAdminRole: () => false }));
vi.mock('@/context/SettingsContext', () => ({ useSettings: () => ({ effectiveSettings: () => ({ currency: 'EGP' }) }) }));
vi.mock('@/lib/useHistoryAccess', () => ({ useHistoryAccess: () => ({ minIso: null }) }));
vi.mock('@/hooks/useBranches', () => ({ useBranches: () => ({ branches: [] }) }));
vi.mock('@/lib/audit', () => ({ logAudit: mocks.audit }));
vi.mock('@/hooks/usePaginatedRows', () => ({ usePaginatedRows: () => ({ rows: [], loading: false, error: null, total: 0, hasMore: false, refresh: mocks.refresh }) }));
vi.mock('@/features/trade/services/dayClosingReport', () => ({ fetchDayClosingReportServer: mocks.dayReport, buildA4DayClosingReportHtml: mocks.dayHtml }));
vi.mock('@/features/accounting/services/paymentOpenInvoices', () => ({ fetchOpenSupplierPurchases: mocks.invoices, fetchOpenCustomerInvoices: mocks.invoices }));
import { PaymentsPage } from '@/features/accounting/pages/PaymentsPage';
import { TreasuryPage } from '@/features/accounting/pages/TreasuryPage';
import { countedMinor } from '@/features/accounting/components/TreasuryCountAnchorPreview';
const party = { supplier_id: 'supplier', name: 'Supplier', open_amount: 5900, bucket_0_30: 5900, bucket_31_60: 0, bucket_61_90: 0, bucket_90_plus: 0 };
const source = { id: 'cash', branch_id: 'smouha', account_name: 'Branch Cash', branch_name: 'Smouha', kind: 'branch_cash', scope: 'branch', account_type: 'cash', balance: 10000 };
function app(page: 'payments' | 'treasury' | 'ar' = 'payments') { return <MemoryRouter initialEntries={[page === 'ar' ? '/payments?tab=ar' : '/payments?tab=ap']}>{page !== 'treasury' ? <PaymentsPage /> : <TreasuryPage />}</MemoryRouter>; }
async function openPayment() {
  await waitFor(() => expect(within(screen.getByTestId('payments-ap-aging-panel')).getAllByText('paySupplier', { selector: 'button' })[0]).toBeEnabled());
  fireEvent.click(within(screen.getByTestId('payments-ap-aging-panel')).getAllByText('paySupplier', { selector: 'button' })[0]);
  const dialog = screen.getByRole('dialog');
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'paySupplier' })).toBeEnabled());
  return within(dialog);
}
beforeEach(() => {
  vi.resetAllMocks(); mocks.branch = 'smouha'; mocks.role='cashier'; mocks.lang = 'en'; mocks.denied.clear();
  mocks.closes.mockImplementation(async ({p_branch_id}: {p_branch_id: string}) => ({data:{success:true,branch_id:p_branch_id,rows:[]},error:null}));
  mocks.ap.mockResolvedValue({ data: [party], error: null }); mocks.ar.mockResolvedValue({ data: [], error: null });
  mocks.sources.mockResolvedValue({ data: [source, { ...source, id: 'main', scope: 'organization', kind: 'main_cash', account_name: 'Main' }], error: null });
  mocks.invoices.mockResolvedValue({ rows: [{ id: 'invoice', invoice_number: 'INV', open: 3500 }], hasMore: false });
  mocks.pay.mockResolvedValue({ data: { success: true, reference_number: 'PAY-1' }, error: null });
  mocks.transfer.mockResolvedValue({ data: { success: false, error: 'INSUFFICIENT_TREASURY_BALANCE', available: 50 }, error: null });
});
describe('finance payment root regressions', () => {
  it('keeps supplier balances readable but hides payment actions from view-only users', async () => {
    mocks.denied.add('procurement.payment.create');
    render(app());
    await screen.findAllByText('Supplier');
    expect(within(screen.getByTestId('payments-ap-aging-panel')).queryByRole('button', {name:'paySupplier'})).toBeNull();
    expect(mocks.invoices).not.toHaveBeenCalled();expect(mocks.pay).not.toHaveBeenCalled();
  });
  it('closes a supplier-payment dialog when its independent action permission is revoked', async () => {
    const view=render(app());await openPayment();
    mocks.denied.add('procurement.payment.create');view.rerender(app());
    expect(screen.queryByRole('dialog')).toBeNull();expect(mocks.pay).not.toHaveBeenCalled();
  });
  it('does not turn account management or POS payment permission into customer collection', async () => {
    mocks.denied.add('sales.payment.receive');
    mocks.ar.mockResolvedValue({data:[{...party,customer_id:'customer'}],error:null});
    render(app('ar'));await screen.findAllByText('Supplier');
    expect(within(screen.getByTestId('payments-ar-aging-panel')).queryByRole('button',{name:'collect'})).toBeNull();
    expect(mocks.collect).not.toHaveBeenCalled();expect(mocks.invoices).not.toHaveBeenCalled();
  });
  it('accepts an explicit physical zero and exact cents, never unknown or negative counts', () => {
    expect(countedMinor('0')).toBe(0);expect(countedMinor('600.25')).toBe(60025);
    for (const value of ['', '-1', '1.234', '1e3']) expect(countedMinor(value)).toBeNull();
  });
  it('offers owner-only cash reconciliation preview, preserves original data, and never records an opening', async () => {
    mocks.closes.mockResolvedValue({data:{success:true,branch_id:'smouha',rows:[
      {id:'final',kind:'close',daily_close_id:'final',business_date:'2026-12-29',closed_at:'2026-12-30T01:00:00Z',cash_after_outflows:50,card:20,cash_opening:-60,cash_closing:-10,effect_verified:true}
    ],totals:{count:1,movement_count:0,first_day:'2026-12-29',last_day:'2026-12-29',cash:-10,card:20,bank:20,close_window_review_count:1}},error:null});
    const view=render(app('treasury'));
    await screen.findByTestId('treasury-recorded-cash');
    expect(screen.queryByTestId('treasury-count-anchor-preview')).toBeNull();
    mocks.role='owner';mocks.denied.add('accounting.reconciliation.manage');view.rerender(app('treasury'));
    expect(screen.queryByTestId('treasury-count-anchor-preview')).toBeNull();
    mocks.denied.clear();view.rerender(app('treasury'));
    const anchor=within(await screen.findByTestId('treasury-count-anchor-preview'));
    fireEvent.click(anchor.getByRole('button',{name:'Reconcile balance'}));
    expect(anchor.getByText('10,000.00 EGP')).toBeTruthy();
    expect(anchor.getByText('-10.00 EGP')).toBeTruthy();
    expect(anchor.getByText(/2026-12-29 · 50.00 EGP/)).toBeTruthy();
    fireEvent.change(anchor.getByLabelText('Actual counted cash'),{target:{value:'600'}});
    fireEvent.change(anchor.getByLabelText('Count date and time (Cairo)'),{target:{value:'2026-12-30T03:01'}});
    fireEvent.change(anchor.getByLabelText('Reconciliation reason'),{target:{value:'Synthetic count'}});
    fireEvent.change(anchor.getByLabelText('Count evidence reference'),{target:{value:'QA receipt'}});
    fireEvent.click(anchor.getByLabelText('Reviewed transfers through count time'));
    fireEvent.click(anchor.getByLabelText('No open shift or movement'));
    expect(anchor.getByText('600.00 EGP')).toBeTruthy();expect(anchor.getByText('610.00 EGP')).toBeTruthy();
    expect(anchor.getByRole('button',{name:'Confirm opening (unavailable)'})).toBeDisabled();
    expect(mocks.sources).toHaveBeenCalledTimes(1);expect(mocks.closes).toHaveBeenCalledTimes(1);
    expect(mocks.transfer).not.toHaveBeenCalled();expect(mocks.audit).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('treasury-day-close-reconciliation-panel')).getAllByRole('button',{name:'Report'}).length).toBeGreaterThan(0);
    mocks.branch='cleopatra';view.rerender(app('treasury'));
    expect(screen.queryByLabelText('Actual counted cash')).toBeNull();
  });
  it('keeps treasury viewing separate from deposit, withdrawal and transfer actions', async () => {
    mocks.denied.add('accounts.manage');mocks.denied.add('accounting.treasury.transfer');
    render(app('treasury'));
    await waitFor(()=>expect(mocks.sources).toHaveBeenCalled());
    expect(screen.queryByRole('button',{name:'deposit'})).toBeNull();expect(screen.queryByRole('button',{name:'withdrawal'})).toBeNull();expect(screen.queryByRole('button',{name:'transfer'})).toBeNull();
    expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it('shows selected branch recorded account balances from the same picker load, not main or sibling accounts', async () => {
    mocks.sources.mockResolvedValue({data:[
      {...source,balance:12345.67},
      {...source,id:'branch-bank',kind:'bank',account_type:'bank',account_name:'Branch Bank',balance:-42.50},
      {...source,id:'sibling',branch_id:'cleopatra',branch_name:'Cleopatra',balance:987654},
      {...source,id:'main-cash',scope:'organization',kind:'main_cash',account_name:'Main',balance:22222},
      {...source,id:'main-bank',scope:'organization',kind:'bank',account_type:'bank',account_name:'Main',balance:33333},
    ],error:null});
    render(app('treasury'));
    const header=within(screen.getByTestId('treasury-recorded-branch-balances'));
    const cash=within(await screen.findByTestId('treasury-recorded-cash'));
    const bank=within(screen.getByTestId('treasury-recorded-bank'));
    expect(cash.getByText(/12,345.67/)).toBeTruthy();
    expect(bank.getByText(/42.50/).textContent).toMatch(/-/);
    expect(bank.getByText(/42.50/).className).toContain('text-ui-danger');
    expect(header.queryByText(/987,654|22,222|33,333/)).toBeNull();
    expect(header.getByText(/not physical cash or a closing-derived amount/)).toBeTruthy();
    expect(mocks.sources).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button',{name:'transfer'}));
    const picker=within(screen.getByRole('dialog')).getByLabelText('fromAccount') as HTMLSelectElement;
    expect(Array.from(picker.options).find(o=>o.value==='cash')?.textContent).toContain(cash.getByText(/12,345.67/).textContent);
    expect(Array.from(picker.options).find(o=>o.value==='branch-bank')?.textContent).toContain(bank.getByText(/42.50/).textContent);
    expect(Array.from(picker.options).find(o=>o.value==='main-cash')?.textContent).toContain('Main Treasury - Cash');
    expect(Array.from(picker.options).find(o=>o.value==='main-bank')?.textContent).toContain('Main Treasury - Bank');
    expect(mocks.sources).toHaveBeenCalledTimes(1);
    expect(mocks.transfer).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:'cancel'}));
    fireEvent.click(screen.getByRole('button',{name:'Main Treasury'}));
    expect(screen.queryByTestId('treasury-recorded-branch-balances')).toBeNull();
    const main=within(screen.getByTestId('treasury-balances-panel'));
    expect(main.getAllByText(/22,222/).length).toBeGreaterThan(0);
    expect(main.getAllByText(/33,333/).length).toBeGreaterThan(0);
    expect(main.queryByText(/12,345|987,654/)).toBeNull();
    expect(mocks.sources).toHaveBeenCalledTimes(1);
  });
  it('clears stale branch balances on switch and never substitutes zero for unavailable or failed reads', async () => {
    let resolveNext: (value:unknown)=>void=()=>{};
    mocks.sources.mockResolvedValueOnce({data:[{...source,balance:12345}],error:null});
    mocks.sources.mockImplementationOnce(()=>new Promise(resolve=>{resolveNext=resolve;}));
    const view=render(app('treasury'));
    await within(screen.getByTestId('treasury-recorded-branch-balances')).findByText(/12,345/);
    mocks.branch='cleopatra';view.rerender(app('treasury'));
    const header=within(screen.getByTestId('treasury-recorded-branch-balances'));
    expect(header.queryByText(/12,345/)).toBeNull();
    expect(header.getByText(/Loading recorded balance/)).toBeTruthy();
    await act(async()=>{resolveNext({data:[{...source,branch_id:'cleopatra',branch_name:'Cleopatra',balance:null}],error:null});});
    const cash=within(await screen.findByTestId('treasury-recorded-cash'));
    expect(cash.getByText('Unavailable')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-recorded-bank')).getByText('Unavailable')).toBeTruthy();
    expect(header.queryByText(/12,345|0.00/)).toBeNull();
    mocks.sources.mockResolvedValueOnce({data:null,error:new Error('QA unavailable')});
    fireEvent.click(header.getByRole('button',{name:'Refresh recorded balance'}));
    await header.findByText(/Recorded balance unavailable/);
    expect(header.queryByText(/12,345|0.00/)).toBeNull();
    expect(mocks.sources).toHaveBeenCalledTimes(3);
    expect(mocks.closes).toHaveBeenCalledTimes(2);
    expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it('shows pre-filter retrieved column subtotals and first/last balances without inventing missing amounts', async () => {
    mocks.sources.mockResolvedValue({data:[{...source,balance:800}],error:null});
    mocks.closes.mockResolvedValue({data:{success:true,branch_id:'smouha',rows:[
      {id:'latest',kind:'transfer',business_date:'2026-12-28',closed_at:'2026-12-29T01:00:00Z',transfer_amount:200,from_scope:'branch',to_scope:'main',from_type:'cash',to_type:'cash',cash_effect:-200,bank_effect:0,cash_opening:1100,cash_closing:900,effect_verified:true},
      {id:'close2',kind:'close',business_date:'2026-12-28',daily_close_id:'close2',closed_at:'2026-12-29T00:30:00Z',net_sales:650,cash_purchases:50,cash_expenses:null,cash_after_outflows:400,card:200,cash_opening:700,cash_closing:1100},
      {id:'close1',kind:'close',business_date:'2026-12-27',daily_close_id:'close1',closed_at:'2026-12-28T00:30:00Z',net_sales:500,cash_purchases:100,cash_expenses:50,cash_after_outflows:300,card:50,cash_opening:400,cash_closing:700}
    ],totals:{count:3,movement_count:2,first_day:'2026-12-26',last_day:'2026-12-28',cash:900,card:250,bank:250}},error:null});
    render(app('treasury'));
    const summary=within(await screen.findByTestId('treasury-loaded-column-totals'));
    expect(summary.getByText(/3 \/ 5/)).toBeTruthy();
    expect(within(screen.getByTestId('treasury-subtotal-net_sales')).getByText('1,150.00 EGP')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-subtotal-cash_purchases')).getByText('150.00 EGP')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-subtotal-cash_expenses')).getByText('Unavailable')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-subtotal-cash_after_outflows')).getByText('700.00 EGP')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-subtotal-card')).getByText('250.00 EGP')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-subtotal-cash_effect')).getByText('-200.00 EGP')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-subtotal-bank_effect')).getByText('0.00 EGP')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-subtotal-net-cash-movement')).getByText('500.00 EGP')).toBeTruthy();
    expect(summary.getByText('First retrieved calculated opening cash').parentElement?.textContent).toContain('400.00 EGP');
    expect(summary.getByText('Last retrieved calculated closing cash').parentElement?.textContent).toContain('900.00 EGP');
    await waitFor(()=>expect(screen.getByTestId('treasury-cash-source-difference').textContent).toContain('-100.00 EGP'));
    expect(screen.getByTestId('treasury-cash-source-difference').textContent).toContain('not an opening or adjustment');
    expect(mocks.sources).toHaveBeenCalledTimes(1);expect(mocks.closes).toHaveBeenCalledTimes(1);expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it('prefers all-source saved category totals and preserves report provenance with a partial retrieved page', async () => {
    mocks.sources.mockResolvedValue({data:[{...source,balance:800}],error:null});
    mocks.closes.mockResolvedValue({data:{success:true,branch_id:'smouha',rows:[
      {id:'final',kind:'close',daily_close_id:'final',business_date:'2026-12-29',closed_at:'2026-12-30T01:00:00Z',gross_sales:1234.56,net_sales:1200.01,cash_sales:700.23,expenses:100.12,cash_expenses:80.12,cash_purchases:20.01,cash_after_outflows:600.10,card:499.78,cash_opening:100,cash_closing:700.10,bank_closing:499.78}
    ],totals:{count:3,movement_count:2,first_day:'2026-12-27',last_day:'2026-12-29',gross_sales:3000.12,net_sales:2900.42,cash_sales:1900.23,expenses:null,cash_expenses:400.13,cash_purchases:100.01,cash_after_outflows:1400.09,card:1000.19,cash_transfer_effect:-500.09,bank_transfer_effect:-10,cash:900,bank:990.19}},error:null});
    render(app('treasury'));
    const total=within(await screen.findByTestId('treasury-all-source-category-totals'));
    expect(within(screen.getByTestId('treasury-all-total-cash_sales')).getByText('1,900.23 EGP')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-all-total-expenses')).getByText('—')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-all-total-cash_expenses')).getByText('400.13 EGP')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-all-total-cash_after_outflows')).getByText('1,400.09 EGP')).toBeTruthy();
    expect(within(screen.getByTestId('treasury-all-total-cash')).getByText('900.00 EGP')).toBeTruthy();
    expect(total.queryByText('700.23 EGP')).toBeNull();
    expect(screen.queryByTestId('treasury-loaded-column-totals')).toBeNull();
    const panel=within(screen.getByTestId('treasury-day-close-reconciliation-panel'));
    expect(panel.getAllByText('700.23 EGP',{exact:true}).length).toBeGreaterThan(0);
    mocks.dayReport.mockResolvedValue({snapshot:true,dailyCloseStatus:'closed',branchId:'smouha',businessDate:'2026-12-29',cashAfterOutflows:600.10,paymentMethods:[{method:'card',salesTotal:499.78}]});
    mocks.dayHtml.mockReturnValue('<html>saved report</html>');
    const popup=vi.spyOn(window,'open').mockReturnValue({document:{write:vi.fn(),close:vi.fn()}} as unknown as Window);
    const reportButtons=panel.getAllByRole('button',{name:'Report'});
    expect(reportButtons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(reportButtons[0]);
    await waitFor(()=>expect(mocks.dayReport).toHaveBeenCalledWith('smouha','2026-12-29','final'));
    await waitFor(()=>expect(popup).toHaveBeenCalledTimes(1));popup.mockRestore();
    expect(mocks.sources).toHaveBeenCalledTimes(1);expect(mocks.closes).toHaveBeenCalledTimes(1);expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it('uses final closing amounts and carry, not the actual treasury balance, in the branch table', async () => {
    mocks.closes.mockResolvedValue({data:{success:true,branch_id:'smouha',rows:[
      {id:'final',kind:'close',daily_close_id:'final',business_date:'2026-12-27',closed_at:'2026-12-28T01:00:00Z',net_sales:1700,cash_purchases:300,cash_expenses:100,cash_after_outflows:1000,card:300,cash_opening:11000,cash_closing:12000,bank_closing:300},
      {id:'transfer',kind:'transfer',daily_close_id:null,business_date:'2026-12-27',closed_at:'2026-12-28T00:45:00Z',transfer_amount:12000,from_scope:'branch',to_scope:'main',from_type:'cash',to_type:'cash',cash_effect:-12000,bank_effect:0,cash_opening:12000,cash_closing:0,bank_closing:300,date_source:'closed_window',effect_verified:true}
    ],totals:{count:1,first_day:'2026-12-27',last_day:'2026-12-27',cash:0,card:300,bank:300,movement_count:1}},error:null});
    render(app('treasury'));
    const panel=within(screen.getByTestId('treasury-day-close-reconciliation-panel'));
    await panel.findAllByText('2026-12-27', {exact:true});
    expect(panel.getAllByText('Opening cash').length).toBeGreaterThan(0);
    expect(panel.getAllByText('Closing cash').length).toBeGreaterThan(0);
    expect(panel.getAllByText('Net cash').length).toBeGreaterThan(0);
    expect(panel.getAllByText('Net card').length).toBeGreaterThan(0);
    expect(panel.getAllByText(/12,000/).length).toBeGreaterThan(0);
    // Recorded account balance and the diagnostic difference are labelled separately;
    // the original closing table must still not treat either as a closing amount.
    expect(within(panel.getByRole('table')).queryByText(/10,000/)).toBeNull();
    const diagnostic=await screen.findByTestId('treasury-cash-source-difference');
    expect(diagnostic).toHaveTextContent(/not an opening or adjustment/);
    expect(diagnostic).toHaveTextContent('10,000.00 EGP');
    expect(within(screen.getByTestId('treasury-recorded-branch-balances')).getByText('10,000.00 EGP')).toBeTruthy();
    expect(screen.queryByTestId('treasury-balances-panel')).toBeNull();
    expect(panel.getAllByText(/Transfer.*12,000/).length).toBeGreaterThan(0);
    mocks.dayReport.mockResolvedValue({snapshot:true,dailyCloseStatus:'closed',branchId:'smouha',businessDate:'2026-12-27',cashAfterOutflows:1000,paymentMethods:[{method:'card',salesTotal:300}]});
    mocks.dayHtml.mockReturnValue('<html>saved report</html>');
    const popup = vi.spyOn(window,'open').mockReturnValue({document:{write:vi.fn(),close:vi.fn()}} as unknown as Window);
    fireEvent.click(panel.getAllByRole('button',{name:'Report'})[0]);
    await waitFor(()=>expect(mocks.dayReport).toHaveBeenCalledWith('smouha','2026-12-27','final'));
    await waitFor(()=>expect(popup).toHaveBeenCalledTimes(1));
    popup.mockRestore();
    expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it('shows prior-period handover separately and labels uncertain balances without changing daily cash', async () => {
    const rows=[
      {id:'close',kind:'close',daily_close_id:'close',business_date:'2026-01-01',closed_at:'2026-01-02T01:00:00Z',cash_after_outflows:21000,cash_opening:9300,cash_closing:30300,card:100},
      {id:'past',kind:'transfer',business_date:'2026-01-01',closed_at:'2026-01-01T21:00:00Z',reference_number:'PAST-1',transfer_amount:135000,from_scope:'branch',to_scope:'main',from_type:'cash',to_type:'cash',cash_opening:30300,cash_closing:30300,cash_effect:0,prior_period:true,period_start:'2025-12-01',period_end:'2025-12-15'},
      {id:'pending',kind:'transfer',business_date:'2026-01-02',closed_at:'2026-01-02T21:00:00Z',reference_number:'PENDING-1',transfer_amount:50000,from_scope:'branch',to_scope:'main',from_type:'cash',to_type:'cash',cash_opening:30300,cash_closing:-19700,cash_effect:-50000,cash_review_required:true,cash_after_review:true},
    ];
    mocks.closes.mockResolvedValue({data:{success:true,branch_id:'smouha',rows,totals:{count:1,movement_count:2,first_day:'2026-01-01',last_day:'2026-01-02',cash:-19700,card:100,bank:100,prior_period_count:1,cash_review_count:1,bank_review_count:0}},error:null});
    render(app('treasury'));
    const panel=within(screen.getByTestId('treasury-day-close-reconciliation-panel'));
    await panel.findAllByText(/Prior period handover; excluded from closing balance/);
    expect(panel.getByRole('status')).toHaveTextContent(/not actual cash/);
    expect(panel.getAllByText('Unverified').length).toBeGreaterThan(0);
    expect(panel.getAllByText(/21,000/).length).toBeGreaterThan(0);
    expect(panel.getAllByText(/135,000/).length).toBeGreaterThan(0);
    expect(panel.queryByText(/-19,700/)).toBeNull();
    expect(panel.queryByText(/-19700/)).toBeNull();
    expect(panel.queryByText(/Unverified calculated result/)).toBeNull();
    fireEvent.click(panel.getByRole('button',{name:'Show reconciliation details'}));
    expect(panel.getAllByText(/Transfer exceeds recorded balance/).length).toBeGreaterThan(0);
    expect(panel.getAllByText(/Unverified calculated result: -19,700 EGP/).length).toBeGreaterThan(0);
    fireEvent.click(panel.getByRole('button',{name:'Hide reconciliation details'}));
    expect(panel.queryByText(/-19,700/)).toBeNull();
    expect(panel.queryByText(/-19700/)).toBeNull();
    expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it('marks only the recorded close-window contradiction and subsequent cumulative amounts, leaving original report and transfers visible', async () => {
    const rows=[
      {id:'valid-negative',kind:'close',daily_close_id:'valid-negative',business_date:'2026-01-01',closed_at:'2026-01-02T01:00:00Z',cash_after_outflows:-30,cash_opening:0,cash_closing:-30,card:5,bank_closing:5,close_window_review_reason:null,close_window_before_review:false,close_window_after_review:false},
      {id:'prestart',kind:'close',daily_close_id:'prestart',business_date:'2026-01-02',closed_at:'2026-01-02T04:00:00Z',cash_after_outflows:0,cash_opening:-30,cash_closing:-30,card:0,bank_closing:5,close_window_review_reason:'FINALIZED_BEFORE_WINDOW_START',close_window_before_review:false,close_window_after_review:true},
      {id:'mislabeled',kind:'close',daily_close_id:'mislabeled',business_date:'2026-01-03',closed_at:'2026-01-01T23:00:00Z',cash_after_outflows:77,cash_opening:-30,cash_closing:47,card:2,bank_closing:7,close_window_review_reason:'WINDOW_BEFORE_BUSINESS_DATE',close_window_before_review:true,close_window_after_review:true},
      {id:'transfer',kind:'transfer',business_date:'2026-01-03',closed_at:'2026-01-03T20:00:00Z',reference_number:'QA-WINDOW-CURRENT',transfer_amount:20,from_scope:'branch',to_scope:'main',from_type:'cash',to_type:'cash',cash_opening:47,cash_closing:27,cash_effect:-20,bank_closing:7,close_window_review_reason:null,close_window_before_review:true,close_window_after_review:true},
    ];
    mocks.closes.mockResolvedValue({data:{success:true,branch_id:'smouha',rows,totals:{count:3,movement_count:1,first_day:'2026-01-01',last_day:'2026-01-03',cash:27,card:7,bank:7,close_window_review_count:2}},error:null});
    render(app('treasury'));
    const panel=within(screen.getByTestId('treasury-day-close-reconciliation-panel'));
    // DataTable intentionally renders desktop table and mobile cards together.
    // Validate both renderings and scope row-specific assertions to the table.
    await panel.findByRole('button',{name:'Show reconciliation details'});
    expect(panel.getByRole('status')).toHaveTextContent(/Original amounts and transfers are unchanged/);
    expect(panel.queryByText(/Unverified calculated result/)).toBeNull();
    expect(panel.queryByText('Close saved before its recorded window started')).toBeNull();
    const defaultTable = within(panel.getByRole('table'));
    const headers = defaultTable.getAllByRole('columnheader');
    expect(headers.slice(0,5).map(header=>header.textContent)).toEqual([
      expect.stringContaining('Date'),expect.stringContaining('Movement'),expect.stringContaining('Net cash'),
      expect.stringContaining('Net card'),expect.stringContaining('Report'),
    ]);
    const originalRow=defaultTable.getAllByText('2026-01-01',{exact:true}).find(node=>node.closest('tbody'))!.closest('tr')!;
    expect(within(originalRow).getAllByText('-30 EGP',{exact:true}).length).toBeGreaterThan(0);
    fireEvent.click(panel.getByRole('button',{name:'Show reconciliation details'}));
    const prestartWarnings = await panel.findAllByText('Close saved before its recorded window started');
    expect(prestartWarnings.some(node=>node.closest('tr'))).toBe(true);
    expect(prestartWarnings.some(node=>!node.closest('tr'))).toBe(true);
    // Filter menus in the table header also contain the exact raw date values.
    // Inspect tbody only, then assert each source and movement on its own row.
    const body=within(prestartWarnings.find(node=>node.closest('tbody'))!.closest('tbody')!);
    const prestart=body.getByText('Close saved before its recorded window started');
    const mislabeled=body.getByText('Recorded window precedes the business date');
    expect(mislabeled).toBeInTheDocument();
    expect(panel.getAllByText('Recorded window precedes the business date').some(node=>!node.closest('tr'))).toBe(true);
    expect(panel.getAllByText('Unverified').length).toBeGreaterThan(0);
    expect(panel.getByRole('status')).toHaveTextContent(/Original amounts and transfers are unchanged/);
    const validRow=body.getByText('2026-01-01',{exact:true}).closest('tr')!;
    expect(within(validRow).queryByText('Unverified')).toBeNull();
    expect(within(validRow).getAllByText('-30 EGP',{exact:true}).length).toBeGreaterThan(0);
    const badRow=prestart.closest('tr')!;
    expect(within(badRow).getAllByText('Unverified').length).toBeGreaterThan(0);
    const mislabeledRow=mislabeled.closest('tr')!;
    expect(within(mislabeledRow).getByText('77 EGP',{exact:true})).toBeInTheDocument();
    expect(within(mislabeledRow).getByText('Unverified calculated result: 47 EGP',{exact:true})).toBeInTheDocument();
    const transferRow=body.getByText(/QA-WINDOW-CURRENT/).closest('tr')!;
    expect(within(transferRow).getByText('Transfer 20 EGP',{exact:true})).toBeInTheDocument();
    expect(within(transferRow).getByText('Unverified calculated result: 27 EGP',{exact:true})).toBeInTheDocument();
    expect(mocks.dayReport).not.toHaveBeenCalled();
    fireEvent.click(panel.getByRole('button',{name:'Hide reconciliation details'}));
    expect(panel.queryByText(/Unverified calculated result/)).toBeNull();
    mocks.dayReport.mockResolvedValue({snapshot:true,dailyCloseStatus:'closed',branchId:'smouha',businessDate:'2026-01-02',cashAfterOutflows:0,paymentMethods:[{method:'card',salesTotal:0}]});
    mocks.dayHtml.mockReturnValue('<html>saved report</html>');
    const popup = vi.spyOn(window,'open').mockReturnValue({document:{write:vi.fn(),close:vi.fn()}} as unknown as Window);
    fireEvent.click(within(badRow).getByText('Report',{selector:'button'}));
    await waitFor(()=>expect(mocks.dayReport).toHaveBeenCalledWith('smouha','2026-01-02','prestart'));
    await waitFor(()=>expect(popup).toHaveBeenCalledTimes(1));
    popup.mockRestore();
    expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it('uses one Arabic reconciliation notice and reveals uncertain calculations only deliberately', async () => {
    mocks.lang='ar';
    mocks.denied.add('accounts.manage'); mocks.denied.add('accounting.treasury.transfer');
    mocks.closes.mockResolvedValue({data:{success:true,branch_id:'smouha',rows:[
      {id:'bad',kind:'close',daily_close_id:'bad',business_date:'2026-12-27',closed_at:'2026-12-27T01:00:00Z',cash_after_outflows:100,card:20,cash_opening:0,cash_closing:-68495.5,bank_closing:20,close_window_review_reason:'FINALIZED_BEFORE_WINDOW_START',close_window_after_review:true}
    ],totals:{count:1,first_day:'2026-12-27',last_day:'2026-12-27',cash:-68495.5,card:20,bank:20,movement_count:0,close_window_review_count:1}},error:null});
    render(app('treasury'));
    const panel=within(screen.getByTestId('treasury-day-close-reconciliation-panel'));
    const toggle=await panel.findByRole('button',{name:'عرض تفاصيل المطابقة'});
    expect(panel.getAllByRole('status')).toHaveLength(1);
    expect(panel.getAllByText('غير مؤكد').length).toBeGreaterThan(0);
    expect(panel.queryByText(/ناتج الحساب غير المؤكد/)).toBeNull();
    expect(panel.queryByText(/-68495\.5/)).toBeNull();
    expect(panel.getAllByText('صافي الكاش').length).toBeGreaterThan(0);
    expect(panel.getAllByText('صافي الفيزا').length).toBeGreaterThan(0);
    fireEvent.click(toggle);
    expect(panel.getAllByText(/ناتج الحساب غير المؤكد/).length).toBeGreaterThan(0);
    fireEvent.click(panel.getByRole('button',{name:'إخفاء تفاصيل المطابقة'}));
    expect(panel.queryByText(/ناتج الحساب غير المؤكد/)).toBeNull();
    expect(mocks.transfer).not.toHaveBeenCalled();
  });
  it('loads further invoices only on request and keeps earlier selections available', async () => {
    mocks.invoices.mockResolvedValueOnce({rows:[{id:'invoice',invoice_number:'INV',open:3500}],hasMore:true})
      .mockResolvedValueOnce({rows:[{id:'next',invoice_number:'NEXT',open:50}],hasMore:false});
    render(app()); const dialog = await openPayment();
    expect(mocks.invoices).toHaveBeenCalledTimes(1);
    fireEvent.click(dialog.getByText('Load more invoices', {selector:'button'}));
    await waitFor(() => expect(dialog.getByText(/NEXT -/)).toBeInTheDocument());
    expect(mocks.invoices).toHaveBeenLastCalledWith(expect.objectContaining({afterId:'invoice',branchId:'smouha'}));
    expect(dialog.getByText(/INV -/)).toBeInTheDocument();
    expect(mocks.pay).not.toHaveBeenCalled();
  });
  it('uses rejected customer invoice open amount without an extra read or mutation retry', async () => {
    mocks.ar.mockResolvedValue({data:[{...party,customer_id:'customer'}],error:null});
    mocks.collect.mockResolvedValue({data:{success:false,error:'PAYMENT_EXCEEDS_INVOICE',open:20},error:null});
    render(app('ar'));
    const panel = await screen.findByTestId('payments-ar-aging-panel');
    await waitFor(() => expect(within(panel).getAllByText('collect',{selector:'button'})[0]).toBeEnabled());
    fireEvent.click(within(panel).getAllByText('collect',{selector:'button'})[0]);
    const dialog=within(screen.getByRole('dialog'));
    await waitFor(() => expect(dialog.getByLabelText('invoice')).toBeInTheDocument());
    fireEvent.change(dialog.getByLabelText('invoice'),{target:{value:'invoice'}});
    fireEvent.click(dialog.getByText('collect',{selector:'button'}));
    await waitFor(() => expect(mocks.show).toHaveBeenCalled());
    fireEvent.change(dialog.getByLabelText('invoice'),{target:{value:''}});
    fireEvent.change(dialog.getByLabelText('invoice'),{target:{value:'invoice'}});
    expect(dialog.getByLabelText('amount')).toHaveValue(20);
    expect(mocks.invoices).toHaveBeenCalledTimes(1); expect(mocks.collect).toHaveBeenCalledTimes(1);
  });
  it('uses the selected invoice balance and refuses an overpayment before any mutation', async () => {
    render(app()); const dialog = await openPayment();
    fireEvent.change(dialog.getByLabelText('invoice'), { target: { value: 'invoice' } });
    expect(dialog.getByLabelText('amount')).toHaveValue(3500);
    fireEvent.change(dialog.getByLabelText('amount'), { target: { value: '5900' } });
    fireEvent.click(dialog.getByText('paySupplier', { selector: 'button' }));
    expect(mocks.pay).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith(expect.stringContaining('selected invoice'), 'error');
  });
  it('blocks payment on invoice read failure instead of treating it as no invoices', async () => {
    mocks.invoices.mockRejectedValue(new Error('FINANCE_INVOICES_UNAVAILABLE'));
    render(app());
    await waitFor(() => expect(within(screen.getByTestId('payments-ap-aging-panel')).getAllByText('paySupplier', { selector: 'button' })[0]).toBeEnabled());
    fireEvent.click(within(screen.getByTestId('payments-ap-aging-panel')).getAllByText('paySupplier', { selector: 'button' })[0]);
    expect(await screen.findByRole('alert')).toHaveTextContent('Outstanding invoices could not be loaded');
    expect(within(screen.getByRole('dialog')).getByText('paySupplier', { selector: 'button' })).toBeDisabled();
    expect(mocks.pay).not.toHaveBeenCalled();
  });
  it('keeps a successful supplier payment in its submitted branch without duplicating the server audit', async () => {
    let resolve!: (result: unknown) => void;
    mocks.pay.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    const view = render(app()); const dialog = await openPayment();
    fireEvent.click(dialog.getByText('paySupplier', { selector: 'button' }));
    mocks.branch = 'cleopatra'; view.rerender(app());
    await act(async () => { resolve({ data: { success: true }, error: null }); });
    expect(mocks.pay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ p_branch_id: 'smouha' }));
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
  it('does not retry an ambiguous payment or describe it as rolled back', async () => {
    mocks.pay.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(app()); const dialog = await openPayment();
    fireEvent.click(dialog.getByText('paySupplier', { selector: 'button' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('outcome could not be confirmed');
    expect(dialog.getByText('paySupplier', { selector: 'button' })).toBeDisabled();
    expect(mocks.pay).toHaveBeenCalledTimes(1);
  });
  it('ignores an old branch aging response after the new branch has loaded', async () => {
    let resolve!: (result: unknown) => void;
    mocks.ap.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    const view = render(app());
    mocks.branch = 'cleopatra'; mocks.ap.mockResolvedValue({ data: [{ ...party, name: 'Cleopatra supplier' }], error: null });
    view.rerender(app()); await screen.findAllByText('Cleopatra supplier');
    await act(async () => { resolve({ data: [{ ...party, name: 'Old supplier' }], error: null }); });
    expect(screen.queryByText('Old supplier')).not.toBeInTheDocument();
  });
  it('refreshes only balance reads on a rejected transfer and never repeats the financial write', async () => {
    render(app('treasury'));
    fireEvent.click(screen.getByRole('button', { name: 'transfer' }));
    // The first click may precede the initial read; open after the balance is ready.
    await waitFor(() => expect(mocks.sources).toHaveBeenCalled());
    await screen.findAllByText('No final closings');
    if (!screen.queryByRole('dialog')) fireEvent.click(screen.getByRole('button', { name: 'transfer' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('fromAccount'), { target: { value: 'cash' } });
    fireEvent.change(dialog.getByLabelText('toAccount'), { target: { value: 'main' } });
    fireEvent.change(dialog.getByLabelText('amount'), { target: { value: '100' } });
    fireEvent.click(dialog.getByRole('button', { name: 'transfer' }));
    await waitFor(() => expect(mocks.sources).toHaveBeenCalledTimes(2));
    expect(mocks.transfer).toHaveBeenCalledTimes(1);
    expect(mocks.show).toHaveBeenCalledWith(expect.stringContaining('Available now'), 'error', expect.objectContaining({ source: expect.objectContaining({ available: 50 }) }));
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
