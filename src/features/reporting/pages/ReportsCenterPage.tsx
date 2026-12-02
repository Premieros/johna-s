import { PeriodCloseReport } from '../PeriodCloseReport';
import '../reportGrid.css';
import { MonthCloseReview } from '../MonthCloseReview';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ReportsPage } from './ReportsPage';
import { APP_ROUTES, reportScreenRoute } from '@/core/navigation/routes';
import { FinancialReportsPage } from '@/features/accounting/pages/FinancialReportsPage';
import { useCan, type Permission } from '@/lib/permissions';
import { useLanguage } from '@/context/LanguageContext';
import type { ReportType } from '../reportFilters';
import { permittedBasicReports, workspaceViewKey, type WorkspaceView } from '../reportWorkspace';

const ConsumptionReportPage = lazy(() => import('./ConsumptionReportPage').then(module => ({ default: module.ConsumptionReportPage })));

export function ReportsCenterPage() {
  const can = useCan();
  const { lang } = useLanguage();
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { reportKey } = useParams<{ reportKey: string }>();
  const ar = lang === 'ar';
  const [expanded,setExpanded] = useState(false);
  const workspaceSlot = useRef<HTMLDivElement>(null);
  const [workspaceHost] = useState(() => document.createElement('div'));
  // Move the same portal host between the normal layout and the document body.
  // The report DOM remains mounted across fullscreen transitions.
  // A permission fallback can render <Navigate> before the workspace slot exists.
  // Reconcile the host on every committed render so the next route render
  // attaches the portal without remounting its report contents.
  useLayoutEffect(() => {
    const target = expanded ? document.body : workspaceSlot.current;
    if (target && workspaceHost.parentNode !== target) target.appendChild(workspaceHost);
  });
  useEffect(() => () => {
    workspaceHost.remove();
  }, [workspaceHost]);
  useEffect(() => {
    if (!expanded) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('[data-testid="modal-root"]')) setExpanded(false);
    };
    document.addEventListener('keydown', close);
    return () => { document.body.style.overflow = previous; document.removeEventListener('keydown', close); };
  }, [expanded]);
  const reports = useMemo(() => permittedBasicReports(permission => can(permission as Permission)), [can]);
  const financial = location.pathname === APP_ROUTES.financialReports || params.get('section') === 'financial' || !!params.get('view');
  const requested = reportKey ?? (financial ? `financial:${params.get('view') || 'trial_balance'}` : workspaceViewKey((params.get('type') || 'sales') as ReportType));
  const report = reports.find(item => item.views.some(view => view.key === requested)) || reports[0];
  const view = report?.views.find(item => item.key === requested) || report?.views[0];
  const select = useCallback((target: WorkspaceView, period?: {from:string;to:string}) => {
    const next = new URLSearchParams();
    for (const key of ['from', 'to']) { const value = params.get(key); if (value) next.set(key, value); }
    if (period) { next.set('from',period.from); next.set('to',period.to); }
    if (target.financial) next.set('view', target.financial);
    navigate({ pathname: reportScreenRoute(target.key), search: next.toString() });
  }, [navigate, params]);
  const selectOperational = useCallback((type: ReportType) => {
    const target = reports.flatMap(item => item.views).find(item => item.key === workspaceViewKey(type));
    if (target) select(target);
  }, [reports, select]);

  if (!report || !view) return <p role="status">{ar ? 'لا توجد تقارير متاحة لصلاحياتك.' : 'No reports are available for your permissions.'}</p>;
  if (view.key !== requested) {
    const fallback = new URLSearchParams(params);
    fallback.delete('section');
    fallback.delete('view');
    fallback.delete('type');
    return <Navigate to={{ pathname: reportScreenRoute(view.key), search: fallback.toString() }} replace />;
  }
  const content = <div data-testid="unified-reports-center" data-expanded={expanded} className={`report-workspace space-y-3 bg-ui-page ${expanded ? 'fixed inset-0 !m-0 z-[60] overflow-auto overscroll-contain p-3 text-ui-text sm:p-4' : ''}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-lg font-bold">{ar ? view.ar : view.en}</h1>
          <button type="button" aria-pressed={expanded} onClick={() => setExpanded(value => !value)} className="rounded border border-ui-border px-3 py-2 text-sm font-bold">{ar ? (expanded ? 'إنهاء ملء الشاشة' : 'ملء الشاشة') : (expanded ? 'Exit full screen' : 'Full screen')}</button>
        </div>
        {view.key === 'month_review' && report.views.some(item => item.key === 'period_close_raw') &&
          <button type="button" className="rounded bg-ui-primary px-4 py-2 text-ui-primary-fg" onClick={() => { const target = report.views.find(item => item.key === 'period_close_raw'); if (target) select(target); }}>
            {ar ? 'فتح تقرير الإقفال المفصل' : 'Open detailed period close report'}
          </button>}
        {view.key==='period_close_raw' ? <PeriodCloseReport /> : view.key==='month_review' ? <MonthCloseReview views={reports.flatMap(item=>item.views)} onSelect={select} /> : view.type==='component_consumption' ? <Suspense fallback={<p role="status">{ar?'جارٍ فتح التقرير…':'Opening report…'}</p>}><ConsumptionReportPage key={view.key} fixedGroup={view.consumptionGroup==='unit'?'unit':undefined} /></Suspense> : view.financial ? <FinancialReportsPage key={view.key} hideViewPicker fixedView={view.financial} /> : <ReportsPage controlledReportType={view.type} key={view.key} onReportTypeChange={selectOperational} workspaceTitle={ar ? view.ar : view.en} />}
  </div>;
  // Keep a stable portal root so fullscreen does not remount active report state.
  return <><div ref={workspaceSlot} />{createPortal(content, workspaceHost)}</>;
}
