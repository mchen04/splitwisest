export type GroupHeaderBalanceTone = "owe" | "owed" | "neutral";

export interface GroupHeaderBalance {
  headline: string;
  breakdown: string | null;
  tone: GroupHeaderBalanceTone;
}

export interface GroupHeaderBalanceInput {
  meId: number;
  myGroupBalance: number;
  currency: string;
  myUnitsOpen: boolean;
  mySuggestions: Array<{ from: number; to: number; amountCents: number }>;
  memberName: (id: number) => string;
  formatAmount: (cents: number) => string;
}

const BREAKDOWN_VISIBLE = 3;

function joinBreakdown(parts: string[]): string {
  if (parts.length <= BREAKDOWN_VISIBLE) return parts.join(" · ");
  return [...parts.slice(0, BREAKDOWN_VISIBLE), `+${parts.length - BREAKDOWN_VISIBLE} more`].join(" · ");
}

export function describeGroupHeaderBalance(input: GroupHeaderBalanceInput): GroupHeaderBalance {
  const { meId, myGroupBalance, myUnitsOpen, mySuggestions, memberName, formatAmount } = input;

  if (myGroupBalance === 0) {
    return { headline: myUnitsOpen ? "Money settled" : "Settled up", breakdown: null, tone: "neutral" };
  }

  const payer = myGroupBalance < 0;
  const total = Math.abs(myGroupBalance);
  const amount = formatAmount(total);
  const single = mySuggestions.length === 1
    && mySuggestions[0].amountCents === total
    && (payer ? mySuggestions[0].from === meId : mySuggestions[0].to === meId);

  if (single) {
    const suggestion = mySuggestions[0];
    return payer
      ? { headline: `You owe ${memberName(suggestion.to)} ${amount}`, breakdown: null, tone: "owe" }
      : { headline: `${memberName(suggestion.from)} owes you ${amount}`, breakdown: null, tone: "owed" };
  }

  const headline = payer ? `You owe ${amount}` : `Owed to you ${amount}`;
  const tone = payer ? "owe" : "owed";
  if (mySuggestions.length === 0) return { headline, breakdown: null, tone };

  const allOutgoing = mySuggestions.every((suggestion) => suggestion.from === meId);
  const allIncoming = mySuggestions.every((suggestion) => suggestion.to === meId);
  const plainParts = mySuggestions.map((suggestion) => {
    const other = suggestion.from === meId ? suggestion.to : suggestion.from;
    return `${memberName(other)} ${formatAmount(suggestion.amountCents)}`;
  });
  const mixedParts = mySuggestions.map((suggestion) => suggestion.from === meId
    ? `To ${memberName(suggestion.to)} ${formatAmount(suggestion.amountCents)}`
    : `From ${memberName(suggestion.from)} ${formatAmount(suggestion.amountCents)}`);
  const breakdown = allOutgoing
    ? `To ${joinBreakdown(plainParts)}`
    : allIncoming
      ? `From ${joinBreakdown(plainParts)}`
      : joinBreakdown(mixedParts);
  return { headline, breakdown, tone };
}

export interface GroupHeaderUnitBalanceInput {
  name: string;
  reconcile: boolean;
  nets?: Array<{ userId: number; netCents: number }>;
  gross?: Array<{ userId: number; owesCents: number; owedCents: number }>;
  transfers?: Array<{ from: number; to: number; amountCents: number }>;
  obligations?: Array<{ from: number; to: number; amountCents: number }>;
}

export interface GroupHeaderUnitLine {
  text: string;
  tone: "owe" | "owed";
}

export function describeGroupHeaderUnitBalances(input: {
  meId: number;
  units: GroupHeaderUnitBalanceInput[];
  memberName: (id: number) => string;
  formatAmount: (cents: number, unitName: string) => string;
}): GroupHeaderUnitLine[] {
  const lines: GroupHeaderUnitLine[] = [];
  for (const unit of input.units) {
    const netCents = unit.nets?.find((row) => row.userId === input.meId)?.netCents ?? 0;
    const gross = unit.gross?.find((row) => row.userId === input.meId);
    const canonicalRows = unit.reconcile ? unit.transfers ?? [] : unit.obligations ?? [];
    const mine = canonicalRows.filter((row) => row.from === input.meId || row.to === input.meId);
    const oweRows = mine.filter((row) => row.from === input.meId);
    const owedRows = mine.filter((row) => row.to === input.meId);
    const oweAmount = unit.reconcile ? Math.max(0, -netCents) : gross?.owesCents ?? 0;
    const owedAmount = unit.reconcile ? Math.max(0, netCents) : gross?.owedCents ?? 0;
    const line = (amount: number, rows: typeof mine, direction: "owe" | "owed"): GroupHeaderUnitLine | null => {
      if (amount <= 0) return null;
      const counterparties = [...new Set(rows.map((row) => row.from === input.meId ? row.to : row.from))];
      if (counterparties.length === 1) {
        const name = input.memberName(counterparties[0]);
        return direction === "owe"
          ? { text: `You owe ${name} ${input.formatAmount(amount, unit.name)}`, tone: "owe" }
          : { text: `${name} owes you ${input.formatAmount(amount, unit.name)}`, tone: "owed" };
      }
      return direction === "owe"
        ? { text: `You owe ${input.formatAmount(amount, unit.name)}`, tone: "owe" }
        : { text: `Owed ${input.formatAmount(amount, unit.name)}`, tone: "owed" };
    };
    const oweLine = line(oweAmount, oweRows, "owe");
    const owedLine = line(owedAmount, owedRows, "owed");
    if (oweLine) lines.push(oweLine);
    if (owedLine) lines.push(owedLine);
  }
  return lines;
}
