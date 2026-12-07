"use client";

import { fmtMoney } from "@/lib/client";
import { formatUnitAmount } from "@/lib/units";

export interface UnitNet {
  unitId?: number;
  name?: string;
  net?: number;
  owes?: number;
  owed?: number;
  reconcile?: boolean;
  netCents?: number;
  owesCents?: number;
  owedCents?: number;
}

function unitParts(unit: UnitNet) {
  const netCents = unit.netCents ?? unit.net ?? 0;
  const owesCents = unit.owesCents ?? unit.owes ?? 0;
  const owedCents = unit.owedCents ?? unit.owed ?? 0;
  const hasNet = unit.netCents !== undefined || unit.net !== undefined;
  return { netCents, owesCents, owedCents, reconcile: unit.reconcile ?? hasNet };
}

function isOpenUnit(unit: UnitNet) {
  const { netCents, owesCents, owedCents } = unitParts(unit);
  return netCents !== 0 || owesCents > 0 || owedCents > 0;
}

function unitDebtParts(unit: UnitNet): { tone: "owe" | "owed"; text: string }[] {
  const { netCents, owesCents, owedCents, reconcile } = unitParts(unit);
  const name = unit.name ?? "unit";
  if (reconcile) {
    if (netCents < 0) return [{ tone: "owe", text: `You owe ${formatUnitAmount(-netCents, name)}` }];
    if (netCents > 0) return [{ tone: "owed", text: `Owed ${formatUnitAmount(netCents, name)}` }];
    return [];
  }
  const parts: { tone: "owe" | "owed"; text: string }[] = [];
  if (owesCents > 0) parts.push({ tone: "owe", text: `You owe ${formatUnitAmount(owesCents, name)}` });
  if (owedCents > 0) parts.push({ tone: "owed", text: `Owed ${formatUnitAmount(owedCents, name)}` });
  return parts;
}

function unitTitle(unit: UnitNet) {
  return `${unit.name ?? "Unit"}: ${unitDebtParts(unit).map((part) => part.text).join(" · ")}`;
}

export function UnitDebts({ units = [], className = "" }: { units?: UnitNet[]; className?: string }) {
  const open = units.filter(isOpenUnit);
  if (open.length === 0) return null;
  return (
    <span className={className}>
      {open.map((unit, unitIndex) => {
        const parts = unitDebtParts(unit);
        return (
          <span key={unit.unitId ?? `${unit.name ?? "unit"}-${unitIndex}`}>
            {unitIndex > 0 && <span className="text-ink-faint"> · </span>}
            {parts.map((part, partIndex) => (
              <span key={partIndex}>
                {partIndex > 0 && <span className="text-ink-faint"> · </span>}
                <span className={part.tone === "owe" ? "text-owe" : "text-owed"}>{part.text}</span>
              </span>
            ))}
          </span>
        );
      })}
    </span>
  );
}

/** A group's balance for the viewer: word + color + amount, never color alone. */
export function GroupNet({ cents, currency, unitNets = [], compact = false }: {
  cents: number;
  currency: string;
  unitNets?: UnitNet[];
  compact?: boolean;
}) {
  const openUnits = unitNets.filter(isOpenUnit);
  if (cents === 0) {
    if (openUnits.length === 0) return <span className="shrink-0 text-body text-ink-faint">settled</span>;
    if (compact) {
      return (
        <span className="shrink-0 whitespace-nowrap text-body text-ink-faint" title={openUnits.map(unitTitle).join(" · ")}>
          Money settled · <UnitDebts units={openUnits} />
        </span>
      );
    }
    return (
      <span className="shrink-0 text-right" title={openUnits.map(unitTitle).join(" · ")}>
        <span className="block text-body text-ink-faint">Money settled</span>
        <span className="block text-meta"><UnitDebts units={openUnits} /></span>
      </span>
    );
  }
  if (compact) {
    return (
      <span className="tnum shrink-0 whitespace-nowrap font-semibold">
        <span className={cents > 0 ? "text-owed" : "text-owe"}><span aria-hidden>{cents > 0 ? "+" : "−"}</span>{fmtMoney(Math.abs(cents), currency)}</span>
        {openUnits.length > 0 && <span className="font-normal"> · <UnitDebts units={openUnits} /></span>}
      </span>
    );
  }
  return (
    <span className={`shrink-0 text-right ${cents > 0 ? "text-owed" : "text-owe"}`}>
      <span className="block text-meta">{cents > 0 ? "you're owed" : "you owe"}</span>
      <span className="tnum block text-body font-semibold">{fmtMoney(Math.abs(cents), currency)}</span>
    </span>
  );
}
