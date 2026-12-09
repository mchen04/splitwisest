"use client";

import { useEffect, useState } from "react";
import { RefreshCcw } from "lucide-react";
import { api, patchReadCache, useFormState, amountInputToCents, localDateStr } from "@/lib/client";
import { Button, Field, Input, Select, Modal, ErrorNote, toast } from "./ui";
import { Member } from "./expense-form";
import { formatUnitQuantity } from "@/lib/units";
import type { Recurring } from "@/app/groups/[id]/use-group-page-data";

export interface ExistingRecurring {
  id: number;
  title: string;
  amountCents: number;
  currency: string;
  unitId: number | null;
  unitName: string | null;
  payerId: number;
  categoryId: number | null;
  participantIds: number[];
  notes: string;
  cadence: "weekly" | "monthly";
  nextDate: string;
  anchorDay: number | null;
  active: boolean;
  updatedAt: string;
}

export function RecurringModal({
  open, onClose, onSaved, groupId, members, meId, defaultCurrency, existing, units = [],
}: {
  open: boolean; onClose: () => void; onSaved: (created?: Recurring) => void;
  groupId: number; members: Member[]; meId: number; defaultCurrency: string;
  units?: { id: number; name: string }[];
  existing?: ExistingRecurring | null;
}) {
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [payerId, setPayerId] = useState(meId);
  const [cadence, setCadence] = useState<"weekly" | "monthly">("monthly");
  const [startDate, setStartDate] = useState("");
  const [unitId, setUnitId] = useState<number | null>(null);
  const { error, setError, busy, run } = useFormState();

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (existing) {
      // Reset the recurring rule form when opening or switching the edited rule.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTitle(existing.title);
      setAmount(existing.unitId ? formatUnitQuantity(existing.amountCents) : (existing.amountCents / 100).toFixed(2));
      setUnitId(existing.unitId ?? null);
      setPayerId(existing.payerId);
      setCadence(existing.cadence);
      setStartDate(String(existing.nextDate).slice(0, 10));
    } else {
      setTitle(""); setAmount(""); setPayerId(meId); setCadence("monthly");
      setUnitId(null);
      const d = new Date(); d.setDate(d.getDate() + 1);
      setStartDate(localDateStr(d));
    }
    // Reset only when the modal opens or the edited rule changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, existing?.id]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const amountCents = amountInputToCents(amount) ?? 0;
    if (amountCents <= 0) return setError("Enter a positive amount");
    const participantIds = members.map((m) => m.id);
    const unitCurrency = unitId === null ? undefined : defaultCurrency;
    run(async () => {
      let created: Recurring | undefined;
      if (existing) {
        const result = await api<{ ok: true; updatedAt: string; recurring: Recurring }>(`/api/recurring/${existing.id}`, {
          method: "PATCH",
          body: {
            title: title.trim(), amountCents, currency: unitCurrency ?? existing.currency, unitId, payerId,
            categoryId: existing.categoryId, participantIds: existing.participantIds,
            cadence, nextDate: startDate, notes: existing.notes, active: existing.active,
            expectedUpdatedAt: existing.updatedAt,
          },
        });
        const saved = result.recurring;
        patchReadCache<{ recurring: Recurring[] }>(`/api/groups/${groupId}/recurring`, (current) => {
          const index = current.recurring.findIndex((rule) => rule.id === saved.id);
          return {
            ...current,
            recurring: index === -1
              ? [...current.recurring, saved]
              : current.recurring.map((rule, i) => i === index ? saved : rule),
          };
        });
        created = saved;
      } else {
        const result = await api<{ recurring: Recurring }>(`/api/groups/${groupId}/recurring`, {
          body: {
            title: title.trim(), amountCents, currency: unitCurrency ?? defaultCurrency, unitId, payerId,
            participantIds, cadence, startDate, notes: "",
          },
        });
        const newRule = result.recurring;
        created = newRule;
        patchReadCache<{ recurring: Recurring[] }>(`/api/groups/${groupId}/recurring`, (current) => ({
          ...current,
          recurring: [...current.recurring.filter((rule) => rule.id !== newRule.id), newRule],
        }));
      }
      onSaved(created); toast(existing ? "Recurring expense updated" : "Recurring expense added"); onClose();
    }, existing ? "Could not update recurring expense" : "Could not create recurring expense");
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={existing ? "Edit recurring expense" : "Add recurring expense"}
      footer={
        <>
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="recurring-form" busy={busy}>{existing ? "Save changes" : "Add recurring"}</Button>
        </>
      }
    >
      <form id="recurring-form" onSubmit={submit} className="space-y-3">
        <Field label="Title">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={120} placeholder="Rent" data-autofocus />
        </Field>
        <Field label="Track in">
          <Select value={unitId ?? ""} onChange={(e) => setUnitId(e.target.value === "" ? null : Number(e.target.value))}>
            <option value="">Money ({defaultCurrency})</option>
            {units.map((unit) => <option key={unit.id} value={unit.id}>{unit.name}</option>)}
          </Select>
        </Field>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-3">
          <Field label={`Amount (${unitId !== null ? units.find((u) => u.id === unitId)?.name ?? "unit" : defaultCurrency})`}>
            <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required placeholder={unitId !== null ? "0" : "0.00"} />
          </Field>
          <Field label="Paid by">
            <Select value={payerId} onChange={(e) => setPayerId(Number(e.target.value))}>
              {members.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
            </Select>
          </Field>
          <Field label="Repeats">
            <Select value={cadence} onChange={(e) => setCadence(e.target.value as "weekly" | "monthly")}>
              <option value="monthly">Monthly</option>
              <option value="weekly">Weekly</option>
            </Select>
          </Field>
          <Field label={existing ? "Next date" : "First date"}>
            <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} required />
          </Field>
        </div>
        <p className="flex items-start gap-2 rounded-xl bg-accent-soft/60 px-3.5 py-2.5 text-body text-ink-soft">
          <RefreshCcw className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden />
          Splits equally among all current group members each time it runs.
        </p>
        <ErrorNote message={error} />
      </form>
    </Modal>
  );
}
