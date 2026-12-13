import { useEffect, useRef, useState } from 'react';
import { inventory, type RawStockHealthMode as Mode, type RawStockHealthRow as Row, type RawStockHealthReport as Report } from '@/api/domains/inventory';
import { Button } from '@/components/Button';
import { DataTable, type Column } from '@/components/DataTable';
import { DesignPageHeader, DesignPanel, DesignSurface } from '@/components/design';
import { Select } from '@/components/Input';
import { useAuth } from '@/context/AuthContext';
import { useLanguage } from '@/context/LanguageContext';
import { formatNumber } from '@/lib/format';
import { useCan } from '@/lib/permissions';
import { useBranchFilter } from '@/lib/useBranchFilter';

type Load = { key: string; offset: number; report?: Report; error?: 'limit' | 'failed' };
const pageSize = 50;
const maxOffset = 5000;

export function RawStockHealthPage() {
  const { lang } = useLanguage();
  const { user } = useAuth();
  const can = useCan();
  const branch = useBranchFilter();
  const [mode, setMode] = useState<Mode>('cover');
  const [load, setLoad] = useState<Load>();
  const [pending, setPending] = useState<string>();
  const request = useRef<AbortController | null>(null);
  const allowed = can('inventory.view') && can('inventory.ledger.view') && can('history.unlimited');
  const key = JSON.stringify([user?.id, branch, mode, allowed]);
  const current = load?.key === key ? load : undefined;
  const busy = pending === key;
  const ar = lang === 'ar';
  const tr = (arabic: string, english: string) => ar ? arabic : english;

  useEffect(() => () => request.current?.abort(), [key]);

  async function run(offset = 0) {
    if (!branch || !allowed || busy) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPending(key);
    try {
      const { data, error } = await inventory.getRawStockHealth({ p_branch_id: branch, p_mode: mode, p_offset: offset }, controller.signal);
      if (controller.signal.aborted) return;
      if (error || !data || data.branch_id !== branch || !Array.isArray(data.rows) || data.rows.length > pageSize + 1) {
        setLoad({ key, offset, error: error?.message === 'RAW_STOCK_HEALTH_VOLUME_LIMIT' ? 'limit' : 'failed' });
        return;
      }
      setLoad({ key, offset, report: data });
    } catch {
      if (!controller.signal.aborted) setLoad({ key, offset, error: 'failed' });
    } finally {
      if (request.current === controller) setPending(undefined);
    }
  }

  const columns: Column<Row>[] = [
    { key: 'name', header: tr('الخامة', 'Material'), mobilePriority: true, render: row => <><p>{row.name}</p><span className="text-xs text-ui-muted">{row.code}</span></> },
    { key: 'on_hand', header: tr('الرصيد الحالي', 'Current balance'), render: row => [formatNumber(row.on_hand, 3), row.unit].filter(Boolean).join(' ') },
    ...(mode === 'cover' ? [
      { key: 'net_issued', header: tr('صافي الصرف المسجل', 'Recorded net issues'), render: (row: Row) => [formatNumber(row.net_issued, 3), row.unit].filter(Boolean).join(' ') },
      { key: 'cover_days', header: tr('أيام التغطية التقديرية', 'Estimated days of cover'), render: (row: Row) => row.cover_days === null ? '—' : formatNumber(row.cover_days, 1) },
    ] : []),
  ];
  const rows = current?.report?.rows ?? [];

  return <DesignSurface testId="raw-stock-health-page">
    <DesignPageHeader title={tr('تغطية الخامات وحركتها', 'Raw Material Stock Health')} />
    {!allowed ? <p role="alert">{tr('يلزم عرض المخزون وحركته والسجل الكامل.', 'Inventory, ledger, and full history access are required.')}</p> : <>
      <DesignPanel>
        <form className="flex flex-wrap items-end gap-3 p-3" onSubmit={event => { event.preventDefault(); void run(); }}>
          <Select label={tr('نوع العرض', 'View')} value={mode} onChange={event => setMode(event.target.value === 'idle' ? 'idle' : 'cover')}>
            <option value="cover">{tr('أيام التغطية', 'Days of cover')}</option>
            <option value="idle">{tr('رصيد موجب بلا صرف مسجل', 'Positive stock with no recorded issues')}</option>
          </Select>
          <Button type="submit" disabled={!branch || busy}>{tr('عرض التقرير', 'Run report')}</Button>
        </form>
      </DesignPanel>
      <p className="text-sm text-ui-muted">{tr(
        'الرصيد الحالي للخامات فقط، والصرف حسب ما سُجل خلال آخر 30 يومًا مكتملًا بتوقيت القاهرة. أيام التغطية تقديرية وليست توقعًا.',
        'Current raw-material balances and recorded issues for the last 30 complete Cairo days. Days of cover is an estimate, not a forecast.',
      )}</p>
      {!branch && <p role="status">{tr('اختر فرعًا لعرض التقرير.', 'Select one branch to run the report.')}</p>}
      {current?.error && <p role="alert">{current.error === 'limit'
        ? tr('عدد الحركات المسجلة يتجاوز حد العرض الآمن لهذا الفرع. لم تُعرض نتيجة جزئية.', 'This branch exceeds the safe movement limit. No partial result is shown.')
        : tr('تعذر تحميل التقرير.', 'The report could not be loaded.')}</p>}
      {busy && !current?.report && <p role="status">{tr('جارٍ التحميل…', 'Loading…')}</p>}
      {current?.report && <DesignPanel>
        <p className="p-3 text-xs text-ui-muted">{current.report.from} — {current.report.to}</p>
        <DataTable data={rows.slice(0, pageSize)} columns={columns} loading={busy} emptyMessage={tr('لا توجد خامات تطابق هذا العرض.', 'No raw materials match this view.')} />
        {(current.offset > 0 || rows.length > pageSize) && <div className="flex flex-wrap items-center gap-3 p-3">
          <Button type="button" variant="outline" size="sm" disabled={busy || !current.offset} onClick={() => void run(current.offset - pageSize)}>{tr('السابق', 'Previous')}</Button>
          <span aria-live="polite">{current.offset / pageSize + 1}</span>
          <Button type="button" variant="outline" size="sm" disabled={busy || rows.length <= pageSize || current.offset >= maxOffset} onClick={() => void run(current.offset + pageSize)}>{tr('التالي', 'Next')}</Button>
          {rows.length > pageSize && current.offset >= maxOffset && <span>{tr('تم الوصول إلى حد العرض.', 'Display limit reached.')}</span>}
        </div>}
      </DesignPanel>}
    </>}
  </DesignSurface>;
}
