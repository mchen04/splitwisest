"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowRight, Check, CheckCircle2, UserRound } from "lucide-react";
import { api, ApiClientError, fmtMoney, patchReadCache, useSync } from "@/lib/client";
import { simplifyDebts } from "@/lib/money";
import { computeGroupObligation, describeBalanceChange, formatGroupWeight, groupObligationCreatePayload, groupObligationDelta, parseGroupMoney, parseGroupWeight, GROUP_BALANCE_RECORD_CONFLICT, type SavedGroupObligation } from "@/lib/group-obligation-math";
import { currencyStep, currencySymbol } from "@/lib/currencies";
import { Button, ErrorNote, Field, Input, Modal, Money, radioGroupKeyDown, radioTabIndex } from "./ui";
import { METHOD_LABELS, ParticipantSplit } from "./expense-splits";
import { InfoNote } from "./settle-fields";
import type { Member } from "./expense-form";

type Method = "equal" | "exact" | "percentage" | "shares";
type Side = {
  method: Method;
  selected: Set<number>;
  values: Record<number, string>;
};

export interface ExistingGroupBalance extends SavedGroupObligation {
  id: number;
  title: string;
  updatedAt: string;
  changeCursor: number;
  balances: { userId: number; netCents: number }[];
}

const methods: Method[] = ["equal", "exact", "percentage", "shares"];

type GroupBalanceListPage = {
  version: string;
  balances: { id: number; title: string; amountCents: number; updatedAt: string }[];
  hasMore: boolean;
  changeCursor: number;
};

function selectedNames(members: Member[], selected: Set<number>, meId: number, youLabel: string): string[] {
  return members.filter((member) => selected.has(member.id))
    .map((member) => member.id === meId ? youLabel : member.displayName);
}

function allocationHint(side: Side, cents: number, currency: string): string | null {
  if (side.selected.size <= 1) return null;
  const units = cents / currencyStep(currency);
  if (side.method === "equal" && cents > 0 && Number.isInteger(units) && units % side.selected.size === 0) {
    return `${fmtMoney(cents / side.selected.size, currency)} each`;
  }
  return `${side.selected.size} people`;
}

function signedMoney(cents: number, currency: string): string {
  return `${cents > 0 ? "+" : cents < 0 ? "−" : ""}${fmtMoney(Math.abs(cents), currency)}`;
}

function BalanceFlow({ owes, receives, cents, currency, owesHint, receivesHint, hasOverlap, netChanges, meId, netFlow = null, selfShareNote = null, editing = false }: {
  owes: string[];
  receives: string[];
  cents: number;
  currency: string;
  owesHint: string | null;
  receivesHint: string | null;
  hasOverlap: boolean;
  netChanges: { id: number; name: string; cents: number }[] | null;
  meId: number;
  netFlow?: { owes: string[]; receives: string[]; outCents: number; inCents: number } | null;
  selfShareNote?: string | null;
  editing?: boolean;
}) {
  const side = (label: string, names: string[], amountCents: number, amount: string, tone: string, hint: string | null) => (
    <div className="flex min-w-0 flex-col justify-between rounded-xl bg-subtle p-3">
      <div>
        <p className="text-meta font-semibold text-ink-soft">{label}</p>
        <p className="mt-1.5 flex min-w-0 items-start gap-1.5 text-row font-semibold text-ink">
          <UserRound className="mt-0.5 h-4 w-4 shrink-0 text-ink-soft" aria-hidden />
          <span className="min-w-0 break-words">
            {amountCents > 0 ? names.length ? names.join(", ") : "Choose people" : "—"}
          </span>
        </p>
        {amountCents > 0 && hint && <p className="mt-0.5 text-meta font-normal text-ink-faint">{hint}</p>}
      </div>
      <p className={`tnum break-words text-amount font-bold tracking-tight ${tone}`}>{amount}</p>
    </div>
  );
  const owesCents = netFlow ? netFlow.outCents : cents;
  const receivesCents = netFlow ? netFlow.inCents : cents;
  const owesNames = netFlow ? netFlow.owes : owes;
  const receivesNames = netFlow ? netFlow.receives : receives;
  const viewerChange = netChanges?.find((row) => row.id === meId) ?? null;
  const otherChanges = netChanges?.filter((row) => row.id !== meId) ?? [];
  return (
    <div>
      <div className="mb-2">
        <p className="text-section font-semibold tracking-tight text-ink">This adjustment</p>
        <p className="text-meta text-ink-faint">{editing ? "Replaces previous adjustment" : "Added to current balances below"}</p>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-stretch gap-2" aria-label="Who owes and who receives">
        {side("Who owes", owesNames, owesCents, owesCents > 0 ? `−${fmtMoney(owesCents, currency)}` : fmtMoney(0, currency), owesCents > 0 ? "text-owe" : "text-ink-faint", netFlow ? null : owesHint)}
        <ArrowRight className="h-5 w-5 self-center text-ink-faint" aria-hidden />
        {side("Who receives", receivesNames, receivesCents, receivesCents > 0 ? `+${fmtMoney(receivesCents, currency)}` : fmtMoney(0, currency), receivesCents > 0 ? "text-owed" : "text-ink-faint", netFlow ? null : receivesHint)}
      </div>
      {hasOverlap && netChanges && netChanges.length > 0 && (
        <div className="mt-2 space-y-0.5">
          <p className="break-words text-body font-medium text-ink-soft">
            {otherChanges.length > 0 ? "Net change:" : "Your net change:"}{" "}
            <span className="whitespace-nowrap">
              You{" "}
              <span className={viewerChange && viewerChange.cents > 0 ? "text-owed" : viewerChange && viewerChange.cents < 0 ? "text-owe" : "text-ink"}>
                {viewerChange && viewerChange.cents !== 0
                  ? `${viewerChange.cents > 0 ? "+" : "−"}${fmtMoney(Math.abs(viewerChange.cents), currency)}`
                  : fmtMoney(0, currency)}
              </span>
            </span>
            {otherChanges.map((row) => (
              <span key={row.id} className={`whitespace-nowrap ${row.cents > 0 ? "text-owed" : "text-owe"}`}>
                {" · "}{row.name} {row.cents > 0 ? "+" : "−"}{fmtMoney(Math.abs(row.cents), currency)}
              </span>
            ))}
          </p>
          <p className="text-meta text-ink-faint">{selfShareNote ?? "Self-shares are netted out of the totals above."}</p>
        </div>
      )}
    </div>
  );
}

function initialSide(ids: number[]): Side {
  return { method: "equal", selected: new Set(ids), values: {} };
}

function defaultOwesIds(members: Member[], meId: number): number[] {
  const others = members.filter((member) => member.id !== meId).map((member) => member.id);
  return others.length > 0 ? others : [meId];
}

function savedSide(saved: ExistingGroupBalance["owes"]): Side {
  return {
    method: saved.method,
    selected: new Set(saved.participants.map((p) => p.userId)),
    values: Object.fromEntries(saved.participants.map((p) => [p.userId,
      saved.method === "exact" ? (p.shareCents / 100).toFixed(2) : p.value === null ? "" : formatGroupWeight(p.value),
    ])),
  };
}

function sideInput(side: Side, members: Member[]) {
  const participants = members.filter((m) => side.selected.has(m.id)).map((m) => {
    if (side.method === "equal") return { userId: m.id };
    const raw = side.values[m.id]?.trim() ?? "";
    if (!raw) throw new Error(`Enter a value for ${m.displayName}`);
    const value = side.method === "exact" ? parseGroupMoney(raw) : parseGroupWeight(raw);
    if (value === null && side.method !== "exact" && /^\d+[.,]\d+$/.test(raw) &&
      raw.split(/[.,]/)[1].length > 7) throw new Error(`Use at most 7 decimal places for ${m.displayName}`);
    if (value === null) throw new Error(`Enter a valid value for ${m.displayName}`);
    return { userId: m.id, value };
  });
  if (!participants.length) throw new Error("Select at least one person on each side");
  return { method: side.method, participants };
}

export function GroupBalanceForm({ groupId, groupName, currency, members, meId, balances, openUnitLabels, balanceListCursor, existing, open, onClose, onSaved, onRefresh }: {
  groupId: number;
  groupName: string;
  currency: string;
  members: Member[];
  meId: number;
  balances: { userId: number; netCents: number }[];
  openUnitLabels?: string[];
  balanceListCursor: number | null;
  existing: ExistingGroupBalance | null;
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  onRefresh: () => void;
}) {
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [owes, setOwes] = useState<Side>(() => initialSide(defaultOwesIds(members, meId)));
  const [receives, setReceives] = useState<Side>(() => initialSide([meId]));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const createRequest = useRef({ id: "", payload: "" });
  const [recordConflict, setRecordConflict] = useState(false);
  const recordConflictRef = useRef(false);
  const [verified, setVerified] = useState<{ recordId: number; version: string; changeCursor: number;
    balances: { userId: number; netCents: number }[] } | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState(false);
  const activeCheck = useRef<{ recordId: number; queued: boolean } | null>(null);
  const checkSeq = useRef(0);
  const onRefreshRef = useRef(onRefresh);
  useEffect(() => { onRefreshRef.current = onRefresh; }, [onRefresh]);

  useEffect(() => {
    if (!open) return;
    setTitle(existing?.title ?? "");
    setAmount(existing ? (existing.amountCents / 100).toFixed(2) : "");
    setOwes(existing ? savedSide(existing.owes) : initialSide(defaultOwesIds(members, meId)));
    setReceives(existing ? savedSide(existing.receives) : initialSide([meId]));
    setError(null);
    setRecordConflict(false);
    recordConflictRef.current = false;
    setVerified(null);
    setChecking(false);
    setCheckError(false);
    activeCheck.current = null;
    checkSeq.current++;
    setBusy(false);
    saving.current = false;
    createRequest.current = { id: crypto.randomUUID(), payload: "" };
    // Membership sync must not clear a live draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, existing?.id]);

  useEffect(() => () => {
    activeCheck.current = null;
    checkSeq.current++;
  }, [open, existing?.id]);

  const checkedSnapshot = existing && verified?.recordId === existing.id &&
    verified.version === existing.updatedAt && verified.changeCursor >= existing.changeCursor
    ? verified : existing;
  const listPending = checkedSnapshot !== null && open && balanceListCursor !== null &&
    balanceListCursor > checkedSnapshot.changeCursor;
  const unverified = !!existing && (checking || checkError || listPending);
  const previewBalances = checkedSnapshot?.balances ?? balances;

  const checkEditedRecord = useCallback(function checkEditedRecord() {
    if (!open || !existing || saving.current || recordConflictRef.current) return;
    if (activeCheck.current?.recordId === existing.id) {
      activeCheck.current.queued = true;
      return;
    }
    const request = { recordId: existing.id, queued: false };
    activeCheck.current = request;
    const seq = ++checkSeq.current;
    setChecking(true);
    api<{ balance: ExistingGroupBalance }>(`/api/group-balances/${existing.id}`)
      .then(({ balance }) => {
        if (seq !== checkSeq.current || saving.current) return;
        if (balance.updatedAt !== existing.updatedAt) {
          recordConflictRef.current = true;
          setRecordConflict(true);
          setError(GROUP_BALANCE_RECORD_CONFLICT);
          onRefreshRef.current();
          return;
        }
        setVerified({ recordId: existing.id, version: existing.updatedAt,
          changeCursor: balance.changeCursor, balances: balance.balances });
        setCheckError(false);
      })
      .catch((error) => {
        if (seq !== checkSeq.current || saving.current) return;
        if (error instanceof ApiClientError && error.status === 404) {
          recordConflictRef.current = true;
          setRecordConflict(true);
          setError(GROUP_BALANCE_RECORD_CONFLICT);
          onRefreshRef.current();
        } else setCheckError(true);
      })
      .finally(() => {
        if (activeCheck.current !== request) return;
        activeCheck.current = null;
        if (request.queued && !recordConflictRef.current && !saving.current) checkEditedRecord();
        else if (seq === checkSeq.current && !recordConflictRef.current) setChecking(false);
      });
  }, [open, existing]);

  useSync(checkEditedRecord, true);
  useEffect(() => {
    if (listPending) checkEditedRecord();
  }, [listPending, balanceListCursor, checkEditedRecord]);

  const preview = useMemo(() => {
    if (recordConflict || unverified) return { error: GROUP_BALANCE_RECORD_CONFLICT };
    const amountCents = parseGroupMoney(amount);
    if (amountCents === null || amountCents <= 0) return { error: "Enter a positive total" };
    const step = currencyStep(currency);
    if (amountCents % step) return { error: "Total must be whole units for this currency" };
    try {
      const owedInput = sideInput(owes, members);
      const receivedInput = sideInput(receives, members);
      const body = { title: title.trim(), amountCents, owes: owedInput, receives: receivedInput,
        expectedUpdatedAt: existing?.updatedAt,
        expectedBalances: previewBalances.map((b) => [b.userId, b.netCents] as [number, number]).sort((a, b) => a[0] - b[0]),
      };
      const flow = computeGroupObligation(body, new Set(members.map((m) => m.id)), currency, existing ?? undefined);
      const recordNet = flow.net;
      const delta = groupObligationDelta(recordNet, existing ?? undefined);
      const currentNet = new Map(previewBalances.map((b) => [b.userId, b.netCents]));
      const after = new Map(members.map((m) => [m.id,
        (currentNet.get(m.id) ?? 0) + (delta.get(m.id) ?? 0),
      ]));
      const affected = new Set([
        ...owes.selected, ...receives.selected,
        ...(existing?.owes.participants.map((p) => p.userId) ?? []),
        ...(existing?.receives.participants.map((p) => p.userId) ?? []),
      ]);
      return {
        body,
        delta, before: currentNet, after, affected, suggestions: simplifyDebts(after), flow,
      };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "Check the allocations" };
    }
  }, [amount, owes, receives, title, members, existing, previewBalances, currency, recordConflict, unverified]);

  const previewDelta = "delta" in preview ? preview.delta : null;
  const previewFlow = "flow" in preview ? preview.flow : null;
  const flowCents = Math.max(parseGroupMoney(amount) ?? 0, 0);
  const hasOverlap = [...owes.selected].some((id) => receives.selected.has(id));
  const viewerName = members.find((member) => member.id === meId)?.displayName;
  const youLabel = viewerName ? `${viewerName} (you)` : "You";
  const nameOf = (id: number) => id === meId ? youLabel : members.find((m) => m.id === id)?.displayName ?? "Someone";
  const netChanges = previewDelta
    ? members
        .map((m) => ({ id: m.id, name: m.id === meId ? youLabel : m.displayName, cents: previewDelta.get(m.id) ?? 0 }))
        .filter((row) => row.cents !== 0 || row.id === meId)
        .sort((a, b) => a.id === meId ? -1 : b.id === meId ? 1 : 0)
    : null;
  const netFlow = hasOverlap && previewFlow
    ? {
        owes: members.filter((m) => (previewFlow.net.get(m.id) ?? 0) < 0)
          .map((m) => m.id === meId ? youLabel : m.displayName),
        receives: members.filter((m) => (previewFlow.net.get(m.id) ?? 0) > 0)
          .map((m) => m.id === meId ? youLabel : m.displayName),
        outCents: members.reduce((sum, m) => sum + Math.max(-(previewFlow.net.get(m.id) ?? 0), 0), 0),
        inCents: members.reduce((sum, m) => sum + Math.max(previewFlow.net.get(m.id) ?? 0, 0), 0),
      }
    : null;
  const viewerOwesShare = previewFlow?.owes.get(meId) ?? 0;
  const viewerReceivesShare = previewFlow?.receives.get(meId) ?? 0;
  const selfShareNote = hasOverlap && viewerOwesShare > 0 && viewerReceivesShare > 0
    ? `Your ${fmtMoney(Math.min(viewerOwesShare, viewerReceivesShare), currency)} share of the ${fmtMoney(flowCents, currency)} total cancels out`
    : null;
  const phoneOutcome = "delta" in preview
    ? members
        .filter((m) => preview.affected?.has(m.id) && (preview.before?.get(m.id) ?? 0) !== (preview.after?.get(m.id) ?? 0))
        .map((m) => ({ id: m.id, name: m.id === meId ? "You" : m.displayName,
          before: preview.before?.get(m.id) ?? 0, after: preview.after?.get(m.id) ?? 0 }))
    : [];
  const submitHint = preview.body && title.trim()
    ? null
    : !amount.trim() || (parseGroupMoney(amount) ?? 0) <= 0
      ? "Enter an amount to continue"
      : !title.trim()
        ? "Enter a description to continue"
        : "error" in preview
          ? preview.error
          : "Check the allocations";

  function renderSide(name: "owes" | "receives", side: Side, setSide: React.Dispatch<React.SetStateAction<Side>>) {
    return (
      <section className="space-y-2 rounded-xl bg-subtle/60 px-3 py-2" aria-label={name === "owes" ? "Who owes" : "Who receives"}>
        <h3 className="text-section font-semibold tracking-tight text-ink">{name === "owes" ? "Who owes" : "Who receives"}</h3>
        <div className="flex flex-wrap gap-1.5 sm:flex-nowrap sm:gap-1" role="radiogroup" aria-label={`${name} split method`} onKeyDown={radioGroupKeyDown}>
          {methods.map((method, index) => (
            <button key={method} type="button" role="radio" aria-checked={side.method === method}
              tabIndex={radioTabIndex(side.method === method, index, methods.includes(side.method))}
              onClick={() => setSide((s) => ({ ...s, method }))}
              className={`min-h-[var(--control-h-sm)] shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-body transition-colors focus-visible:outline-none focus-visible:ring-[var(--focus-ring)] focus-visible:ring-accent-soft ${
                side.method === method ? "border-accent bg-accent-soft font-semibold text-accent-dark" : "border-line bg-card font-medium text-ink-soft hover:border-line-strong hover:text-ink"
              }`}>{METHOD_LABELS[method]}</button>
          ))}
        </div>
        <ParticipantSplit members={members} selected={side.selected} method={side.method} values={side.values}
          idPrefix={`${name}-p`} meId={meId}
          amountCents={parseGroupMoney(amount) ?? 0} currency={currency} participantCount={side.selected.size}
          onToggle={(id) => setSide((s) => {
            const selected = new Set(s.selected);
            if (selected.has(id)) selected.delete(id); else selected.add(id);
            return { ...s, selected };
          })}
          onValue={(id, value) => setSide((s) => ({ ...s, values: { ...s.values, [id]: value } }))}
        />
      </section>
    );
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving.current) return;
    if (recordConflict) return setError(GROUP_BALANCE_RECORD_CONFLICT);
    if (unverified) return;
    setError(null);
    if (!title.trim()) return setError("Enter a description");
    if (!preview.body) return setError(preview.error ?? "Check the allocations");
    saving.current = true;
    setBusy(true);
    try {
      const isEditing = Boolean(existing);
      let saved: { id: number; title: string; amountCents: number; updatedAt: string };
      if (existing) {
        const result = await api<{ ok: true; title: string; amountCents: number; updatedAt: string }>(
          `/api/group-balances/${existing.id}`, { method: "PATCH", body: preview.body });
        saved = { id: existing.id, title: result.title, amountCents: result.amountCents, updatedAt: result.updatedAt };
      } else {
        const payload = groupObligationCreatePayload(preview.body);
        if (createRequest.current.payload && createRequest.current.payload !== payload) {
          createRequest.current.id = crypto.randomUUID();
        }
        createRequest.current.payload = payload;
        const result = await api<{ id: number; title: string; amountCents: number; updatedAt: string }>(`/api/groups/${groupId}/group-balances`, { body: {
          ...preview.body, clientRequestId: createRequest.current.id,
        } });
        saved = result;
      }
      patchReadCache<GroupBalanceListPage>(`/api/groups/${groupId}/group-balances?limit=50`, (current) => ({
        ...current,
        balances: isEditing
          ? current.balances.map((row) => row.id === saved.id ? saved : row)
          : [saved, ...current.balances.filter((row) => row.id !== saved.id)],
      }));
      onSaved();
      onClose();
    } catch (e) {
      const missingEdit = existing && e instanceof ApiClientError && e.status === 404;
      const changedEdit = e instanceof ApiClientError && e.message === GROUP_BALANCE_RECORD_CONFLICT;
      setError(missingEdit || changedEdit ? GROUP_BALANCE_RECORD_CONFLICT :
        e instanceof ApiClientError ? e.message : "Could not save group balance");
      if (missingEdit || changedEdit) {
        recordConflictRef.current = true;
        setRecordConflict(true);
        onRefresh();
      } else if (e instanceof ApiClientError && e.message.includes("Group balances changed")) onRefresh();
      saving.current = false;
      setBusy(false);
      setChecking(false);
    }
  }

  function dismiss() {
    if (!saving.current) onClose();
  }

  return (
    <Modal open={open} onClose={dismiss} title={existing ? "Edit adjustment" : "Adjust balance"} closeDisabled={busy} wide>
      <form onSubmit={submit} className="space-y-4">
        <div className={`group-hue-${groupId % 6} inline-flex items-center gap-1.5 rounded-full border border-line bg-subtle/60 px-3 py-1 text-ink`}>
          <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--group-color)]" aria-hidden />
          <span className="text-body font-semibold">{groupName} · {currency}</span>
        </div>
        {recordConflict && <ErrorNote message={error} />}
        {!recordConflict && checkError && <div className="flex items-center gap-2">
          <ErrorNote message="Could not verify this group balance" />
          <Button type="button" variant="secondary" onClick={checkEditedRecord}>Try again</Button>
        </div>}
        {!recordConflict && unverified && !checkError && <p role="status" className="text-body text-ink-soft">Checking group balance changes…</p>}
        <Field label="Adjustment total">
          <div className="relative">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-amount font-semibold text-ink-soft" aria-hidden>
              {currencySymbol(currency)}
            </span>
            <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" required
              data-autofocus className="!min-h-14 !text-amount-lg !font-semibold tracking-tight tnum pl-8 placeholder:font-normal placeholder:text-ink-faint/55" />
          </div>
        </Field>
        <Field label="Description">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} required
            placeholder="Shared balance" />
        </Field>
        {renderSide("owes", owes, setOwes)}
        {renderSide("receives", receives, setReceives)}
        <div className="space-y-3 rounded-xl bg-subtle/60 p-3" aria-label="Balance preview">
          <BalanceFlow
            owes={selectedNames(members, owes.selected, meId, youLabel)}
            receives={selectedNames(members, receives.selected, meId, youLabel)}
            cents={flowCents}
            currency={currency}
            owesHint={allocationHint(owes, flowCents, currency)}
            receivesHint={allocationHint(receives, flowCents, currency)}
            hasOverlap={hasOverlap}
            netChanges={netChanges}
            meId={meId}
            netFlow={netFlow}
            selfShareNote={selfShareNote}
            editing={Boolean(existing)}
          />
          {preview.body && preview.delta ? (
            <>
              <table className="w-full text-body">
                <caption className="pb-1 text-left text-section font-semibold tracking-tight text-ink">Group balance preview (Before → After)</caption>
                <thead>
                  <tr className="text-meta text-ink-faint">
                    <th scope="col" className="py-1 text-left font-medium">Member</th>
                    <th scope="col" className="py-1 pl-3 text-right font-medium">Before</th>
                    <th scope="col" className="py-1 pl-3 text-right font-medium">After</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {members.filter((m) => preview.affected?.has(m.id)).map((m) => {
                    const before = preview.before?.get(m.id) ?? 0;
                    const after = preview.after?.get(m.id) ?? 0;
                    return <tr key={m.id}>
                      <th scope="row" className="py-2 pr-2 text-left font-medium text-ink">
                        <span className="block truncate">{m.id === meId ? youLabel : m.displayName}</span>
                        <span className="block text-meta font-normal text-ink-faint">{describeBalanceChange(before, after, currency, m.id === meId)}</span>
                      </th>
                      <td className="whitespace-nowrap py-2 pl-3 text-right font-semibold"><Money cents={before} currency={currency} signed /></td>
                      <td className="whitespace-nowrap py-2 pl-3 text-right font-semibold"><Money cents={after} currency={currency} signed /></td>
                    </tr>;
                  })}
                </tbody>
              </table>
              <p className="text-meta font-semibold text-ink-soft">Resulting group debts</p>
              {preview.suggestions?.length ? <ul className="space-y-1 text-body">
                {preview.suggestions.map((s, i) => <li key={i}>
                  {s.from === meId
                    ? `You owe ${nameOf(s.to)} ${fmtMoney(s.amountCents, currency)}`
                    : s.to === meId
                      ? `${nameOf(s.from)} owes you ${fmtMoney(s.amountCents, currency)}`
                      : `${nameOf(s.from)} owes ${nameOf(s.to)} ${fmtMoney(s.amountCents, currency)}`}
                </li>)}
              </ul> : <p className="text-body text-ink-faint">{openUnitLabels && openUnitLabels.length > 0 ? `All ${currency} debts settled · ${openUnitLabels.join(", ")} still open` : "All settled up"}</p>}
            </>
          ) : amount && !recordConflict ? <p role="status" className="flex items-center gap-1.5 rounded-lg bg-owe-soft px-3 py-2 text-body text-owe">
            <AlertCircle className="h-4 w-4 shrink-0" /> {preview.error}
          </p> : <p className="text-body text-ink-faint">Enter a total to preview the adjustment.</p>}
        </div>
        {preview.body && <p role="status" className="flex items-center gap-1.5 rounded-lg bg-owed-soft px-3 py-2 text-body text-owed">
          <Check className="h-4 w-4 shrink-0" /> Both sides match {fmtMoney(preview.body.amountCents, currency)}
        </p>}
        {!recordConflict && <ErrorNote message={error} />}
        <div aria-hidden className="h-48 sm:h-36" />
        <div className="sticky -bottom-4 -mx-4 -mb-4 space-y-2 rounded-b-2xl border-t border-line bg-card px-4 py-2.5">
          <InfoNote>
            {existing ? "This replaces this adjustment’s obligations." : "This adds obligations to the group."} Adjustments only update group balances. No money moves.
          </InfoNote>
          {submitHint && <p role="status" className="text-body font-medium text-ink-soft">{submitHint}</p>}
          {preview.body && preview.delta && (
            <p role="status" className="flex flex-wrap gap-x-2 gap-y-0.5 text-meta text-ink-soft">
              <span className="sr-only">Before to after: </span>
              {phoneOutcome.length === 0 ? "No net change" : phoneOutcome.map((row) => (
                <span key={row.id} className="whitespace-nowrap">
                  {row.name}{" "}
                  <span className="tnum text-ink-faint">{signedMoney(row.before, currency)}</span>
                  <span aria-hidden> → </span>
                  <span className={`tnum font-semibold ${row.after > 0 ? "text-owed" : row.after < 0 ? "text-owe" : "text-ink"}`}>
                    {signedMoney(row.after, currency)}
                  </span>
                </span>
              ))}
            </p>
          )}
          <div className="flex min-w-0 gap-2">
            <Button type="button" variant="secondary" onClick={dismiss} disabled={busy}>Cancel</Button>
            <Button type="submit" busy={busy} disabled={!preview.body || !title.trim()} className="min-w-0 flex-1 !shrink">
              {!busy && <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden />}
              <span className="truncate">{existing ? "Save adjustment" : "Confirm adjustment"}</span>
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
