import { api } from "@/lib/client";
import type { SendAttempt } from "./send-state";

export async function postChatAttempt<T, F extends { file: File }>(
  groupId: number,
  attempt: SendAttempt<F>,
  today: string,
  timeZone: string
): Promise<T> {
  const form = new FormData();
  form.append("body", attempt.body);
  form.append("clientRequestId", attempt.clientRequestId);
  form.append("today", today);
  form.append("timeZone", timeZone);
  for (const picked of attempt.files) form.append("files", picked.file, picked.file.name);
  return api<T>(`/api/groups/${groupId}/ai-chat/messages`, { form });
}
