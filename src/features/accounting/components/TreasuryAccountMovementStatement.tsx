import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { DesignPanel } from '@/components/design';
import { formatFinancialCurrency, todayISO } from '@/lib/format';
import type { TreasurySource } from '@/lib/types';
import { movementAmounts, movementCategory, readPostedTreasuryMovements, statementRange, summarizeMovements, type MovementCategory, type PostedTreasuryMovement } from '../services/postedTreasuryStatement';
const categoryLabels:Record<MovementCategory,[string,string]>={
 supplier_payment:['سداد مورد','Supplier payment'],expense:['مصروف','Expense'],expense_reversal:['رد مصروف','Expense reversal'],transfer:['تحويل','Transfer'],deposit:['إيداع مسجل','Recorded deposit'],withdrawal:['سحب مسجل','Recorded withdrawal'],other:['حركة أخرى','Other movement'],
};
export function TreasuryAccountMovementStatement({accounts,branch,view,currency,lang,minIso}:{accounts:TreasurySource[];branch:string|null;view:'branch'|'main';currency:string;lang:'ar'|'en';minIso?:string|null}) {
 const ar=lang==='ar';const [open,setOpen]=useState(false);
 // Only accounts already returned by the existing authorized transfer read and
 // matching the current branch/main view are selectable. No account discovery.
 const eligible=accounts.filter(a=>view==='main'?a.scope==='organization':a.scope==='branch'&&a.branch_id===branch);
 const [accountId,setAccountId]=useState('');
 const selected=eligible.find(a=>a.id===accountId);
 const today=todayISO();
 const [from,setFrom]=useState(today.slice(0,7)+'-01');const [to,setTo]=useState(today);
 const [rows,setRows]=useState<PostedTreasuryMovement[]>([]);const [loaded,setLoaded]=useState(false);const [more,setMore]=useState(false);
 const [busy,setBusy]=useState(false);const [error,setError]=useState(false);
 const revision=useRef(0);const inFlight=useRef(false);
 useEffect(()=>()=>{revision.current++;inFlight.current=false;},[]);
 const scope=JSON.stringify([branch,view,selected?.id??null,from,to,minIso]);
 const lastScope=useRef(scope);
 const sameScope=lastScope.current===scope;
 useEffect(()=>{revision.current++;inFlight.current=false;setRows([]);setLoaded(false);setMore(false);setError(false);setBusy(false);lastScope.current=scope;},[scope]);
 const range=statementRange(from,to,minIso);
 const safeRows=sameScope&&selected?rows:[];
 const summary=loaded&&sameScope&&selected?summarizeMovements(safeRows,selected.id):null;
 async function load(next=false){
  if(!selected||!range||busy||inFlight.current||(next&&(!sameScope||!more)))return;
  const token=++revision.current;inFlight.current=true;setBusy(true);setError(false);
  if(!next){setRows([]);setLoaded(false);setMore(false);}
  try{
    const result=await readPostedTreasuryMovements(selected.id,range,next?safeRows.length:0);
    if(revision.current!==token)return;
    const combined=next?[...safeRows,...result.rows]:result.rows;
    if(!summarizeMovements(combined,selected.id)){setError(true);setMore(false);setLoaded(false);setRows([]);return;}
    setRows(combined);setLoaded(true);setMore(result.hasMore);
  }catch{if(revision.current===token){setError(true);setMore(false);setLoaded(false);setRows([]);}}
  finally{if(revision.current===token){inFlight.current=false;setBusy(false);}}
 }
 const money=(v:number|null|undefined)=>typeof v==='number'&&Number.isFinite(v)?formatFinancialCurrency(v,currency,lang):(ar?'غير متاح':'Unavailable');
 const label=(k:MovementCategory)=>categoryLabels[k][ar?0:1];
 const date=(s:string)=>new Intl.DateTimeFormat('en-GB',{timeZone:'Africa/Cairo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(s));
 return <DesignPanel testId="treasury-posted-movement-statement" className="ui-accent-finance">
  <Button size="sm" variant="outline" onClick={()=>setOpen(value=>!value)}>{ar?'كشف حساب الخزينة (الحركات المسجلة)':'Treasury account statement (posted movements)'}</Button>
  {open&&<div className="mt-3 space-y-3">
   <p className="text-sm text-ui-muted">{ar?'الحركات الأصلية للحساب المختار، بتاريخ تسجيل الحركة بتوقيت القاهرة. هذا الكشف منفصل عن الإقفالات؛ لا تخصم المصروفات أو المشتريات مرة أخرى من صافي القفلات.':'Original movements of the selected account, by posted timestamp in Cairo. This statement is separate from day closes; do not deduct expenses or purchases again from saved closing cash.'}</p>
   <div className="flex flex-wrap gap-2">
    <label className="text-sm">{ar?'الحساب':'Account'} <select value={selected?.id??''} onChange={e=>setAccountId(e.target.value)} className="rounded border border-ui-border bg-ui-surface p-2"><option value="">{ar?'اختر الحساب':'Choose account'}</option>{eligible.map(a=><option key={a.id} value={a.id}>{a.account_name} · {a.account_type==='cash'?(ar?'نقدي':'Cash'):(ar?'بنك':'Bank')}</option>)}</select></label>
    <label className="text-sm">{ar?'من تاريخ':'From date'} <input type="date" value={from} onChange={e=>setFrom(e.target.value)} className="rounded border border-ui-border p-2" /></label>
    <label className="text-sm">{ar?'إلى تاريخ':'To date'} <input type="date" value={to} onChange={e=>setTo(e.target.value)} className="rounded border border-ui-border p-2" /></label>
    <Button size="sm" onClick={()=>void load()} disabled={!selected||!range||busy}>{ar?'عرض الكشف':'Read statement'}</Button>
   </div>
   {!range&&<p role="alert">{ar?'اختر فترة صحيحة حتى 31 يومًا ضمن التاريخ المسموح.':'Choose a valid interval of up to 31 days within authorized history.'}</p>}
   {selected&&<p>{ar?'رصيد الحساب المسجل عند آخر تحميل:':'Recorded current account balance at last load:'} <b>{money(selected.balance)}</b> · {ar?'ليس رصيد بداية الفترة أو جردًا فعليًا.':'Not the period opening or a physical count.'}</p>}
   {busy&&sameScope&&<p role="status">{ar?'جارٍ تحميل الحركات…':'Loading movements…'}</p>}
   {error&&sameScope&&<p role="alert">{ar?'تعذر التأكد من الحركات المسترجعة؛ أعد تحميل الكشف.':'Retrieved movements could not be verified; reload statement.'}</p>}
   {summary&&sameScope&&<>
    <p className="text-sm">{ar?'صافي الحركات المسترجعة لهذا الحساب فقط، ليس رصيدًا تراكميًا فعليًا. لا يوجد رصيد أول مؤكد للفترة.':'Net retrieved movements for this account only, not a running physical balance. No verified period opening.'} {safeRows.length}{more?(ar?' · توجد صفحات أخرى':' · More pages available'):''}</p>
    <dl className="grid gap-2 sm:grid-cols-3" data-testid="posted-statement-totals">
     <div><dt>{ar?'إجمالي الوارد':'Total inflow'}</dt><dd>{money(summary.inflow)}</dd></div><div><dt>{ar?'إجمالي الصادر':'Total outflow'}</dt><dd>{money(summary.outflow)}</dd></div><div><dt>{ar?'صافي الحركة':'Net movement'}</dt><dd>{money(summary.net)}</dd></div>
    </dl>
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm" data-testid="posted-statement-category-totals"><thead><tr>{(ar?['نوع الحركة','وارد','صادر','صافي']:['Category','Inflow','Outflow','Net']).map(x=><th key={x} className="p-2 text-start">{x}</th>)}</tr></thead><tbody>{summary.categories.map(c=><tr key={c.category}><th scope="row" className="p-2 text-start">{label(c.category)}</th><td className="p-2">{money(c.inflow)}</td><td className="p-2">{money(c.outflow)}</td><td className="p-2">{money(c.net)}</td></tr>)}</tbody></table></div>
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm" data-testid="posted-statement-rows"><thead><tr>{(ar?['التاريخ والوقت','نوع الحركة','المرجع','الوصف','وارد','صادر']:['Date and time','Category','Reference','Description','Inflow','Outflow']).map(x=><th key={x} className="p-2 text-start">{x}</th>)}</tr></thead><tbody>{safeRows.map(row=>{const values=movementAmounts(row,selected!.id);return <tr key={row.id}><td className="p-2">{date(row.created_at)}</td><td className="p-2">{label(movementCategory(row))}</td><td className="p-2">{row.reference_number??'—'}</td><td className="p-2 whitespace-pre-wrap">{row.notes??'—'}</td><td className="p-2">{money(values?.inflow)}</td><td className="p-2">{money(values?.outflow)}</td></tr>})}</tbody></table></div>
    {more&&<Button size="sm" variant="outline" onClick={()=>void load(true)} disabled={busy}>{ar?'تحميل المزيد':'Load more movements'}</Button>}
   </>}
  </div>}
 </DesignPanel>;
}
