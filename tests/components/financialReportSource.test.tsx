import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HashRouter, MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ branch: 'A', income: vi.fn(), party: vi.fn(), excel: vi.fn(), options: vi.fn(), aging: vi.fn(), salesView: true }));
vi.mock('@/api', () => ({ reporting: { getAgingSummary: mocks.aging, getIncomeStatement: mocks.income, getPartyStatement:mocks.party } }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'reader' } }) }));
vi.mock('@/context/LanguageContext', () => ({ useLanguage: () => ({ lang: 'en', t: (key: string) => key }) }));
vi.mock('@/context/SettingsContext', () => ({ useSettings: () => ({ effectiveSettings: () => ({ currency: 'EGP' }) }) }));
vi.mock('@/lib/useBranchFilter', () => ({ useBranchFilter: () => mocks.branch }));
vi.mock('@/lib/useHistoryAccess', () => ({ useHistoryAccess: () => ({ unlimited: true, clampRange: (from: string, to: string) => ({ from, to }) }) }));
vi.mock('@/lib/permissions', () => ({ useCan: () => (permission: string) => permission === 'sales.view' && mocks.salesView }));
vi.mock('@/lib/excel', () => ({ exportToExcelAdvanced: mocks.excel }));
vi.mock('@/features/accounting/services/financialReportSelectors',()=>({loadPartyStatementOptions:mocks.options}));
import { FinancialReportsPage } from '@/features/accounting/pages/FinancialReportsPage';
const data = { revenue: 123, discount: 0, net_revenue: 123, cogs: 0, gross_profit: 123, expenses: 0, net_income: 123 };
const page = () => <MemoryRouter initialEntries={['/?view=income&from=2026-10-01&to=2026-10-07']}><FinancialReportsPage /></MemoryRouter>;
beforeEach(() => { mocks.options.mockReset().mockResolvedValue([{id:'customer',name:'Customer'}]); mocks.branch = 'A'; mocks.salesView = true; mocks.income.mockReset();mocks.party.mockReset();mocks.excel.mockReset(); });
describe('financial canonical report reads', () => {
  it('keeps invoice navigation within the deployed hash route', async () => {
    const { pathname, search, hash } = window.location;
    const previousState = window.history.state;
    // Seed the deployed URL before the router mounts without queuing a later hashchange.
    window.history.replaceState(previousState, '', `${pathname}${search}#/financial-reports?view=party_statement&customer=customer&from=2026-10-01&to=2026-10-07`);
    const response = {data:{opening:0,rows:[{line_id:'a',entry_date:'2026-10-01',entry_number:'1',reference_type:'sale',reference_number:'INV-1',description:'Sale',debit:10,credit:0,balance:10}]},error:null};
    let deliverOptions!: (rows: {id: string; name: string}[]) => void;
    let deliverStatement!: (value: typeof response) => void;
    mocks.options.mockReturnValue(new Promise(resolve => { deliverOptions = resolve; }));
    mocks.party.mockReturnValue(new Promise<typeof response>(resolve => { deliverStatement = resolve; }));
    const mounted = render(<HashRouter><FinancialReportsPage/></HashRouter>);
    try {
      expect(screen.getByTestId('financial-run-report')).toBeDisabled();
      await act(async () => deliverOptions([{id:'customer',name:'Customer'}]));
      expect(screen.getByLabelText('selectParty')).toHaveValue('customer');
      const run = screen.getByTestId('financial-run-report');
      expect(run).toBeEnabled();
      fireEvent.click(run);
      expect(mocks.party).toHaveBeenCalledWith(expect.objectContaining({p_party_id:'customer'}),expect.any(AbortSignal));
      await act(async () => deliverStatement(response));
      expect(screen.getByRole('link',{name:'View invoice'})).toHaveAttribute('href','#/sales?customer=customer&from=2026-10-01&to=2026-10-07&invoice=INV-1');
    } finally {
      mounted.unmount();
      window.history.replaceState(previousState, '', `${pathname}${search}${hash}`);
    }
  });
  it('preselects a customer, groups daily movements without changing totals, and links scoped invoices', async () => {
    mocks.party.mockResolvedValue({data:{opening:5,rows:[
      {line_id:'a',entry_date:'2026-10-01',entry_number:'1',reference_type:'sale',reference_number:'INV-1',description:'Sale',debit:10,credit:0,balance:15},
      {line_id:'b',entry_date:'2026-10-01',entry_number:'2',reference_type:'payment',description:'Payment',debit:0,credit:4,balance:11},
      {line_id:'c',entry_date:'2026-10-02',entry_number:'3',description:'Adjustment',debit:2,credit:0,balance:13}
    ]},error:null});
    render(<MemoryRouter initialEntries={['/?view=party_statement&customer=customer&from=2026-10-01&to=2026-10-07']}><FinancialReportsPage/></MemoryRouter>);
    await waitFor(() => expect(screen.getByLabelText('selectParty')).toHaveValue('customer'));
    fireEvent.click(screen.getByTestId('financial-run-report'));
    await screen.findByText('Adjustment');
    expect(screen.getByRole('link',{name:'View invoice'})).toHaveAttribute('href','/sales?customer=customer&from=2026-10-01&to=2026-10-07&invoice=INV-1');
    fireEvent.click(screen.getByRole('button',{name:'Daily totals'}));
    expect(screen.getByRole('table').querySelectorAll('tbody tr')).toHaveLength(2);
    expect(screen.getAllByRole('link',{name:'Day invoices'})[0]).toHaveAttribute('href','/sales?customer=customer&from=2026-10-01&to=2026-10-07&day=2026-10-01');
    expect(screen.getByRole('link',{name:'INV-1'})).toHaveAttribute('href','/sales?customer=customer&from=2026-10-01&to=2026-10-07&invoice=INV-1');
    const popup = vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(screen.getByRole('button',{name:'Print A4'}));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not open print window');
    popup.mockRestore();
    fireEvent.click(screen.getByRole('button',{name:'exportExcel'}));
    expect(mocks.excel.mock.calls[0][0].data[0]).toMatchObject({Debit:10,Credit:4,Balance:11});
    expect(mocks.excel.mock.calls[0][0].totalRow).toEqual({Debit:12,Credit:4,Balance:13});
  });
  it('does not expose invoice links without sales permission', async () => {
    mocks.salesView = false;
    mocks.party.mockResolvedValue({data:{opening:0,rows:[{line_id:'a',entry_date:'2026-10-01',entry_number:'1',reference_type:'sale',reference_number:'INV-1',description:'Sale',debit:10,credit:0,balance:10}]},error:null});
    render(<MemoryRouter initialEntries={['/?view=party_statement&customer=customer']}><FinancialReportsPage/></MemoryRouter>);
    await waitFor(() => expect(screen.getByLabelText('selectParty')).toHaveValue('customer'));
    fireEvent.click(screen.getByTestId('financial-run-report'));
    await screen.findByText('Sale');
    expect(screen.queryByRole('link',{name:'View invoice'})).toBeNull();
    expect(screen.queryByRole('link',{name:'Period invoices'})).toBeNull();
  });
  it('allows a party statement period and aligns debit/credit with the closing balance in table and export',async()=>{
    mocks.party.mockResolvedValue({data:{opening:5,rows:[{line_id:'a',entry_date:'2026-10-01',entry_number:'1',description:'First',debit:10,credit:2,balance:13},{line_id:'b',entry_date:'2026-10-02',entry_number:'2',description:'Second',debit:3,credit:1,balance:15}]},error:null});
    render(<MemoryRouter initialEntries={['/?view=party_statement&from=2026-10-01&to=2026-10-07']}><FinancialReportsPage/></MemoryRouter>);
    fireEvent.click(screen.getByRole('button',{name:'Filters'}));
    expect(screen.getByLabelText('from')).toBeVisible();expect(screen.getByLabelText('to')).toBeVisible();
    await waitFor(()=>expect(screen.getByRole('option',{name:'Customer'})).toBeTruthy());
    fireEvent.change(screen.getByLabelText('from'),{target:{value:'2026-09-01'}});fireEvent.change(screen.getByLabelText('selectParty'),{target:{value:'customer'}});
    fireEvent.click(screen.getByTestId('financial-run-report'));await screen.findByText('Second');
    expect(mocks.party.mock.calls[0][0]).toMatchObject({p_from_date:'2026-09-01',p_to_date:'2026-10-07'});
    const cells=screen.getByRole('table').querySelector('tfoot')!.querySelectorAll('td');expect(cells).toHaveLength(6);expect(cells[3].textContent).toMatch(/13/);expect(cells[4].textContent).toMatch(/3/);expect(cells[5].textContent).toMatch(/15/);
    fireEvent.click(screen.getByRole('button',{name:'exportExcel'}));expect(mocks.excel.mock.calls[0][0].totalRow).toEqual({Debit:13,Credit:3,Balance:15});
  });
  it('makes option read failures visible and retries only after a click',async()=>{
    mocks.options.mockRejectedValueOnce(new Error('OPTION_READ_FAILED')).mockResolvedValueOnce([{id:'customer',name:'Customer'}]);
    render(<MemoryRouter initialEntries={['/?view=party_statement']}><FinancialReportsPage/></MemoryRouter>);
    await screen.findByRole('alert');expect(screen.getByTestId('financial-run-report')).toBeDisabled();expect(mocks.options).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button',{name:'Retry'}));
    fireEvent.click(screen.getByRole('button',{name:'Filters'}));
    await screen.findByRole('option',{name:'Customer'});expect(screen.queryByRole('alert')).toBeNull();expect(screen.getByTestId('financial-run-report')).not.toBeDisabled();expect(mocks.options).toHaveBeenCalledTimes(2);
  });
  it('keeps receivables and payables separate and aligns each aging column',async()=>{
    const buckets={'0_30':10,'31_60':20,'61_90':30,'90_plus':40};
    mocks.aging.mockResolvedValue({data:{ar_open:100,ap_open:200,ar:buckets,ap:buckets,as_of:'2026-10-22'},error:null});
    render(<MemoryRouter initialEntries={['/?view=aging_summary']}><FinancialReportsPage/></MemoryRouter>);
    fireEvent.click(screen.getByTestId('financial-run-report'));await screen.findByText('Description');
    const table=screen.getByRole('table');expect(table.querySelectorAll('thead th')).toHaveLength(5);
    for(const row of table.querySelectorAll('tbody tr'))expect(row.querySelectorAll('td')).toHaveLength(5);
    expect(screen.queryByText('openBalance')).toBeNull();
  });
  it('shows additional income as a separate line and includes it in the export',async()=>{
    mocks.income.mockResolvedValue({data:{...data,other_income:25,net_income:148},error:null});render(page());
    fireEvent.click(screen.getByTestId('financial-run-report'));await screen.findByText('Other and additional income');
    fireEvent.click(screen.getByRole('button',{name:'exportExcel'}));expect(mocks.excel.mock.calls[0][0].data).toContainEqual({Item:'Other and additional income',Amount:25});
  });
  it('shows an API failure and blocks exporting old or empty results', async () => {
    mocks.income.mockResolvedValue({ data: null, error: { message: 'SOURCE_FAILED' } });
    render(page());
    expect(mocks.income).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('financial-run-report'));
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'exportExcel' })).toBeDisabled();
    expect(screen.queryByText('123.00 EGP')).toBeNull();
  });
  it('aborts old scope, rejects its late result and exports only the active branch result', async () => {
    let resolve!: (value: { data: typeof data; error: null }) => void;
    mocks.income.mockImplementationOnce(() => new Promise(value => { resolve = value; }));
    const view = render(page());
    fireEvent.click(screen.getByTestId('financial-run-report'));
    await waitFor(() => expect(mocks.income).toHaveBeenCalled());
    const signal = mocks.income.mock.calls[0][1] as AbortSignal;
    mocks.branch = 'B';
    mocks.income.mockResolvedValue({ data: { ...data, revenue: 456, net_revenue: 456, gross_profit: 456, net_income: 456 }, error: null });
    view.rerender(page());
    expect(mocks.income).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'exportExcel' })).toBeDisabled();
    fireEvent.click(screen.getByTestId('financial-run-report'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'exportExcel' })).not.toBeDisabled());
    expect(signal.aborted).toBe(true);
    await act(async () => resolve({ data, error: null }));
    expect(screen.queryByText(/123[.,]00/)).toBeNull();
    expect(mocks.income.mock.calls[mocks.income.mock.calls.length - 1][0].p_branch_id).toBe('B');
  });
});
