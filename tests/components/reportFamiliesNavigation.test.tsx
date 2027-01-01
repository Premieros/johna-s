import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const actor=vi.hoisted(()=>({role:'manager',eligible:vi.fn()}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'reader', role: actor.role, is_active:true } }) }));
vi.mock('@/hooks/useBranches',()=>({useBranches:()=>({branches:[{id:'branch-a',name:'Branch A',organization_id:'org-a',is_active:true}]})}));
vi.mock('@/context/SettingsContext',()=>({useSettings:()=>({branchSettingsMap:{'branch-a':{business_day_end:'03:00:00',business_day_mode:'fixed_time'}},effectiveSettings:()=>({currency:'EGP'})})}));
vi.mock('@/api',async(importOriginal)=>{const actual=await importOriginal<typeof import('@/api')>();return {...actual,accounting:{...actual.accounting,canReviewFiscalPeriod:actor.eligible}};});
vi.mock('@/lib/useBranchFilter', () => ({ useBranchFilter: () => 'branch-a' }));
vi.mock('@/hooks/useReportPermissionVersion', () => ({ useReportPermissionVersion: () => 1 }));
const permissions = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({ useCan: () => (permission: string) => permissions.has(permission) }));
vi.mock('@/context/LanguageContext', () => ({ useLanguage: () => ({ lang: 'en' }) }));
vi.mock('@/features/reporting/pages/ReportsPage', () => ({ ReportsPage: ({ controlledReportType }: { controlledReportType: string }) => <div data-testid="operational-report">{controlledReportType}</div> }));
vi.mock('@/features/accounting/pages/FinancialReportsPage', () => ({ FinancialReportsPage: ({ fixedView }: { fixedView: string }) => <div data-testid="financial-report">{fixedView}</div> }));
import { ReportsCenterPage } from '@/features/reporting/pages/ReportsCenterPage';

function RouteEcho() {
  const location = useLocation();
  return <output data-testid="report-route">{location.pathname}{location.search}</output>;
}
const open = (route = '/reports') => render(<MemoryRouter initialEntries={[route]}>
  <Routes>
    <Route path="/reports" element={<ReportsCenterPage />} />
    <Route path="/reports/:reportKey" element={<ReportsCenterPage />} />
    <Route path="/financial-reports" element={<ReportsCenterPage />} />
  </Routes>
  <RouteEcho />
</MemoryRouter>);
beforeEach(() => { actor.role='manager';actor.eligible.mockReset().mockResolvedValue({data:true,error:null});permissions.clear(); permissions.add('reports.view'); });

describe('basic report navigation', () => {
  it('enforces per-report permissions on direct URLs before mounting any restricted report', () => {
    open('/reports/sales_costs');
    expect(screen.getByTestId('operational-report').textContent).toBe('sales');
    expect(screen.getByTestId('report-route')).toHaveTextContent('/reports/sales');
    expect(screen.queryByRole('complementary')).toBeNull();
  });
  it('opens an independent operational view with no in-page navigation or selector', () => {
    open('/reports/sales_by_station');
    expect(screen.getByTestId('operational-report').textContent).toBe('sales_by_station');
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Report view' })).toBeNull();
  });
  it('opens one permitted financial view directly without mounting an operational report', () => {
    permissions.add('reports.financial'); open('/reports/financial%3Atrial_balance');
    expect(screen.getByTestId('financial-report')).toHaveTextContent('trial_balance');
    expect(screen.queryByTestId('operational-report')).toBeNull();
  });
  it('resolves a financial-only fallback before mounting its report', () => {
    permissions.clear(); permissions.add('reports.financial');
    open('/reports?type=sales_costs');
    expect(screen.getByTestId('financial-report')).toHaveTextContent('inventory_movement');
    expect(screen.queryByTestId('operational-report')).toBeNull();
  });
  it.each([['detailed_invoices', 'sales'], ['sales_by_employee', 'cashier_performance'], ['top_consumed_products', 'sales_by_product']])('resolves legacy %s to %s', (legacy, current) => {
    open('/reports?type=' + legacy);
    expect(screen.getByTestId('operational-report').textContent).toBe(current);
  });
  it('expands in-page without remounting the report and closes with Escape', () => {
    open();
    const report = screen.getByTestId('operational-report');
    fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
    expect(screen.getByTestId('unified-reports-center')).toHaveAttribute('data-expanded', 'true');
    expect(screen.getByTestId('operational-report')).toBe(report);
    expect(document.body.style.overflow).toBe('hidden');
    const modal = document.createElement('div');
    modal.dataset.testid = 'modal-root';
    document.body.append(modal);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('unified-reports-center')).toHaveAttribute('data-expanded', 'true');
    modal.remove();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('unified-reports-center')).toHaveAttribute('data-expanded', 'false');
    expect(screen.getByTestId('operational-report')).toBe(report);
    expect(document.body.style.overflow).not.toBe('hidden');
  });

  it('opens consolidated period close directly without an internal report picker', () => {
    permissions.add('reports.financial');
    permissions.add('reports.costing');
    open('/reports/period_close_raw');
    expect(screen.getByRole('button', { name: 'Run report' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Report view' })).toBeNull();
  });

  it('opens the same selected month in a review report without claiming completion', () => {
    open('/reports?type=month_review');
    expect(screen.getByTestId('month-close-review')).toBeTruthy();
    expect(screen.getByText(/not confirmation of a completed close/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Review month'), { target: { value: '2026-09' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Open report' })[0]);
    expect(screen.getByTestId('operational-report').textContent).toBe('sales');
  });

  it('opens the owner-only comprehensive review from the actual reports route without a close action',async()=>{
    actor.role='owner';
    for(const p of ['history.unlimited','reports.financial','accounts.view','accounting.reconciliation.manage'])permissions.add(p);
    open('/reports?type=month_review');
    expect(await screen.findByRole('button',{name:'Start period close review'})).toBeTruthy();
    fireEvent.click(await screen.findByRole('button',{name:'Period close (review)'}));
    expect(screen.getByText('Preserve the previous period when protection is enabled')).toBeTruthy();
    expect(screen.getByTestId('prospective-readiness-blockers')).toBeTruthy();
    expect(screen.getByRole('button',{name:'Confirm close (unavailable)'})).toBeDisabled();
    expect(actor.eligible).toHaveBeenCalledTimes(1);
  });
});
