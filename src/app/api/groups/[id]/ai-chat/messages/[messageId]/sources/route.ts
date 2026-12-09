import { NextRequest } from "next/server";
import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { requireSessionToken } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { loadMessageSourcesForToken } from "@/lib/ai-expense-chat";
import { viewerTimeZone } from "@/lib/viewer-time";

type Ctx = { params: Promise<{ id: string; messageId: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const resolved = await params;
  const groupId = parseGroupId(resolved.id);
  const messageId = Number(resolved.messageId);
  const result = await loadMessageSourcesForToken({
    token,
    groupId,
    messageId: Number.isSafeInteger(messageId) && messageId > 0 ? messageId : -1,
    after: req.nextUrl.searchParams.get("after"),
    timeZone: viewerTimeZone(req.nextUrl.searchParams.get("timeZone")),
  });
  return privateJson(req, result.sources);
});
