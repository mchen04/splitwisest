"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Receipt, Search, SlidersHorizontal, Users, X } from "lucide-react";
import { fmtMoney, fmtDate, useApiData, useFilters, useMe } from "@/lib/client";
import { formatUnitAmount } from "@/lib/units";
import { AppShell } from "@/components/shell";
import { Card, EmptyState, Input, Select, Button, Chip, DateField, LoadError, RowTitle, SectionLabel } from "@/components/ui";

interface Expense {
  id: number;
  groupId: number;
  groupName: string;
  title: string;
  amountCents: number;
  currency: string;
  unitId: number | null;
  unitName: string | null;
  date: string;
  payerId: number;
  payerName: string;
  myShareCents: number | null;
  categoryName: string | null;
  splitMethod: string;
}

const EMPTY_FILTERS = { q: "", groupId: "", categoryId: "", friendId: "", from: "", to: "" };

const monthOf = (date: string) => new Date(String(date).slice(0, 10) + "T00:00:00")
  .toLocaleDateString("en-US", { month: "long", year: "numeric" });

const shortDate = (date: string) => {
  const value = new Date(String(date).slice(0, 10) + "T00:00:00");
  return value.toLocaleDateString(
    "en-US",
    value.getFullYear() === new Date().getFullYear()
      ? { month: "short", day: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" },
  );
};

export default function ExpensesPage() {
  const me = useMe();
  const { filters, setFilter, reset, active: filtersActive } = useFilters(EMPTY_FILTERS);
  const [limit, setLimit] = useState(50);
  const [showFilters, setShowFilters] = useState(false);

  // Reset to the first page whenever the filters change.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLimit(50);
  }, [filters]);

  const params = new URLSearchParams();
  if (filters.q.trim()) params.set("q", filters.q.trim());
  if (filters.groupId) params.set("groupId", filters.groupId);
  if (filters.categoryId) params.set("categoryId", filters.categoryId);
  if (filters.friendId) params.set("friendId", filters.friendId);
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);
  params.set("limit", String(limit));
  const { data, error, reload } = useApiData<{ expenses: Expense[]; hasMore: boolean }>(`/api/expenses?${params}`, filters.q.trim() ? 250 : 0);
  const expenses = data?.expenses ?? null;
  const hasMore = data?.hasMore ?? false;
  const { data: groupsData } = useApiData<{ groups: { id: number; name: string }[] }>("/api/groups", 0, { sync: false });
  const { data: friendsData } = useApiData<{ friends: { id: number; displayName: string }[] }>("/api/friends", 0, { sync: false });
  const { data: categoriesData } = useApiData<{ categories: { id: number; name: string }[] }>("/api/categories", 0, { sync: false });
  const groups = groupsData?.groups ?? [];
  const friends = friendsData?.friends ?? [];
  const categories = categoriesData?.categories ?? [];
  const filterCount = [filters.groupId, filters.categoryId, filters.friendId, filters.from, filters.to].filter(Boolean).length;
  const filtersShown = showFilters || filterCount > 0;
  const compactEmpty = expenses !== null && expenses.length === 0 && !filtersActive;
  const hideFilters = !!error || (expenses !== null && expenses.length === 0 && !filtersActive);

  return (
    <AppShell>
      <div className="mb-3 px-1 md:shrink-0">
        <h1 className="text-title font-bold tracking-tight text-ink">Expenses</h1>
        <p className="text-meta text-ink-faint">Every expense across your groups</p>
      </div>
      {!hideFilters && <Card className="mb-3 md:shrink-0">
        <div className="flex items-center gap-1.5 p-2.5">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-faint" aria-hidden />
            <Input value={filters.q} onChange={setFilter("q")} placeholder="Search all expenses" className="pl-9 !border-transparent !bg-subtle/60 focus:!border-accent focus:!bg-card" aria-label="Search expenses" enterKeyHint="search" />
          </div>
          {/* Phones fold the five filters away until asked for; desktop keeps them in one row. */}
          <Button
            variant={filtersShown ? "secondary" : "ghost"}
            onClick={() => setShowFilters((v) => !v)}
            aria-expanded={filtersShown}
            aria-label={filterCount ? `Filters, ${filterCount} on` : "Filters"}
            className="min-w-[var(--control-h)] !px-2.5 md:hidden"
          >
            <SlidersHorizontal className="h-4 w-4" />
            <span>Filters</span>
            {filterCount > 0 && <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1 text-meta font-bold text-on-accent">{filterCount}</span>}
          </Button>
        </div>
        <div className={`${filtersShown ? "grid" : "hidden"} grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2 border-t border-line bg-subtle/40 p-2.5 md:grid`}>
          <Select value={filters.groupId} onChange={setFilter("groupId")} aria-label="Filter by group">
            <option value="">All groups</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </Select>
          <Select value={filters.categoryId} onChange={setFilter("categoryId")} aria-label="Filter by category">
            <option value="">All categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
          <div className="col-span-full min-w-0 md:col-span-1">
            <Select value={filters.friendId} onChange={setFilter("friendId")} aria-label="Filter by friend">
              <option value="">Any friend</option>
              {friends.map((f) => <option key={f.id} value={f.id}>{f.displayName}</option>)}
            </Select>
          </div>
          <DateField label="From" value={filters.from} onChange={setFilter("from")} aria-label="From date" />
          <DateField label="To" value={filters.to} onChange={setFilter("to")} aria-label="To date" />
        </div>
        {filtersActive && (
          <div className="border-t border-line px-2.5 py-1.5">
            <button
              onClick={reset}
              className="inline-flex min-h-[var(--control-h-sm)] items-center gap-1 rounded-xl px-2 text-body font-semibold text-accent hover:bg-accent-soft hover:text-accent-dark"
            >
              <X className="h-4 w-4" /> Clear search and filters
            </button>
          </div>
        )}
      </Card>}

      <Card className={`flex flex-col overflow-hidden ${compactEmpty || (expenses === null && error) ? "" : "md:min-h-0 md:flex-1"}`}>
        <div className={compactEmpty ? "" : "md:min-h-0 md:flex-1 md:overflow-y-auto"}>
        {expenses === null && error ? (
          <LoadError what="expenses" message={error} onRetry={reload} />
        ) : expenses === null ? (
          <div className="space-y-2 p-3">{[...Array(5)].map((_, i) => <div key={i} className="skeleton h-12 w-full" />)}</div>
        ) : expenses.length === 0 ? (
          <EmptyState
            icon={<Receipt className="h-6 w-6" />}
            title={filtersActive ? "No expenses match" : "No expenses yet"}
            hint={filtersActive ? "Try loosening the filters." : "Expenses you add in any group will appear here."}
            action={filtersActive
              ? <Button variant="secondary" onClick={reset}><X className="h-4 w-4" /> Clear search and filters</Button>
              : <Link href="/groups"><Button><Users className="h-4 w-4" /> Create or join a group</Button></Link>}
          />
        ) : (
          <ul>
            {expenses.map((e, index) => {
              const month = monthOf(e.date);
              const newMonth = index === 0 || month !== monthOf(expenses[index - 1].date);
              const mine = !!me && e.payerId === me.id;
              const lentCents = e.amountCents - (e.myShareCents ?? 0);
              const impact = mine
                ? lentCents > 0
                  ? { tone: "text-owed", label: `you lent ${e.unitId && e.unitName ? formatUnitAmount(lentCents, e.unitName) : fmtMoney(lentCents, e.currency)}` }
                  : null
                : e.myShareCents && e.myShareCents > 0
                  ? { tone: "text-owe", label: `your share ${e.unitId && e.unitName ? formatUnitAmount(e.myShareCents, e.unitName) : fmtMoney(e.myShareCents, e.currency)}` }
                  : !e.myShareCents
                    ? { tone: "text-ink-faint", label: "not involved" }
                    : null;
              return (
                <li key={e.id}>
                  {newMonth && <SectionLabel className="border-b border-line bg-subtle/60 px-4 py-1.5">{month}</SectionLabel>}
                  <Link href={`/groups/${e.groupId}?expense=${e.id}`} className="flex min-h-[var(--row-h)] items-center gap-3 border-b border-line px-4 py-2 transition-colors hover:bg-subtle/60">
                    <span className={`group-hue-${e.groupId % 6} flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--group-soft)] text-[var(--group-ink)]`}>
                      <Receipt className="h-4 w-4" aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-2">
                        <RowTitle className="min-w-0 flex-1 text-ink">{e.title}</RowTitle>
                        <span className="hidden max-w-[45%] min-w-0 shrink-0 sm:inline-flex">
                          <Chip className="max-w-full min-w-0"><span className="truncate">{e.groupName}</span></Chip>
                        </span>
                      </span>
                      <span className="mt-0.5 flex flex-wrap items-baseline gap-x-1 text-meta text-ink-faint sm:block sm:truncate">
                        <span className="max-w-full break-words sm:hidden">{e.groupName}</span>
                        <span aria-hidden className="sm:hidden"> · </span>
                        <span className="whitespace-nowrap sm:hidden">{shortDate(e.date)}</span>
                        <span className="hidden whitespace-nowrap sm:inline">{fmtDate(e.date)}</span>
                        <span aria-hidden> · </span>
                        <span className="min-w-0 max-w-full break-words font-medium text-ink-soft">{mine ? "You paid" : `${e.payerName} paid`}</span>
                        {e.categoryName && (
                          <>
                            <span aria-hidden> · </span>
                            <span className="min-w-0 max-w-full break-words">{e.categoryName}</span>
                          </>
                        )}
                      </span>
                    </span>
                    <span className="flex shrink-0 flex-col items-end gap-0.5">
                      <span className="tnum text-body font-semibold text-ink">{e.unitId && e.unitName
                        ? formatUnitAmount(e.amountCents, e.unitName)
                        : fmtMoney(e.amountCents, e.currency)}</span>
                      {impact && <span className={`text-meta font-medium ${impact.tone}`}>{impact.label}</span>}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {expenses && expenses.length > 0 && hasMore && (
          <div className="p-3 text-center">
            <Button variant="secondary" onClick={() => setLimit((l) => l + 50)}>Load more</Button>
          </div>
        )}
        </div>
      </Card>
    </AppShell>
  );
}
