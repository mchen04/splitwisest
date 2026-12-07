"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronRight, Plus, Users, KeyRound } from "lucide-react";
import { api, useApiData, useFormState, CURRENCIES } from "@/lib/client";
import { AppShell } from "@/components/shell";
import { Card, EmptyState, Button, Modal, Field, Input, Select, ErrorNote, LoadError, RowMeta, RowTitle } from "@/components/ui";
import { GroupNet, UnitDebts } from "@/components/group-net";

interface Group {
  id: number;
  name: string;
  currency: string;
  inviteCode: string;
  memberCount: number;
  expenseCount: number;
  myNetCents: number;
  unitNets: { unitId: number; name: string; reconcile: boolean; netCents: number; owesCents: number; owedCents: number }[];
}

export default function GroupsPage() {
  const router = useRouter();
  const { data, error: loadError, reload } = useApiData<{ groups: Group[] }>("/api/groups");
  const groups = data?.groups ?? null;
  const [createOpen, setCreateOpen] = useState(false);
  const [joinOpen, setJoinOpen] = useState(false);
  const [name, setName] = useState("");
  const [currency, setCurrency] = useState("USD");
  const [code, setCode] = useState("");
  const { error, setError, busy, run } = useFormState();

  const openCreate = () => { setCreateOpen(true); setError(null); setName(""); };
  const openJoin = () => { setJoinOpen(true); setError(null); setCode(""); };

  function create(e: React.FormEvent) {
    e.preventDefault();
    run(async () => {
      const r = await api<{ id: number }>("/api/groups", { body: { name, currency } });
      router.push(`/groups/${r.id}`);
    }, "Could not create group");
  }

  function join(e: React.FormEvent) {
    e.preventDefault();
    run(async () => {
      const r = await api<{ id: number }>("/api/groups/join", { body: { code } });
      router.push(`/groups/${r.id}`);
    }, "Could not join group");
  }

  return (
    <AppShell>
      {/* Actions first, so starting or joining a group never sits below a long list. */}
      <div className="mb-3 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between md:shrink-0">
        <div className="min-w-0 px-1">
          <h1 className="text-title font-bold tracking-tight text-ink">Groups</h1>
          <p className="text-meta text-ink-faint">
            {groups && groups.length > 0 ? `${groups.length} ${groups.length === 1 ? "group" : "groups"}` : "\u00a0"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" onClick={openJoin} aria-label="Join with code">
            <KeyRound className="h-4 w-4" /> <span className="hidden min-[22rem]:inline">Join with code</span><span className="min-[22rem]:hidden">Join</span>
          </Button>
          <Button onClick={openCreate}>
            <Plus className="h-4 w-4" /> New group
          </Button>
        </div>
      </div>
      <div className="flex flex-col md:min-h-0 md:flex-1">
        <div className="md:min-h-0 md:flex-1 md:overflow-y-auto">
        {groups === null && loadError ? (
          <Card><LoadError what="your groups" message={loadError} onRetry={reload} /></Card>
        ) : groups === null ? (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {[...Array(3)].map((_, i) => (
              <div key={i} className="skeleton h-20 w-full rounded-2xl" />
            ))}
          </div>
        ) : groups.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Users className="h-6 w-6" />}
              title="No groups yet"
              hint="Create one for a trip, an apartment, or a dinner crew — or join with an invite code."
            />
          </Card>
        ) : (
          <ul className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {groups.map((g) => (
              <li key={g.id} className="min-w-0">
                <Link href={`/groups/${g.id}`} className={`group-hue-${g.id % 6} flex h-full min-h-20 items-center gap-3 rounded-2xl border border-line bg-card px-4 py-3 shadow-card transition-colors hover:border-line-strong hover:bg-subtle/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-paper`}>
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[var(--group-soft)] text-[var(--group-ink)]">
                    <Users className="h-5 w-5" aria-hidden />
                  </span>
                  <span className="min-w-0 flex-1">
                    <RowTitle className="!font-semibold text-ink" title={g.name}>{g.name}</RowTitle>
                    <span className="mt-0.5 block truncate text-meta leading-snug text-ink-faint">
                      {g.memberCount} {g.memberCount === 1 ? "member" : "members"} · {g.expenseCount}{" "}
                      {g.expenseCount === 1 ? "expense" : "expenses"} · {g.currency}
                    </span>
                    {g.unitNets?.some((unit) => unit.netCents !== 0 || unit.owesCents > 0 || unit.owedCents > 0) && (
                      <RowMeta className="tnum">
                        <UnitDebts units={g.unitNets} />
                      </RowMeta>
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 self-center">
                    <GroupNet cents={g.myNetCents} currency={g.currency} unitNets={g.unitNets} />
                    <ChevronRight className="h-4 w-4 text-ink-faint" aria-hidden />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        </div>
      </div>

      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="New group">
        <form onSubmit={create} className="space-y-3">
          <Field label="Group name">
            <Input value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} placeholder="e.g. Tahoe ski trip" data-autofocus />
          </Field>
          <Field label="Group currency" hint="Balances are shown in this currency. Expenses in other currencies convert automatically.">
            <Select value={currency} onChange={(e) => setCurrency(e.target.value)}>
              {CURRENCIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </Select>
          </Field>
          <ErrorNote message={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button type="submit" busy={busy} disabled={!name.trim()}>Create group</Button>
          </div>
        </form>
      </Modal>

      <Modal open={joinOpen} onClose={() => setJoinOpen(false)} title="Join a group">
        <form onSubmit={join} className="space-y-3">
          <Field label="Group invite code" hint="Ask a friend in the group for its invite code.">
            <Input value={code} onChange={(e) => setCode(e.target.value)} required data-autofocus autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          </Field>
          <ErrorNote message={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setJoinOpen(false)}>Cancel</Button>
            <Button type="submit" busy={busy} disabled={!code.trim()}>Join group</Button>
          </div>
        </form>
      </Modal>
    </AppShell>
  );
}
