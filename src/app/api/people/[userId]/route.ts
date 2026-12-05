import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest } from "next/server";
import { notFound } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { buildPersonProfile, personProfileQueries } from "@/lib/people";

type Ctx = { params: Promise<{ userId: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const personId = Number((await params).userId);
  if (!Number.isInteger(personId)) {
    await requireUser();
    notFound();
  }

  const { user, rows } = await readSession((viewerId) => personProfileQueries(viewerId, personId));
  const profile = buildPersonProfile(user.id, personId, rows);
  if (!profile) notFound("Profile not available");

  return privateJson(req, { profile });
});
