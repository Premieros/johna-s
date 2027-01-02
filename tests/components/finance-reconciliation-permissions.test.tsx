import { fireEvent,render,screen,within,waitFor } from '@testing-library/react';
import { beforeEach,describe,expect,it,vi } from 'vitest';
const state=vi.hoisted(()=>({grants:[] as string[],branch:'A',accounts:vi.fn(),detail:vi.fn(),create:vi.fn(),add:vi.fn(),match:vi.fn(),complete:vi.fn(),show:vi.fn()}));
vi.mock('@/api',()=>({accounting:{getBankReconciliation:state.detail,createBankReconciliation:state.create,addStatementLine:state.add,matchBankLine:state.match,completeBankReconciliation:state.complete}}));
vi.mock('@/context/LanguageContext',()=>({useLanguage:()=>({lang:'en',t:(key:string)=>key})}));
vi.mock('@/context/AuthContext',()=>({useAuth:()=>({user:{id:'u',role:'accountant'}})}));
vi.mock('@/components/Toast',()=>({useToast:()=>({show:state.show})}));
vi.mock('@/lib/useBranchFilter',()=>({useBranchFilter:()=>state.branch}));
vi.mock('@/lib/useHistoryAccess',()=>({useHistoryAccess:()=>({minIso:null})}));
vi.mock('@/lib/permissions',()=>({useCan:()=> (permission:string)=>state.grants.includes(permission),isAdminRole:()=>false}));
vi.mock('@/context/SettingsContext',()=>({useSettings:()=>({effectiveSettings:()=>({currency:'EGP'})})}));
vi.mock('@/hooks/useBranches',()=>({useBranches:()=>({branches:[]})}));
vi.mock('@/features/accounting/services/reconciliationAccounts',()=>({fetchActiveTreasuryAccounts:state.accounts}));
vi.mock('@/lib/audit',()=>({logAudit:vi.fn()}));
vi.mock('@/hooks/usePaginatedRows',()=>({usePaginatedRows:()=>({rows:[{id:'r',treasury_account:{account_name:'Bank'},statement_date:'2026-10-01',statement_balance:5,book_balance:5,difference:0,status:'open'}],loading:false,error:null,total:1,hasMore:false,loadMore:vi.fn(),refresh:vi.fn()})}));
import { ReconciliationPage } from '@/features/accounting/pages/ReconciliationPage';
beforeEach(()=>{
 state.grants=['accounts.view'];state.branch='A';state.accounts.mockReset().mockResolvedValue([]);state.create.mockReset();state.add.mockReset();state.match.mockReset();state.complete.mockReset();state.show.mockReset();
 state.detail.mockReset().mockResolvedValue({data:{success:true,header:{id:'r',status:'open',account_name:'Bank',statement_balance:5,book_balance:5,difference:0},statement_lines:[],book_candidates:[]},error:null});
});
describe('existing bank reconciliation action permission',()=>{
 it('allows viewing open reconciliations without offering write actions, even with account management',async()=>{
  state.grants.push('accounts.manage');render(<ReconciliationPage/>);
  expect(screen.queryByRole('button',{name:'reconciliation'})).toBeNull();
  fireEvent.click(screen.getAllByRole('button',{name:'view'})[0]);
  const dialog=within(await screen.findByRole('dialog'));
  expect(dialog.queryByRole('button',{name:'addStatementLine'})).toBeNull();expect(dialog.queryByRole('button',{name:'complete'})).toBeNull();
  expect(state.create).not.toHaveBeenCalled();expect(state.add).not.toHaveBeenCalled();expect(state.complete).not.toHaveBeenCalled();
 });
 it('uses reconciliation permission independently and removes write controls after revocation',async()=>{
  state.grants.push('accounting.reconciliation.manage');const view=render(<ReconciliationPage/>);
  expect(screen.getByRole('button',{name:'reconciliation'})).toBeVisible();
  fireEvent.click(screen.getAllByRole('button',{name:'view'})[0]);
  const dialog=within(await screen.findByRole('dialog'));
  expect(dialog.getByRole('button',{name:'addStatementLine'})).toBeVisible();expect(dialog.getByRole('button',{name:'complete'})).toBeVisible();
  state.grants=['accounts.view'];view.rerender(<ReconciliationPage/>);
  expect(screen.queryByRole('button',{name:'complete'})).toBeNull();expect(screen.queryByRole('button',{name:'addStatementLine'})).toBeNull();
  expect(state.complete).not.toHaveBeenCalled();
 });
});

const bank=(id:string,branch='A')=>({id,branch_id:branch,account_name:'Bank '+id,account_type:'bank',kind:'bank',scope:'branch',is_active:true});
describe('actual branch bank eligibility for new reconciliation',()=>{
 it('shows no eligible bank and never offers cash fallback',async()=>{
  state.grants.push('accounting.reconciliation.manage');
  state.accounts.mockResolvedValue([{...bank('cash'),account_type:'cash',kind:'branch_cash',account_name:'Cash drawer'},bank('foreign','B'),{...bank('inactive'),is_active:false}]);
  render(<ReconciliationPage/>);
  expect(await screen.findByText('No active bank account for this branch. Add a bank account first.')).toBeVisible();
  expect(screen.getByTestId('create-bank-reconciliation')).toBeDisabled();
  expect(state.create).not.toHaveBeenCalled();
 });
 it('allows only the actual active branch bank and sends its exact ID',async()=>{
  state.grants.push('accounting.reconciliation.manage');
  state.accounts.mockResolvedValue([bank('valid'),{...bank('cash'),account_type:'cash',kind:'branch_cash'},bank('foreign','B'),{...bank('main'),scope:'organization'}]);
  state.create.mockResolvedValue({data:{success:true,reconciliation_id:'native-reconciliation'},error:null});
  render(<ReconciliationPage/>);
  await waitFor(()=>expect(screen.getByTestId('create-bank-reconciliation')).toBeEnabled());
  fireEvent.click(screen.getByTestId('create-bank-reconciliation'));
  const dialog=within(await screen.findByRole('dialog'));
  const account=dialog.getByLabelText('accountName');
  expect(within(account).getAllByRole('option').map(o=>(o as HTMLOptionElement).value)).toEqual(['','valid']);
  fireEvent.change(account,{target:{value:'valid'}});
  fireEvent.change(dialog.getByLabelText('statementBalance'),{target:{value:'0'}});
  fireEvent.click(dialog.getByRole('button',{name:'reconciliation'}));
  await waitFor(()=>expect(state.create).toHaveBeenCalledWith(expect.objectContaining({p_branch_id:'A',p_treasury_account_id:'valid',p_statement_balance:0})));
 });
 it('ignores late bank account response from previously selected branch',async()=>{
  state.grants.push('accounting.reconciliation.manage');
  let resolveA!:(a:unknown[])=>void;const delayed=new Promise<unknown[]>(r=>{resolveA=r;});
  state.accounts.mockImplementation((branch:string)=>branch==='A'?delayed:Promise.resolve([bank('B-only','B')]));
  const view=render(<ReconciliationPage/>);
  state.branch='B';view.rerender(<ReconciliationPage/>);
  await waitFor(()=>expect(screen.getByTestId('create-bank-reconciliation')).toBeEnabled());
  resolveA([bank('stale-A','A')]);
  fireEvent.click(screen.getByTestId('create-bank-reconciliation'));
  const dialog=within(await screen.findByRole('dialog'));
  expect(within(dialog.getByLabelText('accountName')).getAllByRole('option').map(o=>(o as HTMLOptionElement).value)).toEqual(['','B-only']);
  expect(state.create).not.toHaveBeenCalled();
 });
});

it('shows a meaningful committed reconciliation conflict rather than success',async()=>{
 state.grants.push('accounting.reconciliation.manage');
 state.complete.mockResolvedValue({data:{success:false,error:'BOOK_ENTRY_ALREADY_MATCHED'},error:null});
 render(<ReconciliationPage/>);fireEvent.click(screen.getAllByRole('button',{name:'view'})[0]);
 const dialog=within(await screen.findByRole('dialog'));
 fireEvent.click(dialog.getByRole('button',{name:'complete'}));
 await waitFor(()=>expect(state.show).toHaveBeenCalledWith('This book entry has already been matched to another line.','error'));
 expect(state.show).not.toHaveBeenCalledWith('complete','success');
 expect(dialog.getByRole('button',{name:'complete'})).toBeVisible();
});
