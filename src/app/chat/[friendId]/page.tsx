import { redirect } from "next/navigation";
import { dmRedirectHref, positiveId } from "@/components/deep-links";

// Legacy DM route — Messages is now a master-detail view at /chat.
export default async function DmRedirect({
  params,
  searchParams,
}: {
  params: Promise<{ friendId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { friendId } = await params;
  const query = await searchParams;
  const raw = query.message;
  const messageId = positiveId(Array.isArray(raw) ? raw[0] ?? null : raw ?? null);
  redirect(dmRedirectHref(friendId, messageId));
}
