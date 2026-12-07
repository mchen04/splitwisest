"use client";

import type { ReactNode } from "react";
import { fmtMoney } from "@/lib/client";

export interface ChartDatum {
  label: string;
  value: number;
  icon?: ReactNode;
}

export function BarChart({
  data,
  currency,
  title,
}: {
  data: ChartDatum[];
  currency: string;
  title: string;
}) {
  const max = Math.max(...data.map((d) => d.value), 1);
  return (
    <figure aria-label={title}>
      {data.length === 0 ? (
        <p className="py-10 text-center text-body text-ink-faint">Nothing to chart yet.</p>
      ) : (
        <ul className="space-y-3">
          {data.map((d) => (
            <li key={d.label} className="grid grid-cols-[minmax(0,8.5rem)_minmax(0,1fr)_auto] items-center gap-3 text-body">
              <span className="flex min-w-0 items-center gap-2">
                {d.icon && <span className="flex shrink-0 items-center justify-center text-ink-soft" aria-hidden>{d.icon}</span>}
                <span className="truncate font-medium text-ink" title={d.label}>{d.label}</span>
              </span>
              <span className="h-2.5 overflow-hidden rounded-full bg-accent-soft" aria-hidden>
                <span
                  className="block h-full rounded-full bg-accent transition-[width] duration-300"
                  style={{ width: `${Math.max((d.value / max) * 100, 3)}%` }}
                />
              </span>
              <span className="tnum text-right font-semibold text-ink">{fmtMoney(d.value, currency)}</span>
            </li>
          ))}
        </ul>
      )}
    </figure>
  );
}

export function TimeChart({
  data,
  currency,
}: {
  data: ChartDatum[];
  currency: string;
}) {
  const max = Math.max(...data.map((d) => d.value), 1);
  const showValues = data.length <= 6;
  return (
    <figure aria-label="Spending over time">
      {data.length === 0 ? (
        <p className="py-10 text-center text-body text-ink-faint">Nothing to chart yet.</p>
      ) : (
        <div className="flex h-40 items-end gap-2 border-b border-line">
          {data.map((d) => (
            <div key={d.label} className="group relative flex h-full min-w-0 flex-1 flex-col justify-end">
              {showValues && (
                <span className="tnum mb-1 block truncate text-center text-meta font-semibold text-ink">{fmtMoney(d.value, currency)}</span>
              )}
              <div
                className="mx-auto w-full max-w-12 rounded-t-lg bg-accent transition-colors group-hover:bg-accent-dark"
                style={{ height: `${Math.max((d.value / max) * (showValues ? 78 : 88), 2)}%` }}
                title={`${d.label}: ${fmtMoney(d.value, currency)}`}
              />
            </div>
          ))}
        </div>
      )}
      {data.length > 0 && (
        <div className="mt-1.5 flex gap-2">
          {data.map((d) => (
            <span key={d.label} className="min-w-0 flex-1 truncate text-center text-meta text-ink-faint">{d.label}</span>
          ))}
        </div>
      )}
    </figure>
  );
}
