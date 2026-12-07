import { NextRequest } from "next/server";
import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { badRequest, intParam } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { loadBalanceExplanation } from "@/lib/balance-explanation";

export const GET = privateHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const search = req.nextUrl.searchParams;

  const friendId = intParam(search.get("friendId"));
  if (friendId === null || friendId <= 0) badRequest("friendId must be a positive integer");
  if (friendId === user.id) badRequest("friendId must belong to another user");

  const rawGroupId = search.get("groupId");
  const groupId = rawGroupId === null || rawGroupId.trim() === "" ? null : intParam(rawGroupId);
  if (rawGroupId !== null && rawGroupId.trim() !== "" && (groupId === null || groupId <= 0)) {
    badRequest("groupId must be a positive integer");
  }

  const rawCurrency = search.get("currency");
  const currency = rawCurrency === null || rawCurrency.trim() === "" ? null : rawCurrency.trim();
  if (currency !== null && !/^[A-Z]{3}$/.test(currency)) badRequest("currency must be a 3-letter uppercase code");
  if (groupId === null && currency === null) badRequest("currency is required for a direct balance");

  const explanation = await loadBalanceExplanation({
    viewerId: user.id,
    friendId,
    groupId,
    currency,
  });
  return privateJson(req, explanation);
});
