import { supabase } from '@/api';
import { reportDateRangeUtc } from '@/lib/businessTime';

export interface PostedTreasuryMovement {
  id: string;
  created_at: string;
  transaction_type: 'transfer'|'deposit'|'withdrawal'|string;
  reference_type: string|null;
  reference_number: string|null;
  notes: string|null;
  from_account_id: string|null;
  to_account_id: string|null;
  amount: number;
}
export const STATEMENT_PAGE_SIZE=50;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function statementRange(from:string,to:string,minIso?:string|null) {
  const valid=(s:string)=>/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
  if(!valid(from)||!valid(to)||from>to||(Date.parse(to)-Date.parse(from))/86400000>30)return null;
  try{
    const range=reportDateRangeUtc(from,to);
    if(minIso&&(!Number.isFinite(Date.parse(minIso))||Date.parse(range.startIso)<Date.parse(minIso)))return null;
    return range;
  }catch{return null;}
}
export type MovementCategory='supplier_payment'|'expense'|'expense_reversal'|'transfer'|'deposit'|'withdrawal'|'other';
export function movementCategory(row:PostedTreasuryMovement):MovementCategory {
  if(row.reference_type==='supplier_payment'&&row.transaction_type==='withdrawal')return 'supplier_payment';
  if(row.reference_type==='expense'&&row.transaction_type==='withdrawal')return 'expense';
  if(row.reference_type==='expense_reversal'&&row.transaction_type==='deposit')return 'expense_reversal';
  if(row.transaction_type==='transfer')return 'transfer';
  if(row.transaction_type==='deposit'&&!row.reference_type)return 'deposit';
  if(row.transaction_type==='withdrawal'&&!row.reference_type)return 'withdrawal';
  return 'other';
}
export function movementAmounts(row:PostedTreasuryMovement,accountId:string):{inflow:number;outflow:number;net:number}|null {
  if(row.from_account_id!==accountId&&row.to_account_id!==accountId)return null;
  if(typeof row.amount!=='number'||!Number.isFinite(row.amount)||row.amount<0||!Number.isSafeInteger(Math.round(row.amount*100)))return null;
  const cents=Math.round(row.amount*100);
  const inflow=row.to_account_id===accountId?cents:0,outflow=row.from_account_id===accountId?cents:0;
  return {inflow:inflow/100,outflow:outflow/100,net:(inflow-outflow)/100};
}
export function summarizeMovements(rows:PostedTreasuryMovement[],accountId:string){
  const sums=new Map<MovementCategory,{inflow:number;outflow:number;net:number}>();
  let inflow=0,outflow=0;
  if(new Set(rows.map(row=>row.id)).size!==rows.length)return null;
  for(const row of rows){
    const value=movementAmounts(row,accountId);if(!value)return null;
    const key=movementCategory(row),old=sums.get(key)??{inflow:0,outflow:0,net:0};
    const i=Math.round(value.inflow*100),o=Math.round(value.outflow*100);
    inflow+=i;outflow+=o;old.inflow+=i;old.outflow+=o;old.net=old.inflow-old.outflow;
    if(![inflow,outflow,inflow-outflow,old.inflow,old.outflow,old.net].every(Number.isSafeInteger))return null;
    sums.set(key,old);
  }
  return {inflow:inflow/100,outflow:outflow/100,net:(inflow-outflow)/100,categories:Array.from(sums,([category,v])=>({category,inflow:v.inflow/100,outflow:v.outflow/100,net:v.net/100}))};
}
/** Read only through existing tenant/RLS-controlled table. Explicit account scope
 * and date range, 51 rows max, no all-history export or reconstructed opening. */
export async function readPostedTreasuryMovements(accountId:string,range:{startIso:string;endExclusiveIso:string},offset:number){
  if(!uuid.test(accountId)||!Number.isSafeInteger(offset)||offset<0||offset>10000||!Number.isFinite(Date.parse(range.startIso))||!Number.isFinite(Date.parse(range.endExclusiveIso))||Date.parse(range.startIso)>=Date.parse(range.endExclusiveIso)||Date.parse(range.endExclusiveIso)-Date.parse(range.startIso)>32*86400000)throw new Error('INVALID_STATEMENT_SCOPE');
  const {data,error}=await supabase.from('treasury_transactions')
    .select('id,created_at,transaction_type,reference_type,reference_number,notes,from_account_id,to_account_id,amount')
    .or(`from_account_id.eq.${accountId},to_account_id.eq.${accountId}`)
    .gte('created_at',range.startIso).lt('created_at',range.endExclusiveIso)
    .order('created_at',{ascending:true}).order('id',{ascending:true})
    .range(offset,offset+STATEMENT_PAGE_SIZE);
  if(error||!Array.isArray(data))throw new Error('FINANCE_BALANCE_UNAVAILABLE');
  const page=data as PostedTreasuryMovement[];
  if(page.some(row=>!row.id||!movementAmounts(row,accountId)||!Number.isFinite(Date.parse(row.created_at))||Date.parse(row.created_at)<Date.parse(range.startIso)||Date.parse(row.created_at)>=Date.parse(range.endExclusiveIso)))throw new Error('FINANCE_BALANCE_UNAVAILABLE');
  return {rows:page.slice(0,STATEMENT_PAGE_SIZE),hasMore:page.length>STATEMENT_PAGE_SIZE};
}
