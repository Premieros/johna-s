import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import type {FiscalSavedPeriodReview,FiscalSavedPeriodReviewStatus} from '@/api/domains/accounting';
import {useAuth} from '@/context/AuthContext';
import {useLanguage} from '@/context/LanguageContext';
import {useCan} from '@/lib/permissions';
import {useReportPermissionVersion} from '@/hooks/useReportPermissionVersion';
import {OwnerOpeningCandidates} from './OwnerOpeningCandidates';

const statuses:Record<FiscalSavedPeriodReviewStatus,[string,string]>={
 recorded_consistent:['قفلة محفوظة متسقة زمنيًا','Saved close with consistent dates'],
 missing_saved_close:['لا توجد قفلة محفوظة','No saved close'],
 duplicate_saved_close:['أكثر من سجل لنفس اليوم','Duplicate records'],
 not_final:['اليوم غير مقفل نهائيًا','Day is not finally closed'],
 saved_window_unverified:['توقيت القفلة غير مثبت','Saved closing window not verified'],
 saved_window_conflicting:['توقيت القفلة غير متطابق','Conflicting saved closing window'],
 not_elapsed_or_not_saved:['اليوم الحالي أو لاحقًا؛ لا قفلة محفوظة','Current or future date without a saved close'],
};
const isoDate=/^\d{4}-\d{2}-\d{2}$/;
const n=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const moneyValid=(v:unknown)=>v===null||(typeof v==='number'&&Number.isFinite(v));
export function savedPeriodBounds(kind:'year'|'month',value:string,currentMonth:string){
 if(kind==='year'){
  if(!/^\d{4}$/.test(value)||Number(value)<1900||value>currentMonth.slice(0,4))return null;
  return {from:value+'-01-01',to:value+'-12-31'};
 }
 if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)||value<'1900-01'||value>currentMonth)return null;
 const y=Number(value.slice(0,4)),m=Number(value.slice(5));const end=new Date(Date.UTC(y,m,0)).getUTCDate();
 return {from:value+'-01',to:value+'-'+String(end).padStart(2,'0')};
}
export function OwnerSavedPeriodReview({branch}:{branch:string|null}){
 const {user}=useAuth(),{lang}=useLanguage();const can=useCan(),permissionVersion=useReportPermissionVersion();
 if(!branch||user?.role!=='owner'||user.is_active!==true||!can('history.unlimited')||!can('reports.financial')||!can('accounts.view')||!can('accounting.reconciliation.manage'))return null;
 return <Eligibility key={JSON.stringify([user.id,branch,permissionVersion])} branch={branch} ar={lang==='ar'}/>;
}
function Eligibility({branch,ar}:{branch:string;ar:boolean}){
 const [allowed,setAllowed]=useState(false);
 useEffect(()=>{const c=new AbortController();let current=true;void accounting.canReviewFiscalPeriod({p_branch_id:branch},c.signal).then(r=>{if(current)setAllowed(!r.error&&r.data===true);}).catch(()=>{if(current)setAllowed(false);});
 return()=>{current=false;c.abort();};},[branch]);
 if(!allowed)return null;
 return <Review branch={branch} ar={ar} onAuthorityLost={()=>setAllowed(false)}/>;
}
function Review({branch,ar,onAuthorityLost}:{branch:string;ar:boolean;onAuthorityLost:()=>void}){
 const l=(a:string,b:string)=>ar?a:b;
 const currentParts=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Cairo',year:'numeric',month:'2-digit'}).formatToParts(new Date());
 const currentMonth=(currentParts.find(p=>p.type==='year')?.value??'')+'-'+(currentParts.find(p=>p.type==='month')?.value??'');
 const y=Number(currentMonth.slice(0,4)),m=Number(currentMonth.slice(5));
 const previousMonth=m===1?(y-1)+'-12':y+'-'+String(m-1).padStart(2,'0');
 const [open,setOpen]=useState(false),[kind,setKind]=useState<'year'|'month'>('year'),[year,setYear]=useState(String(y-1)),[month,setMonth]=useState(previousMonth);
 const [result,setResult]=useState<FiscalSavedPeriodReview|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[page,setPage]=useState(0),[onlyProblems,setOnlyProblems]=useState(false),[filterBranch,setFilterBranch]=useState('');
 const controller=useRef<AbortController|null>(null),generation=useRef(0);
 useEffect(()=>()=>{generation.current++;controller.current?.abort();},[]);
 const period=savedPeriodBounds(kind,kind==='year'?year:month,currentMonth);
 function clear(){generation.current++;controller.current?.abort();setResult(null);setBusy(false);setError('');setPage(0);setFilterBranch('');}
 function valid(p:FiscalSavedPeriodReview|null|undefined,from:string,to:string){
  if(!p?.success||p.period_start!==from||p.through_date!==to||p.source_class!=='original_saved_daily_closes'||p.review_only!==true
   ||p.period_sealed!==false||p.opening_applied!==false||p.historically_certified!==false||p.owner_confirmation_available!==false
   ||!Array.isArray(p.branches)||!Array.isArray(p.rows)||!p.summary||p.branches.length===0||p.rows.length>20000)return false;
  const branchIds=new Set(p.branches.map(b=>b.branch_id));const sum=p.summary;
  if(!branchIds.has(branch)||branchIds.size!==p.branches.length||!p.branches.every(b=>typeof b.branch_id==='string'&&typeof b.name==='string')||!Object.values(sum).every(n))return false;
  const actualDays=Math.round((Date.parse(to)-Date.parse(from))/86400000)+1;
  if(sum.expected_dates!==p.rows.length||sum.expected_dates!==actualDays*branchIds.size||
   sum.recorded_consistent+sum.missing_saved_close+sum.not_elapsed_or_not_saved+sum.unresolved_saved_dates!==sum.expected_dates)return false;
  const dates=new Set<string>();
  for(const r of p.rows){
   const k=r.branch_id+':'+r.business_date;
   if(!branchIds.has(r.branch_id)||!isoDate.test(r.business_date)||r.business_date<from||r.business_date>to||!Object.prototype.hasOwnProperty.call(statuses,r.source_status)||!n(r.source_rows)||!moneyValid(r.recorded_cash)||!moneyValid(r.recorded_card)||!(r.recorded_currency===null||typeof r.recorded_currency==='string'&&/^[A-Z]{3}$/.test(r.recorded_currency))||dates.has(k))return false;
   dates.add(k);
  }return true;
 }
 async function load(){
  if(!period||busy)return;
  setResult(null);setError('');setPage(0);setFilterBranch('');
  const req=++generation.current;controller.current?.abort();const c=new AbortController();controller.current=c;setBusy(true);
  try{
   const eligibility=await accounting.canReviewFiscalPeriod({p_branch_id:branch},c.signal);
   if(req!==generation.current)return;
   if(eligibility.error||eligibility.data!==true){onAuthorityLost();return;}
   const r=await accounting.getFiscalOwnerSavedPeriodReview({p_branch_id:branch,p_from_date:period.from,p_to_date:period.to},c.signal);
   if(req!==generation.current)return;
   if(r.error||!valid(r.data,period.from,period.to)){
    setError(r.data?.error==='FISCAL_REVIEW_ACTIVE_BRANCH_SCOPE_INCOMPLETE'?l('المراجعة تحتاج صلاحية كل الفروع النشطة. لم تُعرض نتائج جزئية.','Review requires access to every active branch; no partial results displayed.'):l('تعذر قراءة إقفالات الفترة من المصدر. لم تُستخدم أرقام بديلة.','Could not read saved period closes. No substitute figures were used.'));return;
   }
   setResult(r.data);
  }catch{if(req===generation.current)setError(l('تعذر قراءة إقفالات الفترة.','Could not read saved period closes.'));}
  finally{if(req===generation.current)setBusy(false);}
 }
 const filtered=(result?.rows??[]).filter(r=>(!filterBranch||r.branch_id===filterBranch)&&(!onlyProblems||r.source_status!=='recorded_consistent'));
 const pageRows=filtered.slice(page*25,page*25+25);
 const money=(v:number|null)=>v===null?'—':new Intl.NumberFormat(ar?'ar-EG-u-nu-latn':'en',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v);
 return <section data-testid="owner-saved-period-review" className="space-y-3 rounded border border-ui-border bg-ui-surface p-4">
  <button type="button" className="rounded bg-ui-primary px-4 py-2 font-bold text-ui-primary-fg" onClick={()=>{if(open)clear();setOpen(!open);}}>{l('بدء مراجعة إغلاق الفترة','Start period close review')}</button>
  {open&&<>
   <p role="alert" className="rounded bg-ui-warning-soft p-3">{l('المراجعة الفعلية للإقفالات المحفوظة فقط. لا تُغلق الفترة ولا يُثبت أو يُعدّل رصيد افتتاحي بهذه الخطوة.','Review the actual saved daily closes only. This does not seal the period or establish/change opening balances.')}</p>
   <div className="flex flex-wrap items-end gap-3">
    <label>{l('نوع الفترة','Period type')} <select value={kind} onChange={e=>{clear();setKind(e.target.value as 'year'|'month');}}><option value="year">{l('سنة','Year')}</option><option value="month">{l('شهر','Month')}</option></select></label>
    {kind==='year'?<label>{l('السنة','Year')} <input inputMode="numeric" maxLength={4} value={year} onChange={e=>{clear();setYear(e.target.value);}} className="w-24 rounded border p-2"/></label>:<label>{l('الشهر','Month')} <input type="month" min="1900-01" max={currentMonth} value={month} onChange={e=>{clear();setMonth(e.target.value);}} className="rounded border p-2"/></label>}
    <button type="button" disabled={!period||busy} onClick={()=>void load()} className="rounded border px-3 py-2">{busy?l('جارٍ الفحص…','Checking…'):l('فحص إقفالات كل الفروع','Check saved closes for all branches')}</button>
   </div>
   {period&&<p>{period.from} — {period.to}</p>}
   {!period&&<p role="alert">{l('اختر شهرًا أو سنة صحيحة.','Choose a valid month or year.')}</p>}
   {error&&<p role="alert">{error}</p>}
   {result?.summary&&<>
    <div data-testid="owner-saved-period-summary" className="rounded border p-3 space-y-1">
     <p>{l('الفروع النشطة','Active branches')}: {result.branches?.length} · {l('أيام التقويم في جميع الفروع','Calendar branch-days')}: {result.summary.expected_dates}</p>
     <p>{l('قفلات متسقة زمنيًا','Consistent saved closes')}: {result.summary.recorded_consistent} · {l('أيام بلا قفلة','Missing saved closes')}: {result.summary.missing_saved_close} · {l('أيام غير محسومة','Unresolved saved closes')}: {result.summary.unresolved_saved_dates}</p>
     <p>{l('أيام حالية أو لاحقة بلا قفلة','Current/future dates without a close')}: {result.summary.not_elapsed_or_not_saved} · {l('فروع غير نشطة تحتاج مراجعة منفصلة','Inactive branches require separate review')}: {result.summary.inactive_branch_count}</p>
     <p>{l('أيام التقويم تُحسب لكل فرع على حدة، ولا تعني أنه عمل كل يوم. الأرقام المعروضة ليست رصيد الخزنة أو البنك أو رصيد افتتاح السنة. اليوم بلا قفلة أو الشرطة لا يعني صفرًا.','Calendar dates are counted per branch, not assumed trading days. Displayed daily figures are not treasury, bank or verified opening balances. A missing day or dash means unavailable, not zero.')}</p>
    </div>
    <div className="flex flex-wrap gap-3">
     <label>{l('الفرع','Branch')} <select value={filterBranch} onChange={e=>{setFilterBranch(e.target.value);setPage(0);}}><option value="">{l('كل الفروع','All branches')}</option>{result.branches?.map(b=><option key={b.branch_id} value={b.branch_id}>{b.name}</option>)}</select></label>
     <label><input type="checkbox" checked={onlyProblems} onChange={e=>{setOnlyProblems(e.target.checked);setPage(0);}}/> {l('الأيام غير المحسومة فقط','Unresolved dates only')}</label>
    </div>
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><thead><tr>{[l('الفرع','Branch'),l('التاريخ','Date'),l('حالة المصدر','Source status'),l('صافي النقدي المسجل','Recorded net cash'),l('الفيزا المسجلة','Recorded card'),l('عملة المصدر','Saved currency')].map(x=><th key={x} className="p-2 text-start">{x}</th>)}</tr></thead><tbody>{pageRows.map(r=><tr key={r.branch_id+':'+r.business_date} className="border-t"><td className="p-2">{result.branches?.find(b=>b.branch_id===r.branch_id)?.name}</td><td className="p-2">{r.business_date}</td><td className="p-2">{l(...statuses[r.source_status])}</td><td className="p-2 text-end">{money(r.recorded_cash)}</td><td className="p-2 text-end">{money(r.recorded_card)}</td><td className="p-2">{r.recorded_currency??'—'}</td></tr>)}</tbody></table></div>
    <div className="flex gap-3"><button type="button" disabled={page===0} onClick={()=>setPage(p=>p-1)}>{l('السابق','Previous')}</button><span>{filtered.length?page*25+1:0}–{Math.min((page+1)*25,filtered.length)} / {filtered.length}</span><button type="button" disabled={(page+1)*25>=filtered.length} onClick={()=>setPage(p=>p+1)}>{l('التالي','Next')}</button></div>
   </>}
   {result&&period&&<OwnerOpeningCandidates key={period.from+':'+period.to} branch={branch} from={period.from} to={period.to} ar={ar}/>}
   <p>{l('المتبقي قبل الاعتماد: إثبات أرصدة الخزائن والبنوك والفيزا والمخزون والمديونيات، وإكمال حماية التسجيل والتقارير للفترتين.','Before confirmation: verify treasury, bank, card, inventory and party balances, and complete posting/report isolation for both periods.')}</p>
   <button type="button" disabled className="rounded border px-3 py-2 opacity-60">{l('اعتماد الإغلاق النهائي (غير متاح)','Confirm final close (unavailable)')}</button>
  </>}
 </section>;
}
