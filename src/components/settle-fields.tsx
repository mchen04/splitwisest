"use client";

import { ReactNode } from "react";
import { ArrowRight, Info, UserRound } from "lucide-react";
import { CURRENCIES } from "@/lib/client";
import { Field, Input, Select } from "./ui";

function signedText(cents: number, format: (cents: number) => string) {
  return `${cents > 0 ? "+" : cents < 0 ? "−" : ""}${format(Math.abs(cents))}`;
}

function balanceTone(cents: number) {
  return cents < 0 ? "text-owe" : cents > 0 ? "text-owed" : "text-ink-soft";
}

export function PaymentFlow({ payer, recipient, cents, format }: {
  payer: string;
  recipient: string;
  cents: number;
  format: (cents: number) => string;
}) {
  const side = (label: string, name: string, amount: number) => (
    <div className="min-w-0 rounded-xl bg-subtle p-3">
      <p className="text-meta font-semibold text-ink-soft">{label}</p>
      <p className="mt-1.5 flex min-w-0 items-center gap-1.5 text-row font-semibold text-ink">
        <UserRound className="h-4 w-4 shrink-0 text-ink-soft" aria-hidden />
        <span className="truncate">{name}</span>
      </p>
      <p className={`tnum truncate text-amount font-bold tracking-tight ${balanceTone(amount)}`}>{signedText(amount, format)}</p>
    </div>
  );
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
      {side("Who owes", payer, -cents)}
      <ArrowRight className="h-5 w-5 text-ink-faint" aria-hidden />
      {side("Who receives", recipient, cents)}
    </div>
  );
}

export function PaymentPreview({ rows, format, label = "Preview" }: {
  rows: { label: string; before: number; after: number }[];
  format: (cents: number) => string;
  label?: string;
}) {
  return (
    <div className="rounded-xl bg-subtle/60 p-3">
      <table className="w-full text-body">
        <caption className="pb-1 text-left text-section font-semibold text-ink">{label}</caption>
        <thead>
          <tr className="text-meta text-ink-faint">
            <th scope="col" className="py-1 text-left font-medium"><span className="sr-only">Balance</span></th>
            <th scope="col" className="py-1 pl-3 text-right font-medium">Before</th>
            <th scope="col" className="py-1 pl-3 text-right font-medium">After</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((row, index) => (
            <tr key={index}>
              <th scope="row" className="w-full py-2 pr-2 text-left font-medium text-ink-soft">{row.label}</th>
              <td className={`tnum whitespace-nowrap py-2 pl-3 text-right font-semibold ${balanceTone(row.before)}`}>{signedText(row.before, format)}</td>
              <td className={`tnum whitespace-nowrap py-2 pl-3 text-right font-semibold ${balanceTone(row.after)}`}>{signedText(row.after, format)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function InfoNote({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-meta text-ink-soft">
      <Info className="mt-px h-4 w-4 shrink-0 text-ink-faint" aria-hidden />
      <span>{children}</span>
    </p>
  );
}

// The amount / currency / date / note block shared by every settlement form
// (group settle-up and direct friend settle-up).
export function SettleFields({
  amount,
  setAmount,
  currency,
  setCurrency,
  date,
  setDate,
  note,
  setNote,
  notePlaceholder,
  lockAmount = false,
  lockCurrency = false,
  showAmount = true,
  unitName = null,
}: {
  amount: string;
  setAmount: (v: string) => void;
  currency: string;
  setCurrency: (v: string) => void;
  date: string;
  setDate: (v: string) => void;
  note: string;
  setNote: (v: string) => void;
  notePlaceholder: string;
  lockAmount?: boolean;
  lockCurrency?: boolean;
  /** False when a summary above already states the (locked) amount. */
  showAmount?: boolean;
  unitName?: string | null;
}) {
  return (
    <>
      {showAmount && <div className={unitName ? "grid grid-cols-1 gap-2" : "grid grid-cols-[1fr_auto] gap-2"}>
        <Field label={unitName ? `Amount (${unitName})` : "Amount"}>
          <Input
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            readOnly={lockAmount}
            required
            placeholder={unitName ? "0" : "0.00"}
            data-autofocus={lockAmount ? undefined : true}
          />
        </Field>
        {!unitName && <Field label="Currency">
          <Select
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
            disabled={lockCurrency}
            className="w-24"
          >
            {CURRENCIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </Select>
        </Field>}
      </div>}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2">
        <Field label="Date">
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
        </Field>
        <Field label="Note">
          <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder={notePlaceholder} />
        </Field>
      </div>
    </>
  );
}
