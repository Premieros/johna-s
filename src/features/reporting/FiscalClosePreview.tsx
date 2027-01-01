import { useEffect, useRef, useState } from 'react';
import { accounting } from '@/api';
import { useAuth } from '@/context/AuthContext';
import { useLanguage } from '@/context/LanguageContext';
import { useSettings } from '@/context/SettingsContext';
import { useBranches } from '@/hooks/useBranches';
import { useCan } from '@/lib/permissions';
import { useReportPermissionVersion } from '@/hooks/useReportPermissionVersion';
import { addIsoDays } from '@/lib/businessTime';
import { ProspectiveOpeningDraft, prospectiveConfiguredCutoff } from './ProspectiveOpeningDraft';
import { BoundOwnerOpeningReview } from './BoundOwnerOpeningReview';
export { proposedMinor } from './ProspectiveOpeningDraft';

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
 const {branches,loading:branchLoading,error:branchError}=useBranches(); const {branchSettingsMap,effectiveSettings,loading:settingsLoading}=useSettings();
 const selected=branch?branches.find(b=>b.id===branch&&b.is_active&&b.organization_id):undefined;
 if(!selected||branchLoading||branchError||settingsLoading)return null;
 const config=branchSettingsMap[selected.id];const start=config?.business_day_start??null;const cutoff=config?.business_day_end??null;
 const mode=config?.business_day_mode??null;const currency=effectiveSettings(selected.id)?.currency??null;
 return <Eligibility key={JSON.stringify([userId,selected.id,selected.organization_id,ar,start,cutoff,mode,currency])} branch={selected.id} name={selected.name} currency={currency} start={start} cutoff={cutoff} mode={mode} ar={ar}/>;
}
type PreviewProps={branch:string;name:string|null;currency:string|null;start:string|null;cutoff:string|null;mode:string|null;ar:boolean};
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
function Preview({branch,name,currency,start,cutoff,mode,ar,onAuthorityLost}:PreviewProps&{onAuthorityLost:()=>void}){
 const [open,setOpen]=useState(false);const [busy,setBusy]=useState(false);
 const [status,setStatus]=useState<'idle'|'unavailable'|'loaded'>('idle');
 const [dataset,setDataset]=useState<CloseResult|null>(null);
 const [boundDay,setBoundDay]=useState<string|null>(null);
 const currentMonth=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Cairo',year:'numeric',month:'2-digit'}).formatToParts(new Date()).filter(p=>p.type==='year'||p.type==='month').reduce((acc,p)=>({...acc,[p.type]:p.value}),{} as {year?:string;month?:string});
 const current=(currentMonth.year??'')+'-'+(currentMonth.month??'');
 const [kind,setKind]=useState<ClosePeriodKind>('year');
 const [month,setMonth]=useState(current);
 const [year,setYear]=useState(current.slice(0,4));
 const period=periodBounds(kind,kind==='year'?year:month,current);
 const record=savedPeriodEvidence(dataset,branch??'',period);
 const configured=period?prospectiveConfiguredCutoff(period.end,mode,start,cutoff):null;
 // Mount exactly one organization review, independent from the selected-day read states.
 const boundReview=period?<BoundOwnerOpeningReview key={period.end} branch={branch} day={period.end} ar={ar} onBoundDay={setBoundDay}/>:null;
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
 const money=(v:number|null|undefined)=>typeof v==='number'&&Number.isFinite(v)&&currency?new Intl.NumberFormat(ar?'ar-EG-u-nu-latn':'en',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v)+' '+currency:(ar?'غير متاح':'Unavailable');
 return <section className="space-y-3 rounded border border-ui-border bg-ui-surface p-4" data-testid="annual-close-preview">
   <button type="button" className="rounded border border-ui-border px-4 py-2 font-bold" onClick={()=>setOpen(v=>!v)}>{ar?'إغلاق الفترة (مراجعة)':'Period close (review)'}</button>
   {open&&<>
    <p role="alert" className="rounded bg-ui-warning-soft p-3">{ar?'مراجعة قبل فصل الفترات: يمكنك تحضير مقترح افتتاح التقارير الجديدة. هذه النسخة لا تحفظ المقترحات ولا تغلق أو تجمّد أي فترة. القفلات اليومية ليست أرصدة افتتاحية مؤكدة.':'Preparation for separate periods: review a proposed new reporting opening. This version saves no proposal and seals no period. Daily closes do not establish a verified opening.'}</p>
    <div className="rounded border border-ui-border p-3">
     <h3 className="font-bold">{ar?'الفترة السابقة تبقى كما هي عند تفعيل الحماية':'Preserve the previous period when protection is enabled'}</h3>
     <p>{ar?'المبيعات والمرتجعات، المشتريات، المخزون والإنتاج، المصروفات، الخزائن والتحويلات، الحسابات والمديونيات، الطلبات والورديات والعمليات المفتوحة.':'Sales and returns, purchases, inventory and production, expenses, treasuries and transfers, accounts and debts, orders, shifts and outstanding operations.'}</p>
     <p>{ar?'عند تفعيل الإغلاق الحقيقي بعد اكتمال الفحوص، تظل تقارير الفترة السابقة للعرض فقط ويُمنع تسجيل أو تعديل الحركات عليها. لم يتم تفعيل ذلك الآن.':'Once the actual seal is available and verified, historical reports remain read-only and backdated writes are refused. This is not yet active.'}</p>
    </div>
    <div className="flex flex-wrap items-center gap-3">
     <label>{ar?'نوع الفترة':'Period type'} <select value={kind} onChange={e=>{setKind(e.target.value as ClosePeriodKind);}} className="rounded border border-ui-border bg-ui-surface p-2"><option value="month">{ar?'شهر':'Month'}</option><option value="year">{ar?'سنة':'Year'}</option></select></label>
     {kind==='month'?<label>{ar?'الشهر':'Month'} <input type="month" value={month} min="1900-01" max={current} onChange={e=>{setMonth(e.target.value);}} className="rounded border border-ui-border p-2"/></label>:<label>{ar?'السنة':'Year'} <input inputMode="numeric" value={year} maxLength={4} onChange={e=>{setYear(e.target.value);}} className="w-24 rounded border border-ui-border p-2"/></label>}
     {period&&<span>{period.start} — {period.end} · {ar?'افتتاح الفترة التالية:':'Next period opening:'} {addIsoDays(period.end,1)}</span>}
    </div>
    {!period&&<p role="alert">{ar?'اختر فترة صحيحة لا تتجاوز الشهر أو السنة الحالية.':'Select a valid period no later than the current month or year.'}</p>}
    <p>{ar?'يمكن تحضير الاختيارات قبل منتصف الليل، لكن اعتماد الإغلاق يتطلب نهاية يوم العمل الفعلية وآخر قفلات كل الفروع، وقد تكون بعد منتصف الليل.':'Choices may be prepared before midnight; final approval must wait for the actual final workday and all branch closes, which may be after midnight.'}</p>
    <p>{ar?'فرع المراجعة فقط:':'Review branch only:'} {name??(ar?'اختر فرعًا مصرحًا به':'Select an authorized branch')} · {ar?'عملة العرض:':'Currency:'} {currency??(ar?'غير متاحة':'Unavailable')}</p>
    <p data-testid="prospective-configured-cutoff">{ar?'موعد نهاية آخر يوم وفق إعداد الفرع الحالي (القاهرة):':'Configured final workday cutoff (current branch settings, Cairo):'} {configured??(ar?'يتطلب التحقق':'Needs verification')} · {ar?'معاينة للإعداد الحالي فقط، وليست إثباتًا لنهاية تاريخية أو إغلاق فعلي.':'Current configuration preview only, not historical cutoff or completed-close proof.'}</p>
    <p role="status">{ar?'البيانات المعروضة تخص الفرع المختار فقط. لا يتوفر لهذه الواجهة مصدر مثبت لاكتمال نطاق المؤسسة أو تقييم أرصدة الافتتاح.':'The displayed evidence is for the selected branch only. Complete organization scope and opening assessment are not available to this view.'}</p>
    {boundReview}
    <button type="button" onClick={()=>void load()} disabled={!branch||busy||!period||!!dataset} className="rounded border border-ui-border px-4 py-2 font-bold disabled:opacity-50">{busy?(ar?'جارٍ التحميل…':'Loading…'):dataset?(ar?'تم تحميل القفلات المتاحة':'Available closes loaded'):(ar?'عرض القفلات المحفوظة المتاحة':'Read available saved closes')}</button>
    {status==='loaded'&&period&&!record&&<p role="alert">{ar?'لا توجد قفلة يومية مؤكدة المصدر ضمن النتائج المسترجعة للفترة المختارة؛ تغطية الفترة والرصيد غير مؤكدين.':'No uniquely identified daily close in returned results for this period; coverage and balance are unverified.'}</p>}
    {status==='unavailable'&&<p role="alert">{ar?'تعذر قراءة المصدر المصرح به. لا تُستخدم أي أرقام بديلة.':'Authorized source unavailable. No substitute values used.'}</p>}
    {record&&<div className="rounded border border-ui-border p-3"><p>{ar?'آخر قفلة يومية ضمن النتائج المسترجعة (ليست أرصدة إغلاق الفترة أو افتتاح الفترة التالية):':'Last daily close in returned results (not period ending or verified opening balances):'} {record.business_date}</p><p>{ar?'صافي النقدي':'Net cash'}: {money(record.cash_after_outflows)} · {ar?'الفيزا المسجلة باليوم':'Recorded daily card'}: {money(record.card)}</p>{record.business_date!==period?.end&&<p role="status">{ar?'اليوم المعروض ليس آخر يوم في الفترة؛ لا يوجد إثبات اكتمال الإغلاق.':'Displayed day is not period end; completeness is not established.'}</p>}</div>}
    
    {period&&boundDay!==period.end&&<ProspectiveOpeningDraft key={period.end} branch={branch} periodEnd={period.end} currency={currency} ar={ar} observation={null}/>}
    <div role="alert" className="rounded border border-ui-border bg-ui-warning-soft p-3" data-testid="prospective-readiness-blockers">
     <h3 className="font-bold">{ar?'اعتماد الإغلاق غير متاح الآن':'Final close unavailable now'}</h3>
     <ul className="list-disc ps-5"><li>{ar?'إثبات قفلة آخر يوم من كل الفروع بعد موعدها الفعلي':'Final saved close after the real cutoff for every branch'}</li><li>{ar?'إثبات أرصدة افتتاح التقارير والالتزامات والعمليات المعلقة':'Opening assessment, obligations and pending operations'}</li><li>{ar?'منع تعديل كل العمليات السابقة وفصل التقارير القديمة والجديدة':'Protection of every historical writer and separate old/new report reads'}</li></ul>
     <p>{ar?'اعتماد المالك وحده بعد اكتمال الحماية والفحوص. لا يتم اعتماد تلقائي.':'Only the owner may approve once all protections and checks are complete. No automatic confirmation.'}</p>
    </div>
    <button type="button" disabled className="rounded bg-ui-primary px-4 py-2 text-ui-primary-fg opacity-50">{ar?'اعتماد الإغلاق (غير متاح)':'Confirm close (unavailable)'}</button>
   </>}
 </section>;
}
