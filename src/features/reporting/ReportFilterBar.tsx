import React from 'react';
import { formatReportDate } from './reportDate';
import { useLanguage } from '@/context/LanguageContext';
import { CompactReportToolbar } from './CompactReportToolbar';
import { Input } from '@/components/Input';
import { formatFinancialCurrency } from '@/lib/format';
import type { Language } from '@/lib/types';
import type { ReportFilterKey, ReportFilters } from './reportFilters';
import { useHistoryAccess } from '@/lib/useHistoryAccess';

interface FilterOption {
  value: string;
  label: string;
}

export interface ReportFilterBarProps {
  reportType: string;
  filters: ReportFilters;
  onFilterChange: (dim: ReportFilterKey, value: string) => void;
  showDate: boolean;
  asOfDate?: boolean;
  period: string;
  onPeriodChange: (key: string) => void;
  from: string;
  to: string;
  onFromChange: (value: string) => void;
  onToChange: (value: string) => void;
  showBranchFilter: boolean;
  branches: Array<{ id: string; name: string; name_en: string | null }>;
  branchFilterValue: string;
  onBranchFilterChange: (value: string) => void;
  filterOptions: (dim: ReportFilterKey) => FilterOption[];
  filterLabel: (dim: ReportFilterKey) => string;
  allLabel: (dim: ReportFilterKey) => string;
  filterDimensions: ReportFilterKey[];
  total: number;
  showTotal?: boolean;
  totalLabel?: string;
  countLabel?: string;
  count: number;
  currency: string;
  lang: Language;
  financialTypes?: Array<{ key: string; label: string }>;
  canFinancial?: boolean;
  onFinancialSelect?: (key: string) => void;
  reportTypes?: Array<{ key: string; label: string; icon: React.ReactNode }>;
  onReportTypeChange?: (key: string) => void;
  onRunReport?: () => void;
  loading?: boolean;
  unavailable?: boolean;
  pendingChanges?: boolean;
  viewControl?: React.ReactNode;
  optionsLoading?: boolean;
  onClearFilters?: () => void;
}

export function ReportFilterBar({
  reportType,
  filters,
  onFilterChange,
  showDate,
  asOfDate = false,
  period,
  onPeriodChange,
  from,
  to,
  onFromChange,
  onToChange,
  showBranchFilter,
  branches,
  branchFilterValue,
  onBranchFilterChange,
  filterOptions,
  filterLabel,
  allLabel,
  filterDimensions,
  total,
  showTotal = true,
  totalLabel,
  countLabel,
  count,
  currency,
  lang,
  financialTypes = [],
  canFinancial = false,
  onFinancialSelect,
  reportTypes = [],
  onReportTypeChange,
  onRunReport,
  loading = false,
  unavailable = false,
  pendingChanges = false,
  viewControl, optionsLoading = false, onClearFilters,
}: ReportFilterBarProps) {
  const { t } = useLanguage();
  const history = useHistoryAccess();

  return (
    <div className="ui-accent-system mb-2">
      <div className="hidden" aria-hidden="true">
        <select
          data-testid="report-type-select"
          value={reportType}
          onChange={(e) => onReportTypeChange?.(e.target.value)}
          tabIndex={-1}
        >
          <optgroup label={lang === 'ar' ? 'التقارير التشغيلية' : 'Operational reports'}>
            {reportTypes.map((rt) => <option key={rt.key} value={rt.key}>{rt.label}</option>)}
          </optgroup>
          {canFinancial && financialTypes.length > 0 && (
            <optgroup label={lang === 'ar' ? 'التقارير المالية' : 'Financial reports'}>
              {financialTypes.map((ft) => <option key={ft.key} value={ft.key}>{ft.label}</option>)}
            </optgroup>
          )}
        </select>
        {reportTypes.map((rt) => (
          <button key={rt.key} type="button" data-report-type={rt.key} tabIndex={-1} onClick={() => onReportTypeChange?.(rt.key)}>
            {rt.label}
          </button>
        ))}
        {canFinancial && financialTypes.map((ft) => (
          <button key={ft.key} type="button" data-report-type={ft.key} tabIndex={-1} onClick={() => onFinancialSelect?.(ft.key)}>
            {ft.label}
          </button>
        ))}
      </div>

      <CompactReportToolbar
        lang={lang}
        activeCount={filterDimensions.filter(dim => !!filters[dim]).length}
        summary={<>
          <span className="font-semibold text-ui-text">{!showDate
            ? (lang === 'ar' ? 'بيانات حالية' : 'Current data')
            : asOfDate
              ? <>{lang === 'ar' ? 'حتى نهاية يوم' : 'Through end of day'}: <bdi>{formatReportDate(to, lang)}</bdi></>
              : <><bdi>{formatReportDate(from, lang)}</bdi> – <bdi>{formatReportDate(to, lang)}</bdi></>}
          </span>
          {showTotal && <span>{totalLabel || t('total')}: <strong className="tabular-nums text-ui-text">{loading || unavailable ? '—' : formatFinancialCurrency(total, currency, lang)}</strong></span>}
          <span>{countLabel || t('count')}: <strong className="tabular-nums text-ui-text">{loading || unavailable ? '—' : count}</strong></span>
          {pendingChanges && <span role="status" className="font-semibold text-ui-warning">{lang === 'ar' ? 'تعديلات غير مطبقة' : 'Unapplied changes'}</span>}
        </>}
        quickControl={showDate && !asOfDate ? (
          <select
            aria-label={t('filterByPeriod')}
            data-testid="report-context-filter"
            value={period}
            onChange={(e) => onPeriodChange(e.target.value)}
            className="h-9 min-w-0 max-w-full rounded-md border border-ui-border bg-ui-surface-raised px-2 text-xs font-semibold focus-visible:ring-2 focus-visible:ring-ui-ring"
          >
            <option value="custom">{lang === 'ar' ? 'فترة مخصصة' : 'Custom period'}</option>
            <option value="today">{lang === 'ar' ? 'اليوم' : 'Today'}</option>
            <option value="yesterday">{lang === 'ar' ? 'أمس' : 'Yesterday'}</option>
            <option value="last7">{lang === 'ar' ? 'آخر 7 أيام' : 'Last 7 days'}</option>
            <option value="last30">{lang === 'ar' ? 'آخر 30 يومًا' : 'Last 30 days'}</option>
            <option value="this_month">{lang === 'ar' ? 'هذا الشهر' : 'This month'}</option>
            <option value="last_month">{lang === 'ar' ? 'الشهر الماضي' : 'Last month'}</option>
            <option value="this_year">{lang === 'ar' ? 'هذه السنة' : 'This year'}</option>
          </select>
        ) : undefined}
        actions={onRunReport && (
          <button type="button" onClick={onRunReport} disabled={loading} data-testid="run-report-button"
            className="min-h-9 shrink-0 rounded-md bg-ui-primary px-3 text-xs font-bold text-ui-primary-fg focus-visible:ring-2 focus-visible:ring-ui-ring disabled:opacity-60">
            {loading ? (lang === 'ar' ? 'جاري الجلب...' : 'Loading...') : (lang === 'ar' ? 'عرض التقرير' : 'Run report')}
          </button>
        )}
      >
        {(showDate || showBranchFilter || viewControl || filterDimensions.length > 0) && <>
          {filterDimensions.length > 0 && <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs font-semibold">
            <span>{lang === 'ar' ? 'تصفية النتائج' : 'Filter results'}{optionsLoading ? (lang === 'ar' ? ' · جارٍ تحميل الخيارات…' : ' · Loading options…') : ''}</span>
            {onClearFilters && <button type="button" onClick={onClearFilters} className="text-ui-primary">{lang === 'ar' ? 'مسح الفلاتر' : 'Clear filters'}</button>}
          </div>}
          <div className="report-filters grid grid-cols-1 items-end gap-2 min-[360px]:grid-cols-2 sm:grid-cols-3 xl:grid-cols-6">
            {showDate && !asOfDate && <Input label={t('from')} type="date" value={from} min={history.minDate}
              onChange={e => onFromChange(history.clampRange(e.target.value, to).from)} />}
            {showDate && <Input
              label={asOfDate ? (lang === 'ar' ? 'حتى نهاية يوم' : 'Through end of day') : t('to')}
              type="date" value={to}
              onChange={e => { const allowed = history.clampRange(from, e.target.value); onFromChange(allowed.from); onToChange(allowed.to); }}
            />}
            {viewControl}
            {showBranchFilter && <label className="min-w-0 text-xs font-medium text-ui-muted">
              {t('filterByBranch')}
              <select value={branchFilterValue} onChange={e => onBranchFilterChange(e.target.value)}
                className="mt-1 block h-9 w-full rounded-ui border border-ui-border bg-ui-surface-raised px-2 text-xs font-semibold text-ui-text focus-visible:ring-2 focus-visible:ring-ui-ring">
                <option value="">{t('allBranches')}</option>
                {branches.map(b => <option key={b.id} value={b.id}>{lang === 'ar' ? b.name : (b.name_en || b.name)}</option>)}
              </select>
            </label>}
            {filterDimensions.map(dim => <label key={dim} data-testid="report-contextual-filters" className="min-w-0 text-xs font-medium text-ui-muted">
              {filterLabel(dim)}
              <select aria-label={filterLabel(dim)} disabled={optionsLoading} data-filter-dim={dim} value={filters[dim] || ''}
                onChange={e => onFilterChange(dim, e.target.value)}
                className="mt-1 block h-9 w-full rounded-ui border border-ui-border bg-ui-surface-raised px-2 text-xs font-semibold text-ui-text focus-visible:ring-2 focus-visible:ring-ui-ring">
                <option value="">{allLabel(dim)}</option>
                {filterOptions(dim).map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
            </label>)}
          </div>
        </>}
      </CompactReportToolbar>
    </div>
  );
}
