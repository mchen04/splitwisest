import { NextRequest } from "next/server";
import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { badRequest, intParam } from "@/lib/api";
import { sql } from "@/lib/db";
import {
  directExplanationFromRows,
  directExplanationQueries,
  groupExplanationFromRows,
  groupExplanationQueries,
} from "@/lib/balance-explanation";

export const GET = privateHandler(async (req: NextRequest) => {
  const search = req.nextUrl.searchParams;

  const friendId = intParam(search.get("friendId"));
  const friendValid = friendId !== null && friendId > 0;

  const rawGroupId = search.get("groupId");
  const groupId = rawGroupId === null || rawGroupId.trim() === "" ? null : intParam(rawGroupId);
  const groupValid = rawGroupId === null || rawGroupId.trim() === "" || (groupId !== null && groupId > 0);

  const rawCurrency = search.get("currency");
  const currency = rawCurrency === null || rawCurrency.trim() === "" ? null : rawCurrency.trim();
  const currencyValid = currency === null || /^[A-Z]{3}$/.test(currency);

  const explainGroup = groupValid && groupId !== null;
  const canQuery = friendValid && groupValid && currencyValid && (explainGroup || currency !== null);
  const { user, rows } = await readSession((viewerId) =>
    canQuery
      ? explainGroup
        ? groupExplanationQueries(viewerId, groupId!, friendId!)
        : directExplanationQueries(viewerId, friendId!, currency!)
      : [sql`SELECT 1`]
  );

  if (!friendValid) badRequest("friendId must be a positive integer");
  if (friendId === user.id) badRequest("friendId must belong to another user");
  if (!groupValid) badRequest("groupId must be a positive integer");
  if (!currencyValid) badRequest("currency must be a 3-letter uppercase code");
  if (!explainGroup && currency === null) badRequest("currency is required for a direct balance");

  const explanation = explainGroup
    ? groupExplanationFromRows(user.id, friendId!, groupId!, rows)
    : directExplanationFromRows(user.id, friendId!, currency!, rows);
  return privateJson(req, explanation);
});
