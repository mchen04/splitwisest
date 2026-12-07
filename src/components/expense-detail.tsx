"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Pencil, Trash2, Paperclip, FileText, SendHorizonal, MessageSquare, History } from "lucide-react";
import { api, ApiClientError, fmtDate, fmtMoney, fmtTime, useApiData } from "@/lib/client";
import { Change, describeChange } from "@/lib/activity-diff";
import { useTextDraft } from "@/lib/drafts";
import { Modal, Button, Avatar, Input, SectionLabel, LoadError, ActionError } from "./ui";
import { formatUnitAmount } from "@/lib/units";

interface Detail {
  id: number;
  title: string;
  amountCents: number;
  currency: string;
  unitId: number | null;
  unitName: string | null;
  date: string;
  payerId: number;
  notes: string;
  splitMethod: string;
  updatedAt: string;
  itemizedTaxCents: number;
  itemizedTipCents: number;
  shares: { userId: number; shareCents: number; displayName: string }[];
  items: { id: number; name: string; amountCents: number; participantIds: number[] }[];
  attachments: { id: number; filename: string; mime: string }[];
}

interface Comment {
  id: number;
  authorId: number;
  authorName: string;
  body: string;
  createdAt: string;
}

const METHOD_LABEL: Record<string, string> = {
  equal: "Split equally",
  exact: "Exact amounts",
  percentage: "By percentage",
  shares: "By shares",
  itemized: "Itemized",
};

/** Subtotal, then tax and tip when present: how an itemized receipt reaches its total. */
function receiptLines(detail: Detail): [string, number][] {
  const lines: [string, number][] = [["Subtotal", detail.items.reduce((sum, i) => sum + i.amountCents, 0)]];
  if (detail.itemizedTaxCents > 0) lines.push(["Tax", detail.itemizedTaxCents]);
  if (detail.itemizedTipCents > 0) lines.push(["Tip", detail.itemizedTipCents]);
  return lines;
}

export function ReceiptAttachment({
  attachment,
  focused,
}: {
  attachment: { id: number; filename: string; mime: string };
  focused: boolean;
}) {
  return (
    <div
      id={`expense-receipt-${attachment.id}`}
      className={`rounded-xl ${focused ? "ring-2 ring-accent" : ""}`}
    >
      {attachment.mime.startsWith("image/") ? (
        <a
          id={`expense-receipt-image-${attachment.id}`}
          href={`/api/attachments/${attachment.id}`}
          target="_blank"
          rel="noopener noreferrer"
          className="block rounded-xl"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={`/api/attachments/${attachment.id}`}
            alt={attachment.filename}
            className="max-h-56 rounded-xl border border-line object-contain"
          />
        </a>
      ) : (
        <a
          id={`expense-receipt-link-${attachment.id}`}
          href={`/api/attachments/${attachment.id}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-[var(--control-h)] items-center gap-1.5 rounded-xl border border-line bg-card px-3 py-2 text-body text-ink-soft shadow-card hover:border-accent hover:text-accent-dark"
        >
          <FileText className="h-4 w-4" /> {attachment.filename}
        </a>
      )}
    </div>
  );
}

function YourPosition({ detail, meId, amountText }: { detail: Detail; meId: number; amountText: (cents: number) => string }) {
  const myShare = detail.shares.find((s) => s.userId === meId)?.shareCents ?? 0;
  const lent = detail.payerId === meId ? detail.amountCents - myShare : 0;
  if (lent > 0) {
    return (
      <p className="mt-2.5 inline-block rounded-full bg-owed-soft px-3 py-1 text-body font-semibold text-owed">
        You lent <span className="tnum">{amountText(lent)}</span>
      </p>
    );
  }
  if (detail.payerId !== meId && myShare > 0) {
    const payerName = detail.shares.find((s) => s.userId === detail.payerId)?.displayName ?? "a member";
    return (
      <p className="mt-2.5 inline-block rounded-full bg-owe-soft px-3 py-1 text-body font-semibold text-owe">
        You owe {payerName} <span className="tnum">{amountText(myShare)}</span> for this expense
      </p>
    );
  }
  return null;
}

interface EditRecord {
  id: number;
  actorId: number;
  actorName: string;
  createdAt: string;
  changes: Change[];
}

export function ExpenseDetailModal({
  expenseId,
  meId,
  open,
  focusCommentId = null,
  focusReceiptId = null,
  onClose,
  onEdit,
  onDelete,
}: {
  expenseId: number | null;
  meId: number;
  open: boolean;
  focusCommentId?: number | null;
  focusReceiptId?: number | null;
  onClose: () => void;
  onEdit: (id: number) => void;
  /** Receives the loaded record, so delete works even when the list page does not hold it. */
  onDelete: (expense: { id: number; title: string; amountCents: number; currency: string;
    unitId: number | null; unitName: string | null; updatedAt: string }) => void;
}) {
  const enabled = open && expenseId !== null;
  const { data: detailData, error: detailError, reload: reloadDetail } = useApiData<{ expense: Detail }>(
    `/api/expenses/${expenseId ?? 0}`, 0, { sync: false, enabled }
  );
  const { data: commentsData, error: commentsError, reload: reloadComments } = useApiData<{ comments: Comment[] }>(
    `/api/expenses/${expenseId ?? 0}/comments`, 0, { sync: false, enabled }
  );
  const { data: historyData } = useApiData<{ edits: EditRecord[] }>(
    `/api/expenses/${expenseId ?? 0}/history`, 0, { sync: false, enabled }
  );
  const edits = historyData?.edits ?? null;
  const detail = detailData?.expense ?? null;
  const amountText = (cents: number) => detail?.unitId && detail.unitName
    ? formatUnitAmount(cents, detail.unitName)
    : fmtMoney(cents, detail?.currency ?? "USD");
  const [localComments, setLocalComments] = useState<{ expenseId: number; comments: Comment[] } | null>(null);
  const comments = localComments?.expenseId === expenseId
    ? localComments.comments
    : commentsData?.comments ?? null;
  const [draft, setDraft] = useTextDraft(meId, `comment:${expenseId ?? 0}`);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<{ expenseId: number; message: string | null } | null>(null);
  const sendFailure = sendError?.expenseId === expenseId ? sendError : null;
  // A post that got no reply may still have been saved. Before posting the same
  // text again, look for it among the comments so a retry never adds it twice.
  const unconfirmed = useRef<{ expenseId: number; body: string; knownIds: Set<number> } | null>(null);
  const commentsEnd = useRef<HTMLDivElement>(null);

  useEffect(() => {
    commentsEnd.current?.scrollIntoView({ block: "nearest" });
  }, [comments?.length]);

  useEffect(() => {
    if (!detail || focusCommentId === null) return;
    const target = document.getElementById(`expense-comment-${focusCommentId}`);
    target?.scrollIntoView({ block: "center" });
  }, [detail, comments, focusCommentId]);

  useEffect(() => {
    if (!detail || focusReceiptId === null) return;
    const target = document.getElementById(`expense-receipt-${focusReceiptId}`);
    target?.scrollIntoView({ block: "center" });
  }, [detail, focusReceiptId]);

  async function sendComment(e?: React.FormEvent) {
    e?.preventDefault();
    const body = draft.trim();
    if (!body || sending || expenseId === null) return;
    setSending(true);
    setSendError(null);
    try {
      const pending = unconfirmed.current;
      if (pending?.expenseId === expenseId && pending.body === body) {
        const latest = await api<{ comments: Comment[] }>(`/api/expenses/${expenseId}/comments`);
        const saved = latest.comments.some((c) => c.authorId === meId && c.body === body && !pending.knownIds.has(c.id));
        if (saved) {
          unconfirmed.current = null;
          setLocalComments({ expenseId, comments: latest.comments });
          setDraft("");
          return;
        }
      }
      const r = await api<{ comment: Comment }>(`/api/expenses/${expenseId}/comments`, { body: { body } });
      unconfirmed.current = null;
      setLocalComments({ expenseId, comments: [...(comments ?? []), r.comment] });
      setDraft("");
    } catch (err) {
      // A server reply means the comment was refused; no reply leaves it unknown.
      const pending = unconfirmed.current;
      if (!(err instanceof ApiClientError) && !(pending?.expenseId === expenseId && pending.body === body)) {
        unconfirmed.current = { expenseId, body, knownIds: new Set((comments ?? []).map((c) => c.id)) };
      }
      setSendError({ expenseId, message: err instanceof ApiClientError ? err.message : null });
    } finally {
      setSending(false);
    }
  }

  function itemOwners(ids: number[]): string {
    const names = ids.map((id) => {
      const name = detail?.shares.find((s) => s.userId === id)?.displayName;
      if (!name) return "Someone";
      return `${name}${id === meId ? " (you)" : ""}`;
    });
    return names.length > 0 ? names.join(", ") : "Nobody";
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={detail?.title ?? "Expense"}
      wide
      footer={detail && (
        // Kept outside the scrolling body so Edit and Delete never sit below a long thread.
        <>
          <Button variant="danger" onClick={() => onDelete(detail)}>
            <Trash2 className="h-4 w-4" /> Delete
          </Button>
          <Button onClick={() => onEdit(detail.id)}>
            <Pencil className="h-4 w-4" /> Edit
          </Button>
        </>
      )}
    >
      {!detail ? (
        detailError ? (
          <LoadError what="this expense" message={detailError} onRetry={reloadDetail} />
        ) : (
          <div role="status" className="space-y-3">
            <span className="sr-only">Loading the expense…</span>
            {[...Array(4)].map((_, i) => <div key={i} className="skeleton h-10 w-full" />)}
          </div>
        )
      ) : (
        <div className="space-y-4">
          {/* Header summary */}
          <div className="rounded-2xl border border-line bg-subtle/60 px-4 py-3.5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <p className="tnum text-amount font-bold tracking-tight text-ink">{amountText(detail.amountCents)}</p>
              <p className="text-body text-ink-soft">{fmtDate(detail.date)} · {METHOD_LABEL[detail.splitMethod] ?? detail.splitMethod}</p>
            </div>
            <p className="text-body text-ink-soft">
              Paid by{" "}
              <Link href={`/people/${detail.payerId}`} className="font-semibold text-ink hover:text-accent-dark hover:underline">
                {detail.shares.find((s) => s.userId === detail.payerId)?.displayName
                  ?? (detail.payerId === meId ? "you" : "a member")}
              </Link>
            </p>
            <YourPosition detail={detail} meId={meId} amountText={amountText} />
          </div>

          {/* Split breakdown */}
          <div>
            <SectionLabel className="mb-1.5">Split breakdown</SectionLabel>
            <ul className="divide-y divide-line rounded-xl border border-line">
              {detail.shares.map((s) => (
                <li key={s.userId} className="flex min-h-10 items-center gap-2.5 px-3 py-2 text-body">
                  <Link href={`/people/${s.userId}`} aria-label={`Open ${s.displayName}'s profile`}>
                    <Avatar name={s.displayName} size="sm" />
                  </Link>
                  <span className="min-w-0 flex-1 truncate">
                    <Link href={`/people/${s.userId}`} className="hover:text-accent-dark hover:underline">
                      {s.displayName}{s.userId === meId ? " (you)" : ""}
                    </Link>
                  </span>
                  <span className="tnum font-semibold text-ink">{amountText(s.shareCents)}</span>
                </li>
              ))}
            </ul>
          </div>

          {/* Itemized lines: who had each item, and how tax and tip reach the total. */}
          {detail.items.length > 0 && (
            <div>
              <SectionLabel className="mb-1.5">Items</SectionLabel>
              <ul className="divide-y divide-line rounded-xl border border-line">
                {detail.items.map((i) => (
                  <li key={i.id} className="flex min-h-10 items-center justify-between gap-2 px-3 py-1.5 text-body">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{i.name}</span>
                      <span className="block text-meta text-ink-faint">{itemOwners(i.participantIds)}</span>
                    </span>
                    <span className="tnum font-medium">{amountText(i.amountCents)}</span>
                  </li>
                ))}
              </ul>
              <dl className="mt-1.5 space-y-0.5 px-3 text-body">
                {receiptLines(detail).map(([label, cents]) => (
                  <div key={label} className="flex justify-between gap-2 text-ink-soft">
                    <dt>{label}</dt>
                    <dd className="tnum">{amountText(cents)}</dd>
                  </div>
                ))}
                <div className="flex justify-between gap-2 font-semibold">
                  <dt>Total</dt>
                  <dd className="tnum">{amountText(detail.amountCents)}</dd>
                </div>
              </dl>
            </div>
          )}

          {/* Notes */}
          {detail.notes.trim() && (
            <div>
              <SectionLabel className="mb-1.5">Notes</SectionLabel>
              <p className="whitespace-pre-wrap rounded-xl bg-subtle/60 px-3.5 py-2.5 text-body text-ink-soft">{detail.notes}</p>
            </div>
          )}

          {/* Receipts */}
          {(detail.attachments.length > 0 || focusReceiptId !== null) && (
            <div>
              <SectionLabel className="mb-1.5 flex items-center gap-1.5">
                <Paperclip className="h-3.5 w-3.5" /> Receipts
              </SectionLabel>
              <div className="flex flex-wrap gap-3">
                {detail.attachments.map((a) => (
                  <ReceiptAttachment key={a.id} attachment={a} focused={focusReceiptId === a.id} />
                ))}
              </div>
              {focusReceiptId !== null && !detail.attachments.some((a) => a.id === focusReceiptId) && (
                <p role="status" className="mt-1.5 text-body text-ink-faint">That receipt is not available.</p>
              )}
            </div>
          )}

          {/* Edit history — the full before and after, unlike the feed's one line. */}
          {edits !== null && edits.length > 0 && (
            <div>
              <SectionLabel className="mb-1.5 flex items-center gap-1.5">
                <History className="h-3.5 w-3.5" /> Edit history
              </SectionLabel>
              <ul className="space-y-2.5">
                {edits.map((e) => (
                  <li key={e.id} className="flex items-start gap-2.5">
                    <Link href={`/people/${e.actorId}`} aria-label={`Open ${e.actorName}'s profile`}>
                      <Avatar name={e.actorName} size="sm" />
                    </Link>
                    <div className="min-w-0 flex-1">
                      <p className="text-body">
                        <Link href={`/people/${e.actorId}`} className="font-medium hover:text-accent-dark hover:underline">
                          {e.actorId === meId ? "You" : e.actorName}
                        </Link>{" "}
                        <span className="text-meta text-ink-faint">{fmtTime(e.createdAt)}</span>
                      </p>
                      <ul className="mt-0.5 space-y-0.5">
                        {e.changes.map((c, i) => (
                          <li key={i} className="break-words text-body text-ink-soft">{describeChange(c)}</li>
                        ))}
                      </ul>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Comments */}
          <div>
            <SectionLabel className="mb-1.5 flex items-center gap-1.5">
              <MessageSquare className="h-3.5 w-3.5" /> Comments
            </SectionLabel>
            {focusCommentId !== null && comments !== null && !comments.some((c) => c.id === focusCommentId) && (
              <p role="status" className="mb-1.5 text-body text-ink-faint">That comment is not available.</p>
            )}
            {comments === null ? (
              commentsError ? (
                <div role="alert" className="flex flex-wrap items-center gap-2 text-body text-danger">
                  <p>Comments could not load.</p>
                  <Button type="button" size="sm" variant="secondary" onClick={reloadComments}>Try again</Button>
                </div>
              ) : (
                <div className="skeleton h-8 w-2/3" />
              )
            ) : comments.length === 0 ? (
              <p className="text-body text-ink-faint">No comments yet. Start the discussion.</p>
            ) : (
              <ul className="space-y-2.5">
                {comments.map((c) => (
                  <li
                    key={c.id}
                    id={`expense-comment-${c.id}`}
                    className={`flex items-start gap-2.5 rounded-lg ${focusCommentId === c.id ? "bg-accent-soft ring-2 ring-accent" : ""}`}
                  >
                    <Link href={`/people/${c.authorId}`} aria-label={`Open ${c.authorName}'s profile`}>
                      <Avatar name={c.authorName} size="sm" />
                    </Link>
                    <div className="min-w-0 flex-1">
                      <p className="text-body">
                        <Link href={`/people/${c.authorId}`} className="font-medium hover:text-accent-dark hover:underline">
                          {c.authorId === meId ? "You" : c.authorName}
                        </Link>{" "}
                        <span className="text-meta text-ink-faint">{fmtTime(c.createdAt)}</span>
                      </p>
                      <p className="whitespace-pre-wrap break-words text-body text-ink-soft">{c.body}</p>
                    </div>
                  </li>
                ))}
                <div ref={commentsEnd} />
              </ul>
            )}
            <form onSubmit={sendComment} className="mt-3 flex items-center gap-2">
              <Input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Add a comment…"
                aria-label="Add a comment"
                maxLength={2000}
              />
              <button
                type="submit"
                disabled={!draft.trim() || sending}
                aria-label="Post comment"
                className="flex h-[var(--control-h)] w-[var(--control-h)] shrink-0 items-center justify-center rounded-full bg-accent text-on-accent shadow-card transition-colors hover:bg-accent-dark disabled:opacity-40"
              >
                <SendHorizonal className="h-4.5 w-4.5" />
              </button>
            </form>
            {sendFailure && !sending && (
              <div className="mt-2">
                <ActionError title="Comment not posted. Your text is kept." message={sendFailure.message} onRetry={() => void sendComment()} />
              </div>
            )}
          </div>

        </div>
      )}
    </Modal>
  );
}
