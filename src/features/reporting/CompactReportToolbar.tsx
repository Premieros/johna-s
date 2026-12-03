import { useId, useState, type ReactNode } from 'react';
import { SlidersHorizontal } from 'lucide-react';

type Props = {
  lang: 'ar' | 'en';
  summary: ReactNode;
  quickControl?: ReactNode;
  actions?: ReactNode;
  activeCount?: number;
  children?: ReactNode;
};

export function CompactReportToolbar({ lang, summary, quickControl, actions, activeCount = 0, children }: Props) {
  const [expanded, setExpanded] = useState(false);
  const filterId = useId();
  const label = lang === 'ar' ? 'الفلاتر' : 'Filters';

  return (
    <div data-testid="compact-report-toolbar" className="min-w-0 rounded-lg border border-ui-border bg-ui-surface px-2 py-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        <div data-testid="compact-report-summary" className="order-last flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ui-muted sm:order-first sm:basis-auto sm:flex-1">
          {summary}
        </div>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 sm:flex-none">
          {quickControl}
          {children && <button
            type="button"
            aria-expanded={expanded}
            aria-label={activeCount > 0 ? `${label} (${activeCount})` : label}
            aria-controls={filterId}
            onClick={() => setExpanded(value => !value)}
            className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md border border-ui-border px-2 text-xs font-semibold focus-visible:ring-2 focus-visible:ring-ui-ring"
          >
            <SlidersHorizontal aria-hidden="true" className="h-3.5 w-3.5" />
            {label}{activeCount > 0 && <span className="tabular-nums">({activeCount})</span>}
          </button>}
          {actions}
        </div>
      </div>
      {children && <div id={filterId} hidden={!expanded} className="mt-2 border-t border-ui-border pt-2">
        {children}
      </div>}
    </div>
  );
}
