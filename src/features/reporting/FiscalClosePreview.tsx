import { useEffect, useRef, useState } from 'react';
import { accounting } from '@/api';
import { useAuth } from '@/context/AuthContext';
import { useLanguage } from '@/context/LanguageContext';
import { useSettings } from '@/context/SettingsContext';
import { useBranches } from '@/hooks/useBranches';
import { useCan } from '@/lib/permissions';
import { useReportPermissionVersion } from '@/hooks/useReportPermissionVersion';

export type CarryDecision = '' | 'keep' | 'revise' | 'zero';
export function proposedMinor(value: string): number | null {
  if (!/^-?\d{1,12}(?:\.\d{1,2})?$/.test(value.trim())) return null;
  const [whole, fraction=''] = value.trim().replace(/^-/, '').split('.');
  const n=Number(whole)*100+Number(fraction.padEnd(2,'0'));
  return Number.isSafeInteger(n) ? (value.trim().startsWith('-') ? -n : n) : null;
}
type CloseResult=NonNullable<Awaited<ReturnType<typeof accounting.getBranchTreasuryFinalCloses>>['data']>;
type CloseRow=NonNullable<CloseResult['rows']>[number];
export type ClosePeriodKind = 'month'|'year';
export function periodBounds(kind:ClosePeriodKind,value:string,currentMonth:string): {start:string;end:string;next:string}|null {
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(currentMonth))return null;
  if(kind==='year'){
    if(!/^\d{4}$/.test(value)||Number(value)<1900||value>currentMonth.slice(0,4))return null;
    return {start:value+'-01-01',end:value+'-12-31',next:String(Number(value)+1)};
  }
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)||Number(value.slice(0,4))<1900||value>currentMonth)return null;
  const year=Number(value.slice(0,4)),month=Number(value.slice(5,7));
  const end=new Date(Date.UTC(year,month,0)).getUTCDate();
  const next=month===12?(year+1)+'-01':year+'-'+String(month+1).padStart(2,'0');
  return {start:value+'-01',end:value+'-'+String(end).padStart(2,'0'),next};
}
export function savedPeriodEvidence(data: CloseResult | null, branch: string, period:{start:string;end:string}|null): CloseRow | null {
  if(!period||!data?.success||data.branch_id!==branch||!Array.isArray(data.rows))return null;
  const matches=data.rows.filter(row=>row.kind==='close'&&row.business_date>=period.start&&row.business_date<=period.end&&row.daily_close_id&&/^\d{4}-\d{2}-\d{2}$/.test(row.business_date))
    .sort((a,b)=>b.business_date.localeCompare(a.business_date));
  return matches.length&&matches[0].business_date!==matches[1]?.business_date?matches[0]:null;
}
const categories=[
 {id:'cash',ar:'نقدي الفرع',en:'Branch cash'},
 {id:'bank',ar:'البنك',en:'Bank'},
 {id:'card',ar:'فيزا لم تُسوَّ',en:'Unsettled card'},
 {id:'receivable',ar:'مديونيات العملاء والموظفين',en:'Customer and employee receivables'},
 {id:'payable',ar:'مديونيات الموردين',en:'Supplier payables'},
 {id:'stock',ar:'المخزون (لكل صنف ودفعة ووحدة)',en:'Inventory (per item, batch, unit)'},
 {id:'transit',ar:'تحويلات ومخزون بالطريق',en:'Transfers and stock in transit'},
 {id:'main',ar:'الخزنة الرئيسية',en:'Main treasury'},
 {id:'accounts',ar:'الحسابات والأرصدة الختامية',en:'Accounts and closing balances'},
] as const;
type Category=typeof categories[number]['id'];
type Choice={decision:CarryDecision;value:string;reason:string;evidence:string};
const initial:Choice={decision:'',value:'',reason:'',evidence:''};

/** Preview-only. Role display narrows UI; existing RPC permissions remain authoritative.
 * Eligibility is server-confirmed for the selected branch; no confirmation/commit API exists.
 */
export function FiscalClosePreview({branch}: {branch:string|null}) {
 const {user}=useAuth(); const {lang}=useLanguage(); const ar=lang==='ar';
 const can=useCan(); const permissionVersion=useReportPermissionVersion();
 const permitted=user?.role==='owner'&&user.is_active===true&&can('history.unlimited')&&can('reports.financial')&&can('accounts.view')&&can('accounting.reconciliation.manage');
 if(!permitted)return null;
 return <OwnerPreview key={JSON.stringify([user?.id,branch,permissionVersion])} branch={branch} userId={user?.id??''} ar={ar}/>;
}
function OwnerPreview({branch,userId,ar}:{branch:string|null;userId:string;ar:boolean}){
 const {branches}=useBranches(); const {branchSettingsMap,effectiveSettings}=useSettings();
 const selected=branch?branches.find(b=>b.id===branch&&b.is_active&&b.organization_id):undefined;
 if(!selected)return null;
 return <Eligibility key={JSON.stringify([userId,selected.id,selected.organization_id,ar])} branch={selected.id} name={selected.name} currency={effectiveSettings(selected.id)?.currency??null} cutoff={branchSettingsMap[selected.id]?.business_day_end??null} mode={branchSettingsMap[selected.id]?.business_day_mode??null} ar={ar}/>;
}
type PreviewProps={branch:string;name:string|null;currency:string|null;cutoff:string|null;mode:string|null;ar:boolean};
function Eligibility(props:PreviewProps){
 const [allowed,setAllowed]=useState(false);
 const {branch}=props;
 useEffect(()=>{
  let current=true;
  const controller=new AbortController();
  void (async()=>{
   try{const r=await accounting.canReviewFiscalPeriod({p_branch_id:branch},controller.signal);if(current)setAllowed(r.error===null&&r.data===true);}
   catch{if(current)setAllowed(false);}
  })();
  return()=>{current=false;controller.abort();};
 },[branch]);
 if(!allowed)return null;
 return <Preview {...props} onAuthorityLost={()=>setAllowed(false)}/>;
}
function Preview({branch,name,currency,cutoff,mode,ar,onAuthorityLost}:PreviewProps&{onAuthorityLost:()=>void}){
 const [open,setOpen]=useState(false);const [busy,setBusy]=useState(false);
 const [status,setStatus]=useState<'idle'|'unavailable'|'loaded'>('idle');
 const [dataset,setDataset]=useState<CloseResult|null>(null);const [choices,setChoices]=useState<Partial<Record<Category,Choice>>>({});
 const currentMonth=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Cairo',year:'numeric',month:'2-digit'}).formatToParts(new Date()).filter(p=>p.type==='year'||p.type==='month').reduce((acc,p)=>({...acc,[p.type]:p.value}),{} as {year?:string;month?:string});
 const current=(currentMonth.year??'')+'-'+(currentMonth.month??'');
 const [kind,setKind]=useState<ClosePeriodKind>('year');
 const [month,setMonth]=useState(current);
 const [year,setYear]=useState(current.slice(0,4));
 const period=periodBounds(kind,kind==='year'?year:month,current);
 const record=savedPeriodEvidence(dataset,branch??'',period);
 const revision=useRef(0);
 useEffect(()=>()=>{revision.current++},[]);
 async function load(){
  if(!branch||busy||dataset||!period)return;
  const token=++revision.current;setBusy(true);setStatus('idle');
  try {
   const eligibility=await accounting.canReviewFiscalPeriod({p_branch_id:branch});
   if(token!==revision.current)return;
   if(eligibility.error||eligibility.data!==true){onAuthorityLost();return;}
   const response=await accounting.getBranchTreasuryFinalCloses({p_branch_id:branch,p_limit:365});
   if(token!==revision.current)return;
   if(response.error||!response.data?.success||response.data.branch_id!==branch){setStatus('unavailable');return;}
   setDataset(response.data);setStatus('loaded');
  }catch{if(token===revision.current)setStatus('unavailable');}
  finally{if(token===revision.current)setBusy(false);}
 }
 function change(id:Category,patch:Partial<Choice>){setChoices(old=>({...old,[id]:{...(old[id]??initial),...patch}}));}
 const money=(v:number|null|undefined)=>typeof v==='number'&&Number.isFinite(v)&&currency?new Intl.NumberFormat(ar?'ar-EG-u-nu-latn':'en',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v)+' '+currency:(ar?'غير متاح':'Unavailable');
 return <section className="space-y-3 rounded border border-ui-border bg-ui-surface p-4" data-testid="annual-close-preview">
   <button type="button" className="rounded border border-ui-border px-4 py-2 font-bold" onClick={()=>setOpen(v=>!v)}>{ar?'إغلاق الفترة (مراجعة)':'Period close (review)'}</button>
   {open&&<>
    <p role="alert" className="rounded bg-ui-warning-soft p-3">{ar?'مراجعة شاملة لشهر أو سنة قبل الإغلاق. لا تُحفظ المقترحات ولا تُجمّد الفترة الحالية بهذه النسخة. القفلات اليومية ليست أرصدة افتتاحية مؤكدة.':'Comprehensive review before monthly or yearly closing. Proposals are not saved and this version does not seal periods. Daily closes do not establish a verified opening.'}</p>
    <div className="rounded border border-ui-border p-3">
     <h3 className="font-bold">{ar?'نطاق الإغلاق الشامل وتجميد الفترة السابقة':'Full close and historical period seal'}</h3>
     <p>{ar?'المبيعات والمرتجعات، المشتريات، المخزون والإنتاج، المصروفات، الخزائن والتحويلات، الحسابات والمديونيات، الطلبات والورديات والعمليات المفتوحة.':'Sales and returns, purchases, inventory and production, expenses, treasuries and transfers, accounts and debts, orders, shifts and outstanding operations.'}</p>
     <p>{ar?'عند تفعيل الإغلاق الحقيقي بعد اكتمال الفحوص، تظل تقارير الفترة السابقة للعرض فقط ويُمنع تسجيل أو تعديل الحركات عليها. لم يتم تفعيل ذلك الآن.':'Once the actual seal is available and verified, historical reports remain read-only and backdated writes are refused. This is not yet active.'}</p>
    </div>
    <div className="flex flex-wrap items-center gap-3">
     <label>{ar?'نوع الفترة':'Period type'} <select value={kind} onChange={e=>{setKind(e.target.value as ClosePeriodKind);setChoices({});}} className="rounded border border-ui-border bg-ui-surface p-2"><option value="month">{ar?'شهر':'Month'}</option><option value="year">{ar?'سنة':'Year'}</option></select></label>
     {kind==='month'?<label>{ar?'الشهر':'Month'} <input type="month" value={month} min="1900-01" max={current} onChange={e=>{setMonth(e.target.value);setChoices({});}} className="rounded border border-ui-border p-2"/></label>:<label>{ar?'السنة':'Year'} <input inputMode="numeric" value={year} maxLength={4} onChange={e=>{setYear(e.target.value);setChoices({});}} className="w-24 rounded border border-ui-border p-2"/></label>}
     {period&&<span>{period.start} — {period.end} · {ar?'افتتاح الفترة التالية:':'Next period opening:'} {period.next}</span>}
    </div>
    {!period&&<p role="alert">{ar?'اختر فترة صحيحة لا تتجاوز الشهر أو السنة الحالية.':'Select a valid period no later than the current month or year.'}</p>}
    <p>{ar?'الفترة الحالية للمعاينة والتحضير فقط حتى اكتمال إقفالها النهائي.':'The current period is preparation-only until its final close is complete.'}</p>
    <p>{ar?'فرع المراجعة فقط:':'Review branch only:'} {name??(ar?'اختر فرعًا مصرحًا به':'Select an authorized branch')} · {ar?'عملة العرض:':'Currency:'} {currency??(ar?'غير متاحة':'Unavailable')}</p>
    <p>{ar?'نهاية يوم العمل حسب الإعداد الحالي:':'Current configured day cutoff:'} {mode==='fixed_time'&&cutoff?cutoff:(ar?'تحتاج تحقق':'Needs verification')} · {ar?'لا تعتبر التوقيت الحالي دليلاً على قفلة الفترة.':'Current cutoff is not period-close evidence.'}</p>
    <button type="button" onClick={()=>void load()} disabled={!branch||busy||!period||!!dataset} className="rounded border border-ui-border px-4 py-2 font-bold disabled:opacity-50">{busy?(ar?'جارٍ التحميل…':'Loading…'):dataset?(ar?'تم تحميل القفلات المتاحة':'Available closes loaded'):(ar?'عرض القفلات المحفوظة المتاحة':'Read available saved closes')}</button>
    {status==='loaded'&&period&&!record&&<p role="alert">{ar?'لا توجد قفلة يومية مؤكدة المصدر ضمن النتائج المسترجعة للفترة المختارة؛ تغطية الفترة والرصيد غير مؤكدين.':'No uniquely identified daily close in returned results for this period; coverage and balance are unverified.'}</p>}
    {status==='unavailable'&&<p role="alert">{ar?'تعذر قراءة المصدر المصرح به. لا تُستخدم أي أرقام بديلة.':'Authorized source unavailable. No substitute values used.'}</p>}
    {record&&<div className="rounded border border-ui-border p-3"><p>{ar?'آخر قفلة يومية ضمن النتائج المسترجعة (ليست أرصدة إغلاق الفترة أو افتتاح الفترة التالية):':'Last daily close in returned results (not period ending or verified opening balances):'} {record.business_date}</p><p>{ar?'صافي النقدي':'Net cash'}: {money(record.cash_after_outflows)} · {ar?'الفيزا المسجلة باليوم':'Recorded daily card'}: {money(record.card)}</p>{record.business_date!==period?.end&&<p role="status">{ar?'اليوم المعروض ليس آخر يوم في الفترة؛ لا يوجد إثبات اكتمال الإغلاق.':'Displayed day is not period end; completeness is not established.'}</p>}</div>}
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><thead className="bg-ui-page-alt"><tr>{(ar?['البند','الرصيد المؤكد آخر الفترة','الاختيار','المقترح أول الفترة التالية','الفرق','السبب','مرجع الإثبات']:['Item','Verified period ending','Choice','Proposed next-period opening','Difference','Reason','Evidence reference']).map(h=><th key={h} className="p-3 text-start">{h}</th>)}</tr></thead>
    <tbody>{categories.map(cat=>{const c=choices[cat.id]??initial;const editable=cat.id==='cash'||cat.id==='bank';const p=c.decision==='zero'?0:c.decision==='revise'?proposedMinor(c.value):null;return <tr key={cat.id} className="border-t border-ui-border"><th scope="row" className="p-3 text-start">{ar?cat.ar:cat.en}</th><td className="p-3">{ar?'غير مؤكد':'Unverified'}</td><td className="p-3"><select aria-label={(ar?cat.ar:cat.en)+' '+(ar?'اختيار':'choice')} value={c.decision} onChange={e=>change(cat.id,{decision:e.target.value as CarryDecision})} className="rounded border border-ui-border bg-ui-surface p-2"><option value="">{ar?'اختر':'Choose'}</option><option value="keep">{ar?'استمرار':'Keep'}</option><option value="revise">{ar?'تعديل':'Revise'}</option><option value="zero">{ar?'بداية بصفر':'Start at zero'}</option></select></td><td className="p-3">{editable&&c.decision==='revise'?<input inputMode="decimal" value={c.value} aria-label={(ar?cat.ar:cat.en)+' '+(ar?'مقترح':'proposal')} onChange={e=>change(cat.id,{value:e.target.value})} aria-invalid={c.value!==''&&p===null} className="w-32 rounded border border-ui-border p-2" />:editable&&p===0?money(0):(ar?'يحتاج تفاصيل المصدر':'Needs source details')}</td><td className="p-3">{ar?'غير متاح دون أصل مؤكد':'Unavailable without verified original'}</td><td className="p-3"><input aria-label={(ar?cat.ar:cat.en)+' '+(ar?'سبب':'reason')} value={c.reason} onChange={e=>change(cat.id,{reason:e.target.value})} className="w-44 rounded border border-ui-border p-2"/></td><td className="p-3"><input aria-label={(ar?cat.ar:cat.en)+' '+(ar?'إثبات':'evidence')} value={c.evidence} onChange={e=>change(cat.id,{evidence:e.target.value})} className="w-44 rounded border border-ui-border p-2"/></td></tr>})}</tbody></table></div>
    <p>{ar?'البدء بصفر أو التعديل مجرد اقتراح. لا يمحو مخزونًا أو دينًا أو حركة بنكية، ويلزم إثبات وتسوية منفصلة.':'Zero or revise is only a proposal; it never erases stock, debt, or bank movements and requires separate reconciled evidence.'}</p>
    <p role="alert">{ar?'الإغلاق النهائي غير متاح: لم تكتمل مطابقة جميع الفروع والأرصدة والعمليات المفتوحة ولا حماية الفترة السابقة من التعديل.':'Final close unavailable: organization-wide verified balances, open operations and an enforced immutable period seal are still required.'}</p>
    <button type="button" disabled className="rounded bg-ui-primary px-4 py-2 text-ui-primary-fg opacity-50">{ar?'اعتماد الإغلاق (غير متاح)':'Confirm close (unavailable)'}</button>
   </>}
 </section>;
}
