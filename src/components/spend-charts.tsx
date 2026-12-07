"use client";

import { createElement, useMemo, useState } from "react";
import {
  CalendarRange, Car, ChartBar, Coffee, Ellipsis, Film, Gift, HeartPulse, House, Plane, ShoppingBag, ShoppingCart, Tag, Users,
  Utensils, Zap, type LucideIcon,
} from "lucide-react";
import { fmtMoney } from "@/lib/client";
import { formatUnitAmount } from "@/lib/units";
import { Avatar, Card, EmptyState, radioGroupKeyDown, radioTabIndex } from "./ui";
import { BarChart, TimeChart } from "./charts";

interface ChartExpense {
  categoryName: string | null;
  date: string;
  payerName: string;
  convertedCents: number;
  unitId?: number | null;
  unitName?: string | null;
}

type Timeframe = "all" | "this" | "last" | "three";

const TIMEFRAMES: { value: Timeframe; label: string; title: string }[] = [
  { value: "all", label: "All", title: "All time" },
  { value: "this", label: "This month", title: "This month" },
  { value: "last", label: "Last month", title: "Last month" },
  { value: "three", label: "3 months", title: "3 months" },
];

const CATEGORY_ICONS: [RegExp, LucideIcon][] = [
  [/coffee|cafe|tea/i, Coffee],
  [/food|drink|dining|restaurant|meal|lunch|dinner|breakfast|bar/i, Utensils],
  [/grocer|supermarket/i, ShoppingCart],
  [/rent|home|house|mortgage|household/i, House],
  [/util|electric|power|gas bill|water|internet|phone/i, Zap],
  [/transport|car|taxi|uber|lyft|fuel|gas|parking|transit|bus|train/i, Car],
  [/travel|flight|hotel|trip|vacation|lodging/i, Plane],
  [/entertain|movie|film|music|game|concert|ticket/i, Film],
  [/shop|clothes|clothing/i, ShoppingBag],
  [/gift|present/i, Gift],
  [/health|medical|doctor|pharmacy|gym|fitness/i, HeartPulse],
];

function categoryIcon(name: string): LucideIcon {
  if (name === "Uncategorized") return Ellipsis;
  return CATEGORY_ICONS.find(([pattern]) => pattern.test(name))?.[1] ?? Tag;
}

function monthKey(year: number, monthIndex: number): string {
  const date = new Date(year, monthIndex, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function inTimeframe(date: string, timeframe: Timeframe, now: Date): boolean {
  if (timeframe === "all") return true;
  const month = String(date).slice(0, 7);
  const year = now.getFullYear();
  const current = now.getMonth();
  if (timeframe === "this") return month === monthKey(year, current);
  if (timeframe === "last") return month === monthKey(year, current - 1);
  return month >= monthKey(year, current - 2) && month <= monthKey(year, current);
}

function monthLabel(key: string, showYear: boolean): string {
  const [year, month] = key.split("-").map(Number);
  return new Date(year, month - 1, 1).toLocaleDateString("en-US", showYear ? { month: "short", year: "2-digit" } : { month: "short" });
}

export function SpendCharts({ expenses, currency }: { expenses: ChartExpense[]; currency: string }) {
  const [timeframe, setTimeframe] = useState<Timeframe>("all");

  const charts = useMemo(() => {
    const now = new Date();
    const byCat = new Map<string, number>();
    const byMonth = new Map<string, number>();
    const byPayer = new Map<string, number>();
    const unitTotals = new Map<string, number>();
    let unitCount = 0;
    let total = 0;
    for (const e of expenses) {
      if (!inTimeframe(e.date, timeframe, now)) continue;
      if (e.unitId !== null && e.unitId !== undefined) {
        unitCount += 1;
        const unitName = e.unitName ?? "unit";
        unitTotals.set(unitName, (unitTotals.get(unitName) ?? 0) + e.convertedCents);
        continue;
      }
      total += e.convertedCents;
      const cat = e.categoryName ?? "Uncategorized";
      byCat.set(cat, (byCat.get(cat) ?? 0) + e.convertedCents);
      const m = String(e.date).slice(0, 7);
      byMonth.set(m, (byMonth.get(m) ?? 0) + e.convertedCents);
      byPayer.set(e.payerName, (byPayer.get(e.payerName) ?? 0) + e.convertedCents);
    }
    const desc = (map: Map<string, number>) =>
      [...map.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value);
    const months = [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-12);
    const showYear = new Set(months.map(([key]) => key.slice(0, 4))).size > 1;
    return {
      total,
      count: byCat.size,
      unitNote: unitCount > 0
        ? `Excludes ${unitCount} custom-unit expense${unitCount === 1 ? "" : "s"} (${[...unitTotals.entries()]
          .map(([unitName, cents]) => formatUnitAmount(cents, unitName))
          .join(", ")})`
        : null,
      byCat: desc(byCat).map((row) => ({ ...row, icon: createElement(categoryIcon(row.label), { className: "h-4 w-4" }) })),
      byMonth: months.map(([key, value]) => ({ label: monthLabel(key, showYear), value })),
      byPayer: desc(byPayer).map((row) => ({ ...row, icon: <Avatar name={row.label} size="sm" /> })),
    };
  }, [expenses, timeframe]);

  const label = TIMEFRAMES.find((option) => option.value === timeframe)?.title ?? "";

  return (
    <div className="space-y-2.5 sm:space-y-3">
      <div
        role="radiogroup"
        aria-label="Insights timeframe"
        onKeyDown={radioGroupKeyDown}
        className="grid w-full grid-cols-4 gap-1 rounded-full border border-line bg-card p-1 shadow-card"
      >
        {TIMEFRAMES.map((option, index) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={timeframe === option.value}
            tabIndex={radioTabIndex(timeframe === option.value, index, true)}
            onClick={() => setTimeframe(option.value)}
            title={option.title}
            className={`min-h-[var(--control-h-sm)] min-w-0 truncate rounded-full px-1 text-meta transition-colors focus-visible:outline-none focus-visible:ring-[var(--focus-ring)] focus-visible:ring-accent-soft sm:px-2 sm:text-body ${
              timeframe === option.value ? "bg-accent-soft font-semibold text-accent-dark" : "font-medium text-ink-soft hover:bg-subtle hover:text-ink"
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
      {charts.count === 0 ? (
        <Card>
          <EmptyState
            icon={<CalendarRange className="h-6 w-6" />}
            title={`No spending for ${label.toLowerCase()}`}
            hint="Pick another timeframe to see where the money went."
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <Card className="p-3 sm:p-4 lg:col-span-2">
            <div className="mb-3 flex items-baseline justify-between gap-3 sm:mb-4">
              <h3 className="text-section font-bold tracking-tight text-ink">Spending by category</h3>
              <p className="shrink-0 text-body text-ink-soft">
                Total <span className="tnum font-bold text-ink">{fmtMoney(charts.total, currency)}</span>
              </p>
            </div>
            {charts.unitNote && (
              <p className="-mt-2 mb-3 text-meta text-ink-faint sm:mb-4">{charts.unitNote}</p>
            )}
            <BarChart data={charts.byCat} currency={currency} title="Spending by category" />
          </Card>
          <Card className="p-3 sm:p-4">
            <h3 className="mb-3 flex items-center gap-2 text-section font-bold tracking-tight text-ink sm:mb-4">
              <ChartBar className="h-4 w-4 text-accent" aria-hidden /> Over time
            </h3>
            <div className="[&_.h-40]:h-28 sm:[&_.h-40]:h-36">
              <TimeChart data={charts.byMonth} currency={currency} />
            </div>
          </Card>
          <Card className="p-3 sm:p-4">
            <h3 className="mb-3 flex items-center gap-2 text-section font-bold tracking-tight text-ink sm:mb-4">
              <Users className="h-4 w-4 text-accent" aria-hidden /> Paid by person
            </h3>
            <BarChart data={charts.byPayer} currency={currency} title="Total paid by person" />
          </Card>
        </div>
      )}
    </div>
  );
}
