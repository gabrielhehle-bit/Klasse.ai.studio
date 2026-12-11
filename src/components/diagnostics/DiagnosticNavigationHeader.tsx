import React from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';

export interface BreadcrumbItem {
  label: string;
  onClick?: () => void;
}

interface DiagnosticNavigationHeaderProps {
  title: string;
  subtitle?: string;
  breadcrumbs?: BreadcrumbItem[];
  onBack: () => void;
  backLabel?: string;
  actionSlot?: React.ReactNode;
}

export const DiagnosticNavigationHeader: React.FC<DiagnosticNavigationHeaderProps> = ({
  title,
  subtitle,
  breadcrumbs = [],
  onBack,
  backLabel = 'Zurück',
  actionSlot,
}) => {
  return (
    <div data-diagnostic-v2-navigation className="mb-5">
      {/* Breadcrumb Navigation & Back Button */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            id="btn-diagnostic-back"
            onClick={onBack}
            className="inline-flex min-h-11 items-center gap-2 px-3 py-2 text-sm font-medium text-[var(--text)] bg-[var(--surface)] border border-[var(--border)] rounded-lg hover:bg-[var(--surface2)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)] transition-colors"
            title="Zurück zum vorherigen Schritt"
          >
            <ArrowLeft className="w-4 h-4 text-slate-500" />
            <span>{backLabel}</span>
          </button>

          {breadcrumbs.length > 0 && (
            <nav className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm text-[var(--text2)]" aria-label="Breadcrumb">
              {breadcrumbs.map((crumb, idx) => {
                const isLast = idx === breadcrumbs.length - 1;
                return (
                  <React.Fragment key={idx}>
                    {idx > 0 && <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />}
                    {crumb.onClick && !isLast ? (
                      <button
                        onClick={crumb.onClick}
                        className="min-h-11 hover:text-[var(--accent-ink)] font-medium transition-colors cursor-pointer text-left"
                      >
                        {crumb.label}
                      </button>
                    ) : (
                      <span className={isLast ? 'font-semibold text-slate-800' : ''}>
                        {crumb.label}
                      </span>
                    )}
                  </React.Fragment>
                );
              })}
            </nav>
          )}
        </div>

        {actionSlot && <div>{actionSlot}</div>}
      </div>

      {/* Main Title & Subtitle */}
      <div>
        <h2 className="text-xl sm:text-2xl font-semibold text-[var(--text)] tracking-tight">{title}</h2>
        {subtitle && <p className="text-sm text-slate-500 mt-0.5">{subtitle}</p>}
      </div>
    </div>
  );
};
