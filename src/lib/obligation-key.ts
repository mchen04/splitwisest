import type { FriendObligation } from "./balances";

export function obligationKey(obligation: FriendObligation): string {
  const direction = obligation.netCents < 0 ? "pay" : "receive";
  return `${obligation.groupId ?? "direct"}:${obligation.currency}:${obligation.unitId ?? "money"}:${direction}`;
}
