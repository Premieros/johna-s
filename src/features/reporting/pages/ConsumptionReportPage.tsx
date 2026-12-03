import { useLayoutEffect, useRef, useState } from 'react';
import { reporting } from '@/api';
import type { ConsumptionLatestResult, ConsumptionLatestRow, ManufacturedUnitConsumptionRow } from '@/api/domains/reporting';
import { useAuth } from '@/context/AuthContext';
import { useLanguage } from '@/context/LanguageContext';
import { useCan } from '@/lib/permissions';
import { useBranchFilter } from '@/lib/useBranchFilter';
import { useHistoryAccess } from '@/lib/useHistoryAccess';
import { useReportPermissionVersion } from '@/hooks/useReportPermissionVersion';
import { useSettings } from '@/context/SettingsContext';
import { formatFinancialCurrency, todayISO } from '@/lib/format';
import { userFacingErrorMessage } from '@/lib/userFacingError';
import { exportToExcelAdvanced } from '@/lib/excel';
import { openPrintWindow } from '@/lib/reportExport';
import { Button } from '@/components/Button';
import { CompactReportToolbar } from '../CompactReportToolbar';
import { useColumnPreferences } from '../useColumnPreferences';
import { ColumnPicker } from '../ColumnPicker';
import { orderReportColumns } from '../reportColumnLayout';
import { MAX_REPORT_SOURCE_ROWS } from '../reportReadLimits';
import { useSearchParams } from 'react-router-dom';

type Query = { from: string; to: string; group: 'material' | 'product' | 'unit'; search: string };
type Snapshot = { scope: string; query: Query; page: number; result: ConsumptionLatestResult };
const validDate = (value: string | null) => value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : todayISO();

export function ConsumptionReportPage({fixedGroup}: {fixedGroup?: Query['group']} = {}) {
 const { lang } = useLanguage(); const ar = lang === 'ar'; const can = useCan();
 const { user } = useAuth(); const branch = useBranchFilter(); const history = useHistoryAccess();
 const { effectiveSettings } = useSettings();
 const currency = effectiveSettings(branch)?.currency || 'EGP';
 const permissionVersion = useReportPermissionVersion(); const [params] = useSearchParams();
 const allowed = can('reports.view') && can('reports.costing');
 const scope = JSON.stringify([branch,user?.id,user?.role,permissionVersion,allowed,history.unlimited,lang]);
 const liveScope = useRef(scope); liveScope.current = scope;
 const [query,setQuery] = useState<Query>(() => ({ from: validDate(params.get('from')), to: validDate(params.get('to')), group: fixedGroup || 'material', search: '' }));
 const [snapshot,setSnapshot] = useState<Snapshot | null>(null);
 const [busy,setBusy] = useState(false); const [error,setError] = useState<unknown>(null);
 const pending = useRef<AbortController | null>(null);
 const { visibleColumns,toggleColumn,showAllColumns,columnOrder,moveColumn,resetColumnOrder } = useColumnPreferences(`recorded_consumption_v2_${fixedGroup || 'material'}_${lang}`);
 useLayoutEffect(() => { pending.current?.abort(); setSnapshot(null); setError(null); setBusy(false); return () => pending.current?.abort(); },[scope]);
 const result = snapshot?.scope === scope ? snapshot : null;
 const text = (arabic: string,english: string) => ar ? arabic : english;
 const edit = (change: Partial<Query>) => setQuery(previous => ({ ...previous,...change }));
 const dirty = !!result && JSON.stringify(query)!==JSON.stringify(result.query);
 const group = result?.query.group ?? query.group;
 const units = group === 'unit';
 const byProduct = group === 'product';
 const reportRows = (data: ConsumptionLatestResult) => units ? data.manufactured_units || [] : data.rows;
 const reportCount = (data: ConsumptionLatestResult) => units ? data.manufactured_unit_count ?? 0 : data.summary.count;
 const labels = {
  inventory_unit_name: text('الوحدة المصنعة','Manufactured unit'),inventory_unit_code: text('كود الوحدة المصنعة','Manufactured unit code'),
  branch_name: text('الفرع','Branch'),product_name: text('المنتج','Product'),raw_material_name: text('الخامة','Material'),raw_material_code: text('الكود','Code'),
  unit_name: text('الوحدة','Unit'),consumed_quantity: text('المستهلك قبل الإرجاع','Gross consumption'),returned_quantity: text('الكمية المعادة','Returned quantity'),
  net_quantity: text('صافي الاستهلاك','Net consumption'),consumption_value: text('قيمة الاستهلاك المسجلة','Recorded consumption value'),
 };
 const keys = (Object.keys(labels) as Array<keyof typeof labels>).filter(key => {
  if (units) return ['branch_name','product_name','inventory_unit_name','inventory_unit_code','consumed_quantity','returned_quantity','net_quantity'].includes(key);
  if (key==='product_name') return byProduct;
  return key!=='inventory_unit_name' && key!=='inventory_unit_code';
 });
 const columns = orderReportColumns(keys.map(key => labels[key]),columnOrder).filter(key => !visibleColumns || visibleColumns.includes(key));
 const number = (value: number) => new Intl.NumberFormat(lang,{ maximumFractionDigits:6 }).format(value);
 const money = (value: number) => formatFinancialCurrency(value,currency,lang);
 const display = (key: string, value: unknown) => typeof value==='number' ? key===labels.consumption_value ? money(value) : number(value) : String(value ?? '');
 const value = (row: Record<string,unknown>,key: keyof typeof labels): string | number => {
  if (key==='product_name') return String(row.product_name || text('غير منسوب إلى منتج','Unattributed'));
  return typeof row[key] === 'number' ? row[key] as number : String(row[key] ?? '—');
 };
 const records = (rows: Array<ConsumptionLatestRow | ManufacturedUnitConsumptionRow>) => rows.map(row => Object.fromEntries(keys.filter(key => columns.includes(labels[key])).map(key => [labels[key],value(row as unknown as Record<string,unknown>,key)])));
 async function fetchPage(q: Query,page: number,size: number,signal: AbortSignal) {
  const dates = history.clampRange(q.from,q.to);
  if (!dates.from || !dates.to || dates.from>dates.to) throw new Error(text('حدد فترة صحيحة','Select a valid period'));
  const args = { p_branch_id:branch || null,p_from_date:dates.from,p_to_date:dates.to,p_search:q.search.trim(),p_page:page,p_page_size:size };
  const response = q.group==='material' ? await reporting.getRecordedConsumptionReport(args,signal) : await reporting.getRecordedConsumptionBreakdown({...args,p_group_by:q.group},signal);
  signal.throwIfAborted(); if (response.error) throw response.error;
  if (!response.data || !Array.isArray(response.data.rows) || !response.data.summary || response.data.pricing_basis!=='recorded_ledger' || (q.group==='unit' && (!Array.isArray(response.data.manufactured_units) || response.data.manufactured_unit_count == null))) throw new Error('REPORT_SOURCE_INVALID');
  return response.data;
 }
 async function run(page=0,q=query) {
  if (!allowed) return; pending.current?.abort(); const controller=new AbortController(); pending.current=controller;
  const requestScope=scope; setBusy(true); setError(null);
  try { const data=await fetchPage(q,page,100,controller.signal); if(liveScope.current===requestScope) setSnapshot({scope:requestScope,query:{...q},page,result:data}); }
  catch(failure) { if(!controller.signal.aborted && liveScope.current===requestScope) { setSnapshot(null); setError(failure); } }
  finally { if(pending.current===controller && liveScope.current===requestScope) setBusy(false); }
 }
 async function exportAll(kind: 'excel'|'print') {
  if (!result || busy || !columns.length || (kind==='excel' ? !can('reports.export') : !can('reports.print'))) return;
  const win=kind==='print' ? window.open('','_blank') : undefined;
  pending.current?.abort(); const controller=new AbortController(); pending.current=controller; const requestScope=scope;
  setBusy(true);setError(null);
  try {
   if(reportCount(result.result)>MAX_REPORT_SOURCE_ROWS) throw new Error('REPORT_SOURCE_LIMIT');
   // One bounded export read: repeating small pages would recompute the entire
   // aggregation/summary for every page. Screen reads stay at 100 rows.
   const data=await fetchPage(result.query,0,Math.max(1,reportCount(result.result)),controller.signal);
   if(JSON.stringify(data.summary)!==JSON.stringify(result.result.summary) || reportRows(data).length!==reportCount(data) || reportCount(data)!==reportCount(result.result)) throw new Error(text('تغيرت البيانات؛ أعد عرض التقرير قبل التصدير','Data changed; refresh before exporting'));
   const rows=reportRows(data);
   if(liveScope.current!==requestScope || controller.signal.aborted) { win?.close();return; }
   const output=records(rows);
   const unattributed = text('صفوف بدون رابط تاريخي مؤكد بالمنتج','Rows without a confirmed historical product link');
   const scopeNote = units
    ? text('حركات صرف ومرتجعات الوحدات المصنعة المسجلة فقط؛ الوحدات التي فُككت إلى خامات دون تسجيل حركة وحدة ليست جزءًا من هذا التقرير.','Only posted manufactured-unit issues and returns are included. Units expanded into raw materials without a posted unit movement are not included.')
    : text('الكميات والتكاليف من حركات المخزون التاريخية المسجلة، دون إعادة تقييم أو احتساب وصفات. لا يشمل الهالك المستقل.','Quantities and costs come from recorded inventory movements. No repricing or recipe recalculation. Standalone waste is excluded.');
   const sourceNote = group==='material' ? scopeNote : `${scopeNote} · ${unattributed}: ${data.summary.unattributed_count}`;
   const title = units ? text('الاستهلاك الفعلي المسجل للوحدات المصنعة','Recorded manufactured-unit consumption') :
    byProduct ? text('الاستهلاك الفعلي المسجل حسب المنتج','Recorded consumption by product') : text('الاستهلاك الفعلي المسجل للخامات','Recorded actual material consumption');
   const totalLabel=text('إجمالي قيمة الاستهلاك','Total consumption value');
   const missingLabel=text('خامات بها حركات بتكلفة صفر مسجلة','Materials with recorded zero-cost movements');
   if(kind==='excel') await exportToExcelAdvanced({data:output,columns,filename:`recorded_${group}_consumption`,sheetName:'Consumption',title,subtitle:`${result.result.from} — ${result.result.to} · ${currency}`,totalRow:units?undefined:{[labels.consumption_value]:result.result.summary.total,[missingLabel]:result.result.summary.unpriced_count},currencyColumns:[labels.consumption_value],sourceNote,lang});
   else openPrintWindow({title,subtitle:units?sourceNote:`${sourceNote} · ${totalLabel}: ${money(result.result.summary.total)} · ${missingLabel}: ${result.result.summary.unpriced_count}`,headers:columns,rows:[...output.map(row=>columns.map(key=>display(key,row[key]))),columns.map(key=>key===labels.consumption_value?money(data.summary.total):key===labels.raw_material_name?text('الإجمالي','Total'):'')],lang},win);
  } catch(failure) { win?.close();if(!controller.signal.aborted && liveScope.current===requestScope) setError(failure); }
  finally { if(pending.current===controller && liveScope.current===requestScope)setBusy(false); }
 }
 if(!allowed) return <p role="alert">{text('ليس لديك صلاحية عرض تكلفة الاستهلاك','Consumption costing permission is required')}</p>;
 return <section data-testid="purchase-consumption-report" className="space-y-3">
  <p role="note" className="text-xs text-ui-muted">{text('يعرض الاستهلاك الفعلي من حركات المخزون المسجلة، دون إعادة حساب الوصفات أو الأسعار.','Shows actual consumption from recorded inventory movements without recalculating recipes or prices.')}</p>
  {units && <p role="note" className="text-sm text-ui-muted">{text('يعرض حركات الوحدات المصنعة المسجلة فقط. عند صرف الخامات مباشرة دون تسجيل حركة للوحدة، تظهر الخامات في تقرير الخامات ولا نحتسب وحدات افتراضية.','Shows posted manufactured-unit movements only. Raw materials issued directly appear in the materials report; no hypothetical unit quantities are inferred.')}</p>}
  {!history.unlimited && <p role="status" className="text-sm text-ui-warning">{text('البيانات والإجماليات تخضع لصلاحية الاطلاع على التاريخ؛ يلزم التاريخ الكامل لمراجعة شهر كامل.','History visibility applies to rows and totals. Full history permission is needed for a complete month review.')}</p>}
  <form onSubmit={event=>{event.preventDefault();if(!busy)void run();}}>
   <CompactReportToolbar
    lang={lang}
    activeCount={Number(!!query.search.trim()) + Number(query.group === 'product')}
    summary={<bdi className="font-semibold text-ui-text">{query.from} – {query.to}</bdi>}
    actions={<Button type="submit" size="sm" disabled={busy}>{busy?text('جارٍ التحميل…','Loading…'):text('عرض التقرير','Run report')}</Button>}
   >
    <div className="grid grid-cols-1 items-end gap-2 min-[360px]:grid-cols-2 lg:grid-cols-4">
     <label className="min-w-0 text-xs">{text('من','From')}<input aria-label={text('من','From')} type="date" value={query.from} onChange={event=>edit({from:event.target.value})} className="mt-1 block h-9 w-full min-w-0 rounded border border-ui-border bg-ui-surface px-2" /></label>
     <label className="min-w-0 text-xs">{text('إلى','To')}<input aria-label={text('إلى','To')} type="date" value={query.to} onChange={event=>edit({to:event.target.value})} className="mt-1 block h-9 w-full min-w-0 rounded border border-ui-border bg-ui-surface px-2" /></label>
     {!fixedGroup && <label className="min-w-0 text-xs">{text('العرض حسب','Group by')}<select aria-label={text('العرض حسب','Group by')} value={query.group} onChange={event=>edit({group:event.target.value as Query['group']})} className="mt-1 block h-9 w-full rounded border border-ui-border bg-ui-surface px-2"><option value="material">{text('الخامة','Material')}</option><option value="product">{text('المنتج والخامة','Product and material')}</option></select></label>}
     <label className="min-w-0 text-xs">{text('بحث بالخامة أو المنتج أو الكود','Material, product or code')}<input type="search" value={query.search} onChange={event=>edit({search:event.target.value})} className="mt-1 block h-9 w-full rounded border border-ui-border bg-ui-surface px-2" /></label>
    </div>
   </CompactReportToolbar>
  </form>
  {dirty && <p role="status">{text('تغيّرت الفلاتر؛ اضغط عرض التقرير لتطبيقها. النتيجة أدناه للفترة السابقة.','Filters changed. Run the report to apply them; results below use the previous selection.')}</p>}
  {!!error && <p role="alert" className="text-ui-danger">{userFacingErrorMessage(error, lang, { operation: 'read' })}</p>}
  {result && <>
   <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
    <p>{result.result.from} — {result.result.to} · {text('وقت استخراج البيانات','Data generated')}: {new Date(result.result.generated_at).toLocaleString(lang,{timeZone:'Africa/Cairo'})} · {text('عدد الصفوف','Rows')}: {reportCount(result.result)} {!units && <>· <strong>{text('إجمالي قيمة الاستهلاك','Total consumption value')}: {money(result.result.summary.total)}</strong></>}</p>
    <div className="flex gap-2"><ColumnPicker columns={keys.map(key=>labels[key])} visibleColumns={visibleColumns} onToggle={key=>toggleColumn(key,keys.map(item=>labels[item]))} hiddenCount={keys.length-columns.length} onShowAll={showAllColumns} onMove={(key,direction)=>moveColumn(key,direction,keys.map(item=>labels[item]))} onResetOrder={resetColumnOrder} lang={lang} />
    {can('reports.export') && <Button variant="outline" disabled={busy || !columns.length} onClick={()=>void exportAll('excel')}>Excel</Button>}
    {can('reports.print') && <Button variant="outline" disabled={busy || !columns.length} onClick={()=>void exportAll('print')}>{text('طباعة / PDF','Print / PDF')}</Button>}</div>
   </div>
   {!units && result.result.summary.unpriced_count>0 && <p role="status" className="rounded bg-ui-warning-soft p-3">{text('خامات بها حركات بتكلفة صفر مسجلة','Materials with recorded zero-cost movements')}: {result.result.summary.unpriced_count}</p>}
   {group !== 'material' && result.result.summary.unattributed_count>0 && <p role="status" className="rounded bg-ui-warning-soft p-3">{text('صفوف بدون رابط تاريخي مؤكد بالمنتج؛ تظهر كحركات غير منسوبة دون تخمين.','Rows without a confirmed historical product link are shown as unattributed, without guessing.')}: {result.result.summary.unattributed_count}</p>}
   <div className="report-grid rounded-lg border border-ui-border" data-explicit-primary="true"><table className="w-full border-collapse text-sm"><thead className="sticky top-0 z-10 bg-ui-page-alt"><tr>{columns.map(key=><th key={key} data-primary={key===(columns.includes(units?labels.inventory_unit_name:labels.raw_material_name)?(units?labels.inventory_unit_name:labels.raw_material_name):columns[0])} scope="col" className="whitespace-nowrap border-b border-ui-border px-3 py-3 text-start">{key}</th>)}</tr></thead><tbody>{records(reportRows(result.result)).map((row,index)=><tr key={index} className="odd:bg-ui-surface even:bg-ui-page-alt hover:bg-ui-primary/5">{columns.map(key=><td key={key} data-primary={key===(columns.includes(units?labels.inventory_unit_name:labels.raw_material_name)?(units?labels.inventory_unit_name:labels.raw_material_name):columns[0])} className="whitespace-nowrap border-b border-ui-border px-3 py-2 tabular-nums">{display(key,row[key])}</td>)}</tr>)}</tbody><tfoot><tr data-testid="consumption-grand-total">{columns.map(key=><td key={key} data-primary={key===(columns.includes(units?labels.inventory_unit_name:labels.raw_material_name)?(units?labels.inventory_unit_name:labels.raw_material_name):columns[0])}>{key===labels.consumption_value ? `${money(result.result.summary.total)}` : key===(units?labels.inventory_unit_name:labels.raw_material_name) ? `${text('إجمالي التقرير الكامل','Full report total')} · ${reportCount(result.result)}` : ''}</td>)}</tr></tfoot></table>{!reportRows(result.result).length && <p className="p-6 text-center">{units?text('لا توجد حركات وحدات مصنعة مسجلة في الفترة','No recorded manufactured-unit movements in this period'):text('لا توجد حركات استهلاك مسجلة في الفترة','No recorded consumption movements in this period')}</p>}</div>
   <div className="flex items-center justify-center gap-3"><Button variant="outline" disabled={busy || result.page===0} onClick={()=>void run(result.page-1,result.query)}>{text('السابق','Previous')}</Button><span>{result.page+1} / {Math.max(1,Math.ceil(reportCount(result.result)/100))}</span><Button variant="outline" disabled={busy || (result.page+1)*100>=reportCount(result.result)} onClick={()=>void run(result.page+1,result.query)}>{text('التالي','Next')}</Button></div>
  </>}
 </section>;
}
