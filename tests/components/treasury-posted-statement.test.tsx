import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { beforeEach,describe,expect,it,vi } from 'vitest';
const q=vi.hoisted(()=>{
 const chain={select:vi.fn(),or:vi.fn(),gte:vi.fn(),lt:vi.fn(),order:vi.fn(),range:vi.fn()};
 return {chain,from:vi.fn()};
});
vi.mock('@/api',()=>({supabase:{from:q.from}}));
import { TreasuryAccountMovementStatement } from '@/features/accounting/components/TreasuryAccountMovementStatement';
import { movementAmounts,movementCategory,readPostedTreasuryMovements,statementRange,summarizeMovements,type PostedTreasuryMovement } from '@/features/accounting/services/postedTreasuryStatement';
import type { TreasurySource } from '@/lib/types';
const cash='11111111-1111-4111-8111-111111111111', bank='22222222-2222-4222-8222-222222222222', main='33333333-3333-4333-8333-333333333333', sibling='44444444-4444-4444-8444-444444444444';
const account=(id:string,branch:string,scope:'branch'|'organization',name:string,type:'cash'|'bank'='cash')=>({id,branch_id:branch,scope,account_name:name,account_type:type,balance:123.45} as TreasurySource);
const accounts=[account(cash,'A','branch','A cash'),account(bank,'A','branch','A bank','bank'),account(main,'A','organization','Main cash'),account(sibling,'B','branch','B cash')];
const row=(id:string,type:string,ref:string|null,from:string|null,to:string|null,amount:number):PostedTreasuryMovement=>({id,created_at:'2026-11-20T09:00:00Z',transaction_type:type,reference_type:ref,reference_number:'QA-'+id,notes:'Synthetic movement',from_account_id:from,to_account_id:to,amount});
const rows=[row('in','deposit',null,null,cash,100),row('supplier','withdrawal','supplier_payment',cash,null,30),row('expense','withdrawal','expense',cash,null,20),row('return','deposit','expense_reversal',null,cash,5),row('transfer','transfer','treasury_transfer',cash,main,25),row('other','withdrawal',null,cash,null,10)];
const app=(selected=accounts,view:'branch'|'main'='branch',branch='A')=><TreasuryAccountMovementStatement accounts={selected} branch={branch} view={view} lang="en" currency="EGP" />;
beforeEach(()=>{vi.resetAllMocks();q.from.mockReturnValue(q.chain);for(const k of ['select','or','gte','lt','order'] as const)q.chain[k].mockReturnValue(q.chain);q.chain.range.mockResolvedValue({data:rows,error:null});});
describe('posted treasury account movements, not closing reconstruction',()=>{
 it('uses signed exact account directions and preserves discrete recorded types',()=>{
  expect(summarizeMovements(rows,cash)).toMatchObject({inflow:105,outflow:85,net:20,categories:[
   {category:'deposit',inflow:100,outflow:0,net:100},{category:'supplier_payment',inflow:0,outflow:30,net:-30},{category:'expense',inflow:0,outflow:20,net:-20},{category:'expense_reversal',inflow:5,outflow:0,net:5},{category:'transfer',inflow:0,outflow:25,net:-25},{category:'withdrawal',inflow:0,outflow:10,net:-10}
  ]});
  expect(movementAmounts(rows[4],main)).toEqual({inflow:25,outflow:0,net:25});
  expect(movementAmounts(rows[4],bank)).toBeNull();
  expect(summarizeMovements([...rows,rows[0]],cash)).toBeNull();
  expect(movementCategory(row('unknown','withdrawal','unexpected',cash,null,1))).toBe('other');
 });
 it('rejects invalid/excess/unauthorized history intervals and bounds the exact read',async()=>{
  const range=statementRange('2026-11-01','2026-11-30')!;
  expect(statementRange('2026-11-01','2026-12-02')).toBeNull();
  expect(statementRange('2026-02-30','2026-03-01')).toBeNull();
  expect(statementRange('2026-11-01','2026-11-30','2026-11-02T00:00:00Z')).toBeNull();
  await expect(readPostedTreasuryMovements('invalid',range,0)).rejects.toThrow();
  expect(q.from).not.toHaveBeenCalled();
  const result=await readPostedTreasuryMovements(cash,range,0);
  expect(result.rows).toEqual(rows);expect(q.from).toHaveBeenCalledWith('treasury_transactions');
  expect(q.chain.or).toHaveBeenCalledWith(`from_account_id.eq.${cash},to_account_id.eq.${cash}`);
  expect(q.chain.gte).toHaveBeenCalledWith('created_at',range.startIso);expect(q.chain.lt).toHaveBeenCalledWith('created_at',range.endExclusiveIso);expect(q.chain.range).toHaveBeenCalledWith(0,50);
 });
 it('explicit read only, account scope, recorded balance separate, categories and no mutation',async()=>{
  render(app());expect(q.from).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Treasury account statement (posted movements)'}));expect(q.from).not.toHaveBeenCalled();
  const select=screen.getByLabelText('Account') as HTMLSelectElement;
  expect(Array.from(select.options).map(o=>o.value)).toEqual(['',cash,bank]);
  fireEvent.change(select,{target:{value:cash}});fireEvent.change(screen.getByLabelText('From date'),{target:{value:'2026-11-01'}});fireEvent.change(screen.getByLabelText('To date'),{target:{value:'2026-11-30'}});
  expect(q.from).not.toHaveBeenCalled();
  expect(screen.getByText(/Recorded current account balance/).textContent).toContain('123.45 EGP');
  fireEvent.click(screen.getByRole('button',{name:'Read statement'}));
  const result=within(await screen.findByTestId('posted-statement-totals'));
  expect(result.getByText('20.00 EGP')).toBeTruthy();
  expect(within(screen.getByTestId('posted-statement-category-totals')).getByText('Supplier payment')).toBeTruthy();
  const statement=within(screen.getByTestId('posted-statement-rows'));
  expect(statement.getByText('QA-supplier')).toBeTruthy();
  expect(statement.getByText('Transfer out')).toBeTruthy();
  expect(screen.getByText(/No verified period opening/)).toBeTruthy();
  expect(q.from).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText('Account'),{target:{value:bank}});
  await waitFor(()=>expect(screen.queryByTestId('posted-statement-rows')).toBeNull());
  expect(q.from).toHaveBeenCalledTimes(1);
 });
 it('fails closed on account-scope mismatch and main account list stays separate',async()=>{
  render(app(accounts,'main'));fireEvent.click(screen.getByRole('button',{name:'Treasury account statement (posted movements)'}));
  const select=screen.getByLabelText('Account') as HTMLSelectElement;expect(Array.from(select.options).map(o=>o.value)).toEqual(['',main]);
  fireEvent.change(select,{target:{value:main}});fireEvent.change(screen.getByLabelText('From date'),{target:{value:'2026-11-01'}});fireEvent.change(screen.getByLabelText('To date'),{target:{value:'2026-11-30'}});
  fireEvent.click(screen.getByRole('button',{name:'Read statement'}));
  await screen.findByText(/Retrieved movements could not be verified/);
  expect(screen.queryByTestId('posted-statement-rows')).toBeNull();
 });
 it('ignores a response from the previous account while a new account is selected',async()=>{
  let resolvePage:(value:unknown)=>void=()=>{};
  q.chain.range.mockImplementationOnce(()=>new Promise(resolve=>{resolvePage=resolve;}));
  render(app());fireEvent.click(screen.getByRole('button',{name:'Treasury account statement (posted movements)'}));
  const select=screen.getByLabelText('Account');
  fireEvent.change(select,{target:{value:cash}});fireEvent.change(screen.getByLabelText('From date'),{target:{value:'2026-11-01'}});fireEvent.change(screen.getByLabelText('To date'),{target:{value:'2026-11-30'}});
  fireEvent.click(screen.getByRole('button',{name:'Read statement'}));
  fireEvent.change(select,{target:{value:bank}});
  await act(async()=>{resolvePage({data:rows,error:null});});
  expect(screen.queryByTestId('posted-statement-rows')).toBeNull();expect(q.from).toHaveBeenCalledTimes(1);
 });
 it('pagination extra row is bounded and a foreign/unverified row rejects rather than becomes zero',async()=>{
  const range=statementRange('2026-11-01','2026-11-30')!;
  q.chain.range.mockResolvedValueOnce({data:Array.from({length:51},(_,i)=>({...rows[0],id:String(i)})),error:null});
  const page=await readPostedTreasuryMovements(cash,range,0);expect(page.rows).toHaveLength(50);expect(page.hasMore).toBe(true);
  q.chain.range.mockResolvedValueOnce({data:[{...rows[0],to_account_id:sibling}],error:null});
  await expect(readPostedTreasuryMovements(cash,range,50)).rejects.toThrow();
 });
});
