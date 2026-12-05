"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Check, ImagePlus, Link2, SendHorizonal, Sparkles, X } from "lucide-react";
import { api, apiCached, ApiClientError, amountInputToCents, CURRENCIES, useApiData } from "@/lib/client";
import {
  STALE_PREVIEW_MESSAGE,
  buildDraftPreview,
  draftContentEquals,
  type AiDraftInput,
  type AiDraftItem,
  type AiDraftPreview,
} from "@/lib/ai-expense-draft";
import { DraftSaveCoordinator } from "@/lib/ai-draft-save";
import { ActionError, Button, Card, Chip, IconButton, Input, LoadError, Money, Select, toast } from "./ui";

interface AiMember {
  id: number;
  displayName: string;
  username: string;
}

interface AiCategory {
  id: number;
  name: string;
  icon: string | null;
}

interface AiAttachment {
  id: number;
  filename: string;
  mime: string;
  sizeBytes: number;
}

interface AiMessage {
  id: number;
  role: "user" | "assistant";
  body: string;
  status: "complete" | "error";
  createdAt: string;
  attachments: AiAttachment[];
  links: { kind: string; label: string; href: string; recordId: number | null }[];
}

interface AiDraftPayload {
  id: number;
  state: "draft" | "confirmed" | "cancelled";
  fields: AiDraftInput | null;
  preview: AiDraftPreview | null;
  revision: string;
  confirmedExpenseId: number | null;
  createdAt: string;
  updatedAt: string;
}

interface AiChatData {
  group: { id: number; name: string; currency: string };
  members: AiMember[];
  categories: AiCategory[];
  conversation: { id: number } | null;
  messages: AiMessage[];
  activeDraft: AiDraftPayload | null;
  hasMore: boolean;
}

interface PickedFile {
  key: string;
  file: File;
  previewUrl: string;
}

const MAX_FILES = 2;
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const ZERO_DECIMAL = new Set(["JPY", "KRW"]);

function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function unitsText(cents: number, currency: string): string {
  return (cents / 100).toFixed(ZERO_DECIMAL.has(currency) ? 0 : 2);
}

function timeText(value: string): string {
  return new Date(value).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function shareName(members: AiMember[], userId: number): string {
  return members.find((member) => member.id === userId)?.displayName ?? `Member ${userId}`;
}

function defaultItem(participants: AiDraftInput["participants"]): AiDraftItem {
  return { name: "Item", amountCents: 0, participantIds: participants.map((participant) => participant.userId) };
}

function draftFromResponse(draft: AiDraftPayload | null): AiDraftInput | null {
  return draft?.fields ?? null;
}

function draftServerKey(draft: AiDraftPayload | null): string {
  return draft ? `${draft.id}:${draft.updatedAt}` : "none";
}

function itemParticipants(draft: AiDraftInput): number[] {
  return [...new Set((draft.items ?? []).flatMap((item) => item.participantIds))];
}

export function AiExpenseChatPane({
  groupId,
  groupName,
  onBack,
}: {
  groupId: number;
  groupName: string;
  onBack?: () => void;
}) {
  const path = `/api/groups/${groupId}/ai-chat`;
  const { data, error, reloadFresh } = useApiData<AiChatData>(path, 0, { sync: false });
  const [messages, setMessages] = useState<AiMessage[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [activeDraft, setActiveDraft] = useState<AiDraftPayload | null>(null);
  const [fields, setFields] = useState<AiDraftInput | null>(null);
  const [preview, setPreview] = useState<AiDraftPreview | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [amountDrafts, setAmountDrafts] = useState<Record<string, string>>({});
  const [text, setText] = useState("");
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [sending, setSending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draftSaver] = useState(() => new DraftSaveCoordinator<AiDraftInput, AiDraftPayload>({
    save: async ({ draftId, revision, fields: next }) => {
      const response = await api<{ activeDraft: AiDraftPayload }>(`/api/groups/${groupId}/ai-chat/draft`, {
        method: "PATCH",
        body: { draftId, draft: next, expectedRevision: revision },
      });
      return response.activeDraft;
    },
    idOf: (payload) => payload.id,
    revisionOf: (payload) => payload.revision,
    fieldsOf: (payload) => payload.fields,
    equals: draftContentEquals,
    isConflict: (error) => error instanceof ApiClientError && error.status === 409,
    onConflict: async () => {
      setDraftError(null);
      setConfirmError(null);
      setNotice(STALE_PREVIEW_MESSAGE);
      await reloadFresh();
    },
    onError: (error) => {
      setDraftError(error instanceof ApiClientError ? error.message : "Could not save these changes yet.");
    },
    onSaved: (payload) => {
      setActiveDraft(payload);
      setPreview(payload.preview);
      setDraftError(null);
    },
  }));
  const lastData = useRef<AiChatData | null>(null);
  const appliedDraftKey = useRef<string | null>(null);
  const confirmIds = useRef(new Map<string, string>());
  const fileInput = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const filesRef = useRef<PickedFile[]>([]);
  const skipAutoScroll = useRef(false);
  const scrollAnchor = useRef<number | null>(null);

  const members = data?.members ?? [];

  useLayoutEffect(() => {
    if (!data || lastData.current === data) return;
    lastData.current = data;
    setMessages(data.messages);
    setHasMore(data.hasMore);
  }, [data]);

  useLayoutEffect(() => {
    if (!data) return;
    const key = draftServerKey(data.activeDraft);
    if (key === appliedDraftKey.current) return;
    appliedDraftKey.current = key;
    draftSaver.setCurrent(data.activeDraft);
    setActiveDraft(data.activeDraft);
    setFields(draftFromResponse(data.activeDraft));
    setPreview(data.activeDraft?.preview ?? null);
    setDraftError(null);
    setConfirmError(null);
    setAmountDrafts({});
  }, [data, draftSaver]);

  useEffect(() => {
    if (messages === null) return;
    if (skipAutoScroll.current) {
      skipAutoScroll.current = false;
      return;
    }
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [messages]);

  useLayoutEffect(() => {
    if (scrollAnchor.current === null) return;
    const element = scroller.current;
    if (!element) return;
    element.scrollTop += element.scrollHeight - scrollAnchor.current;
    scrollAnchor.current = null;
  }, [messages]);

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  useEffect(() => {
    return () => {
      for (const picked of filesRef.current) URL.revokeObjectURL(picked.previewUrl);
    };
  }, []);

  function amountValue(key: string, cents: number, currency: string): string {
    return amountDrafts[key] ?? unitsText(cents, currency);
  }

  function changeAmount(key: string, raw: string, apply: (cents: number) => void) {
    setAmountDrafts((current) => ({ ...current, [key]: raw }));
    const cents = amountInputToCents(raw);
    if (cents !== null) apply(cents);
  }

  function nonNegativeAmountToCents(raw: string): number | null {
    const trimmed = raw.trim();
    if (trimmed === "" || /^[0.,]+$/.test(trimmed)) return 0;
    return amountInputToCents(trimmed);
  }

  function changeNonNegativeAmount(key: string, raw: string, apply: (cents: number) => void) {
    setAmountDrafts((current) => ({ ...current, [key]: raw }));
    const cents = nonNegativeAmountToCents(raw);
    if (cents !== null) apply(cents);
  }

  function commitAmount(key: string) {
    setAmountDrafts((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  function applyDraft(draft: AiDraftPayload | null) {
    draftSaver.setCurrent(draft);
    setActiveDraft(draft);
    const next = draftFromResponse(draft);
    setFields(next);
    setPreview(draft?.preview ?? null);
    setDraftError(null);
    setConfirmError(null);
    setAmountDrafts({});
  }

  function recompute(next: AiDraftInput) {
    try {
      setPreview(buildDraftPreview(next));
      setDraftError(null);
    } catch (err) {
      setPreview(null);
      setDraftError(err instanceof Error ? err.message : "These values do not add up yet.");
    }
  }

  function editDraft(patch: Partial<AiDraftInput>): AiDraftInput | null {
    if (!fields) return null;
    let next: AiDraftInput = { ...fields, ...patch };
    if (next.splitMethod === "itemized") {
      const items = next.items ?? [];
      const total = items.reduce((sum, item) => sum + item.amountCents, 0) +
        (next.itemizedTaxCents ?? 0) + (next.itemizedTipCents ?? 0);
      next = { ...next, amountCents: total, participants: itemParticipants(next).map((userId) => ({ userId })) };
    }
    setConfirmError(null);
    setFields(next);
    recompute(next);
    return next;
  }

  function persistIfValid(next: AiDraftInput | null) {
    if (!next) return;
    try {
      buildDraftPreview(next);
    } catch {
      return;
    }
    void persistDraft(next);
  }

  function persistDraft(next: AiDraftInput | null): Promise<AiDraftPayload | null> {
    return draftSaver.save(next);
  }

  function pickFiles(list: FileList | null) {
    if (!list) return;
    const next = [...files];
    for (const file of Array.from(list)) {
      if (next.length >= MAX_FILES) break;
      if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(file.type)) {
        setSendError("Receipt images must be JPEG, PNG, WebP, or GIF.");
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        setSendError("Each receipt image must be 3 MB or smaller.");
        continue;
      }
      next.push({ key: newId(), file, previewUrl: URL.createObjectURL(file) });
    }
    setFiles(next);
    if (fileInput.current) fileInput.current.value = "";
  }

  function removeFile(key: string) {
    setFiles((current) => {
      const removed = current.find((picked) => picked.key === key);
      if (removed) URL.revokeObjectURL(removed.previewUrl);
      return current.filter((picked) => picked.key !== key);
    });
  }

  async function send(event?: React.FormEvent) {
    event?.preventDefault();
    const body = text.trim();
    if (sending || (!body && files.length === 0)) return;
    setSending(true);
    setSendError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.append("body", body);
      for (const picked of files) form.append("files", picked.file, picked.file.name);
      const response = await api<{ messages: AiMessage[]; activeDraft: AiDraftPayload | null; error?: string; hasMore: boolean }>(
        `/api/groups/${groupId}/ai-chat/messages`,
        { form }
      );
      setMessages(response.messages);
      setHasMore(response.hasMore);
      applyDraft(response.activeDraft);
      setText("");
      for (const picked of files) URL.revokeObjectURL(picked.previewUrl);
      setFiles([]);
      if (response.error) setNotice(response.error);
    } catch (err) {
      setSendError(err instanceof ApiClientError ? err.message : null);
    } finally {
      setSending(false);
    }
  }

  async function loadEarlier() {
    const oldest = messages?.[0]?.id;
    if (!oldest || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      scrollAnchor.current = scroller.current?.scrollHeight ?? null;
      skipAutoScroll.current = true;
      const older = await api<{ messages: AiMessage[]; hasMore: boolean }>(
        `/api/groups/${groupId}/ai-chat?before=${oldest}`
      );
      setMessages((current) => {
        const existing = new Set((current ?? []).map((message) => message.id));
        return [...older.messages.filter((message) => !existing.has(message.id)), ...(current ?? [])];
      });
      setHasMore(older.hasMore);
    } catch (err) {
      skipAutoScroll.current = false;
      scrollAnchor.current = null;
      setNotice(err instanceof ApiClientError ? err.message : "Could not load earlier messages.");
    } finally {
      setLoadingEarlier(false);
    }
  }

  async function cancelPreview() {
    if (!activeDraft) return;
    try {
      await api(`/api/groups/${groupId}/ai-chat/draft/cancel`, { body: { draftId: activeDraft.id } });
      applyDraft(null);
      setNotice("Preview cancelled. Nothing was recorded.");
      await reloadFresh();
    } catch (err) {
      setDraftError(err instanceof ApiClientError ? err.message : "Could not cancel this preview.");
    }
  }

  function requestIdFor(draftId: number, revision: string): string {
    const key = `${draftId}:${revision}`;
    const existing = confirmIds.current.get(key);
    if (existing) return existing;
    const created = newId();
    confirmIds.current.set(key, created);
    return created;
  }

  async function confirmPreview() {
    if (!activeDraft || !fields || !preview || confirming) return;
    setConfirming(true);
    setConfirmError(null);
    try {
      const saved = await draftSaver.save(fields);
      if (!saved) return;
      const response = await api<{ ok: true; expenseId: number | null; idempotent: boolean }>(
        `/api/groups/${groupId}/ai-chat/draft/confirm`,
        {
          body: {
            draftId: saved.id,
            confirmRequestId: requestIdFor(saved.id, saved.revision),
            revision: saved.revision,
          },
        }
      );
      applyDraft(null);
      toast(response.idempotent ? "That expense was already recorded." : "Expense recorded.", {
        tone: "success",
        action: { label: "Open group", href: `/groups/${groupId}` },
      });
      await refreshMessages();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        setConfirmError(null);
        setNotice(STALE_PREVIEW_MESSAGE);
        await reloadFresh();
      } else {
        setConfirmError(err instanceof ApiClientError ? err.message : "Could not record this expense.");
      }
    } finally {
      setConfirming(false);
    }
  }

  async function refreshMessages() {
    try {
      const fresh = await apiCached<AiChatData>(path, true);
      setMessages(fresh.messages);
    } catch {}
  }

  const shareRows = useMemo(
    () => (preview ? [...preview.computedShares].sort((a, b) => b.shareCents - a.shareCents) : []),
    [preview]
  );

  function toggleParticipant(userId: number) {
    if (!fields) return;
    const present = fields.participants.some((participant) => participant.userId === userId);
    if (present) {
      if (fields.participants.length <= 1) return;
      persistIfValid(editDraft({ participants: fields.participants.filter((participant) => participant.userId !== userId) }));
    } else {
      persistIfValid(editDraft({ participants: [...fields.participants, { userId }] }));
    }
  }

  function setParticipantValue(userId: number, raw: string) {
    if (!fields) return;
    const numeric = raw.trim() === "" ? undefined : Number(raw);
    editDraft({
      participants: fields.participants.map((participant) =>
        participant.userId === userId
          ? numeric === undefined || !Number.isFinite(numeric)
            ? { userId }
            : { userId, value: numeric }
          : participant
      ),
    });
  }

  function toggleItemParticipant(index: number, userId: number) {
    if (!fields || !fields.items) return;
    const items = fields.items.map((item, position) => {
      if (position !== index) return item;
      const has = item.participantIds.includes(userId);
      const participantIds = has ? item.participantIds.filter((id) => id !== userId) : [...item.participantIds, userId];
      return { ...item, participantIds: participantIds.length ? participantIds : [userId] };
    });
    persistIfValid(editDraft({ items }));
  }

  if (!data) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <Header groupName={groupName} onBack={onBack} />
        {error ? (
          <LoadError what="AI chat" message={error} onRetry={reloadFresh} />
        ) : (
          <div className="space-y-3 p-4" role="status">
            <span className="sr-only">Loading AI chat…</span>
            {[...Array(4)].map((_, index) => <div key={index} className="skeleton h-12 w-full" />)}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Header groupName={groupName} onBack={onBack} />
      <div ref={scroller} className="min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-3 py-3 sm:px-4">
        {hasMore && (
          <div className="flex justify-center">
            <Button type="button" size="sm" variant="secondary" busy={loadingEarlier} onClick={() => void loadEarlier()}>
              Load earlier messages
            </Button>
          </div>
        )}
        {messages === null ? (
          <div className="space-y-3" role="status">
            <span className="sr-only">Loading messages…</span>
            {[...Array(3)].map((_, index) => <div key={index} className="skeleton h-10 w-2/3" />)}
          </div>
        ) : messages.length === 0 ? (
          <div className="px-2 py-8 text-center">
            <Sparkles className="mx-auto h-6 w-6 text-accent" aria-hidden />
            <p className="mt-2 text-row font-medium">Describe an expense or attach a receipt</p>
            <p className="mt-1 text-body text-ink-faint">
              Try &ldquo;Dinner was $62.40, Ada paid, split between the four of us&rdquo; and review the preview before anything is recorded.
            </p>
            <p className="mt-1 text-body text-ink-faint">
              You can also ask why you owe someone in this group.
            </p>
          </div>
        ) : (
          messages.map((message) => (
            <div key={message.id} className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}>
              <div className={`max-w-[85%] min-w-0 ${message.role === "user" ? "text-right" : ""}`}>
                <div
                  className={`inline-block max-w-full whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2 text-left text-row ${
                    message.role === "user"
                      ? "rounded-br-md bg-accent text-on-accent"
                      : message.status === "error"
                        ? "rounded-bl-md border border-line bg-danger-soft text-danger"
                        : "rounded-bl-md bg-subtle text-ink"
                  }`}
                >
                  {message.body}
                </div>
                {message.attachments.length > 0 && (
                  <div className={`mt-1 flex flex-wrap gap-1.5 ${message.role === "user" ? "justify-end" : ""}`}>
                    {message.attachments.map((attachment) => (
                      <a
                        key={attachment.id}
                        href={`/api/groups/${groupId}/ai-chat/attachments/${attachment.id}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="block overflow-hidden rounded-lg border border-line"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={`/api/groups/${groupId}/ai-chat/attachments/${attachment.id}`}
                          alt={attachment.filename}
                          className="h-16 w-16 object-cover"
                        />
                      </a>
                    ))}
                  </div>
                )}
                {(message.links ?? []).length > 0 && (
                  <div className={`mt-1 flex flex-wrap gap-1.5 ${message.role === "user" ? "justify-end" : ""}`}>
                    {(message.links ?? [])
                      .filter((link) => link.href.startsWith(`/groups/${groupId}`))
                      .map((link) => (
                        <Link
                          key={`${link.kind}:${link.href}:${link.label}`}
                          href={link.href}
                          className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-line bg-card px-2.5 py-1 text-meta text-ink-soft transition-colors hover:bg-subtle hover:text-ink"
                        >
                          <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                          <span className="truncate">{link.label}</span>
                        </Link>
                      ))}
                  </div>
                )}
                <p className="mt-0.5 text-meta text-ink-faint">{timeText(message.createdAt)}</p>
              </div>
            </div>
          ))
        )}
      </div>

      {activeDraft && fields && (
        <div className="border-t border-line px-3 py-2 sm:px-4">
          <Card className="max-h-[52vh] overflow-y-auto p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="text-section font-semibold">Expense preview</p>
              <Chip tone="accent">Not recorded yet</Chip>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="block min-w-0">
                <span className="mb-1 block text-body font-medium text-ink-soft">Title</span>
                <Input
                  value={fields.title}
                  maxLength={120}
                  onChange={(event) => editDraft({ title: event.target.value })}
                  onBlur={() => void persistDraft(fields)}
                />
              </label>
              <label className="block min-w-0">
                <span className="mb-1 block text-body font-medium text-ink-soft">Amount</span>
                <Input
                  value={amountValue("total", fields.amountCents, fields.currency)}
                  inputMode="decimal"
                  readOnly={fields.splitMethod === "itemized"}
                  onChange={(event) =>
                    changeAmount("total", event.target.value, (cents) => {
                      if (fields.splitMethod !== "itemized") editDraft({ amountCents: cents });
                    })
                  }
                  onBlur={() => {
                    commitAmount("total");
                    void persistDraft(fields);
                  }}
                />
              </label>
              <label className="block min-w-0">
                <span className="mb-1 block text-body font-medium text-ink-soft">Currency</span>
                <Select
                  value={fields.currency}
                  onChange={(event) => {
                    setAmountDrafts({});
                    editDraft({ currency: event.target.value });
                  }}
                  onBlur={() => void persistDraft(fields)}
                >
                  {CURRENCIES.map((currency) => <option key={currency} value={currency}>{currency}</option>)}
                </Select>
              </label>
              <label className="block min-w-0">
                <span className="mb-1 block text-body font-medium text-ink-soft">Date</span>
                <Input
                  type="date"
                  value={fields.date}
                  onChange={(event) => editDraft({ date: event.target.value })}
                  onBlur={() => void persistDraft(fields)}
                />
              </label>
              <label className="block min-w-0">
                <span className="mb-1 block text-body font-medium text-ink-soft">Paid by</span>
                <Select
                  value={String(fields.payerId)}
                  onChange={(event) => editDraft({ payerId: Number(event.target.value) })}
                  onBlur={() => void persistDraft(fields)}
                >
                  {members.map((member) => <option key={member.id} value={member.id}>{member.displayName}</option>)}
                </Select>
              </label>
              <label className="block min-w-0">
                <span className="mb-1 block text-body font-medium text-ink-soft">Split</span>
                <Select
                  value={fields.splitMethod}
                  onChange={(event) => {
                    const splitMethod = event.target.value as AiDraftInput["splitMethod"];
                    editDraft({
                      splitMethod,
                      participants: fields.participants.map((participant) => ({ userId: participant.userId })),
                      ...(splitMethod === "itemized"
                        ? { items: fields.items?.length ? fields.items : [defaultItem(fields.participants)] }
                        : {}),
                    });
                  }}
                  onBlur={() => void persistDraft(fields)}
                >
                  <option value="equal">Equally</option>
                  <option value="exact">Exact amounts</option>
                  <option value="percentage">Percentages</option>
                  <option value="shares">Shares</option>
                  <option value="itemized">By item</option>
                </Select>
              </label>
              <label className="block min-w-0 sm:col-span-2">
                <span className="mb-1 block text-body font-medium text-ink-soft">Category</span>
                <Select
                  value={fields.categoryId === null ? "" : String(fields.categoryId)}
                  onChange={(event) => editDraft({ categoryId: event.target.value ? Number(event.target.value) : null })}
                  onBlur={() => void persistDraft(fields)}
                >
                  <option value="">No category</option>
                  {(data.categories ?? []).map((category) => (
                    <option key={category.id} value={category.id}>{category.name}</option>
                  ))}
                </Select>
              </label>
            </div>

            {fields.splitMethod !== "itemized" ? (
              <div className="mt-3">
                <p className="mb-1 text-body font-medium text-ink-soft">Participants</p>
                <div className="space-y-1.5">
                  {members.map((member) => {
                    const participant = fields.participants.find((row) => row.userId === member.id);
                    return (
                      <div key={member.id} className="flex min-w-0 items-center gap-2">
                        <label className="flex min-w-0 flex-1 items-center gap-2 py-1">
                          <input
                            type="checkbox"
                            checked={!!participant}
                            onChange={() => toggleParticipant(member.id)}
                            className="h-4 w-4 shrink-0 accent-[var(--color-accent)]"
                          />
                          <span className="truncate text-row">{member.displayName}</span>
                        </label>
                        {participant && fields.splitMethod === "exact" && (
                          <Input
                            aria-label={`Exact amount for ${member.displayName}`}
                            inputMode="decimal"
                            className="w-24 shrink-0"
                            value={amountValue(`p${member.id}`, participant.value ?? 0, fields.currency)}
                            onChange={(event) =>
                              changeNonNegativeAmount(`p${member.id}`, event.target.value, (cents) =>
                                setParticipantValue(member.id, String(cents))
                              )
                            }
                            onBlur={() => {
                              commitAmount(`p${member.id}`);
                              void persistDraft(fields);
                            }}
                          />
                        )}
                        {participant && (fields.splitMethod === "percentage" || fields.splitMethod === "shares") && (
                          <Input
                            aria-label={`${fields.splitMethod === "percentage" ? "Percentage" : "Shares"} for ${member.displayName}`}
                            inputMode="decimal"
                            className="w-20 shrink-0"
                            value={participant.value === undefined ? "" : String(participant.value)}
                            onChange={(event) => setParticipantValue(member.id, event.target.value)}
                            onBlur={() => void persistDraft(fields)}
                          />
                        )}
                        {participant && preview && (
                          <span className="w-20 shrink-0 text-right text-body text-ink-faint">
                            <Money
                              cents={preview.computedShares.find((share) => share.userId === member.id)?.shareCents ?? 0}
                              currency={fields.currency}
                            />
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="mt-3 space-y-2">
                <p className="text-body font-medium text-ink-soft">Items</p>
                {(fields.items ?? []).map((item, index) => (
                  <div key={index} className="rounded-lg border border-line p-2">
                    <div className="grid grid-cols-[minmax(0,1fr)_6.5rem_auto] items-center gap-2">
                      <Input
                        aria-label={`Item ${index + 1} name`}
                        value={item.name}
                        className="min-w-0"
                        onChange={(event) =>
                          editDraft({
                            items: (fields.items ?? []).map((row, position) =>
                              position === index ? { ...row, name: event.target.value } : row
                            ),
                          })
                        }
                        onBlur={() => void persistDraft(fields)}
                      />
                      <Input
                        aria-label={`Item ${index + 1} amount`}
                        inputMode="decimal"
                        className="w-24 shrink-0"
                        value={amountValue(`i${index}`, item.amountCents, fields.currency)}
                        onChange={(event) =>
                          changeNonNegativeAmount(`i${index}`, event.target.value, (cents) =>
                            editDraft({
                              items: (fields.items ?? []).map((row, position) =>
                                position === index ? { ...row, amountCents: cents } : row
                              ),
                            })
                          )
                        }
                        onBlur={() => {
                          commitAmount(`i${index}`);
                          void persistDraft(fields);
                        }}
                      />
                      <IconButton
                        size="sm"
                        label={`Remove item ${index + 1}`}
                        variant="danger"
                        onClick={() => persistIfValid(editDraft({ items: (fields.items ?? []).filter((_, position) => position !== index) }))}
                      >
                        <X className="h-4 w-4" />
                      </IconButton>
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {members.map((member) => (
                        <button
                          key={member.id}
                          type="button"
                          onClick={() => toggleItemParticipant(index, member.id)}
                          className={`min-h-[var(--control-h-sm)] rounded-full border px-2.5 text-body ${
                            item.participantIds.includes(member.id)
                              ? "border-accent bg-accent-soft text-accent-dark"
                              : "border-line text-ink-soft hover:bg-subtle"
                          }`}
                        >
                          {member.displayName}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => persistIfValid(editDraft({ items: [...(fields.items ?? []), defaultItem(fields.participants)] }))}
                  >
                    Add item
                  </Button>
                  <label className="flex items-center gap-1.5 text-body text-ink-soft">
                    Tax
                    <Input
                      aria-label="Tax"
                      inputMode="decimal"
                      className="w-24"
                      value={amountValue("tax", fields.itemizedTaxCents ?? 0, fields.currency)}
                      onChange={(event) =>
                        changeNonNegativeAmount("tax", event.target.value, (cents) => editDraft({ itemizedTaxCents: cents }))
                      }
                      onBlur={() => {
                        commitAmount("tax");
                        void persistDraft(fields);
                      }}
                    />
                  </label>
                  <label className="flex items-center gap-1.5 text-body text-ink-soft">
                    Tip
                    <Input
                      aria-label="Tip"
                      inputMode="decimal"
                      className="w-24"
                      value={amountValue("tip", fields.itemizedTipCents ?? 0, fields.currency)}
                      onChange={(event) =>
                        changeNonNegativeAmount("tip", event.target.value, (cents) => editDraft({ itemizedTipCents: cents }))
                      }
                      onBlur={() => {
                        commitAmount("tip");
                        void persistDraft(fields);
                      }}
                    />
                  </label>
                </div>
              </div>
            )}

            <div className="mt-3 rounded-lg bg-subtle p-2.5">
              <p className="mb-1 text-body font-semibold">Shares</p>
              <ul className="space-y-1">
                {shareRows.map((share) => (
                  <li key={share.userId} className="flex items-center justify-between gap-2 text-body">
                    <span className="min-w-0 truncate">{shareName(members, share.userId)}</span>
                    <Money cents={share.shareCents} currency={fields.currency} className="shrink-0 font-medium" />
                  </li>
                ))}
              </ul>
              {preview?.roundingSummary && (
                <p className="mt-1.5 text-meta text-ink-faint">
                  {preview.roundingSummary.note}
                  {" "}
                  Extra: {preview.roundingSummary.recipients
                    .map((recipient) => shareName(members, recipient.userId))
                    .join(", ")}
                  .
                </p>
              )}
            </div>

            {draftError && <div className="mt-2"><ActionError title="Check the preview." message={draftError} onRetry={() => void persistDraft(fields)} /></div>}
            {confirmError && (
              <div className="mt-2">
                <ActionError title="Expense not recorded." message={confirmError} onRetry={() => void confirmPreview()} />
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => void cancelPreview()}>Cancel</Button>
              <Button
                type="button"
                busy={confirming}
                disabled={!preview || preview.totalCents <= 0 || !!draftError}
                onClick={() => void confirmPreview()}
              >
                <Check className="h-4 w-4" /> Confirm &amp; record expense
              </Button>
            </div>
          </Card>
        </div>
      )}

      {notice && (
        <div className="px-3 pb-1 sm:px-4">
          <p role="status" className="rounded-lg bg-subtle px-3 py-1.5 text-body text-ink-soft">{notice}</p>
        </div>
      )}
      {sendError && (
        <div className="px-3 pb-1 sm:px-4">
          <ActionError title="Message not sent." message={sendError} onRetry={() => void send()} />
        </div>
      )}

      <form onSubmit={send} className="border-t border-line px-3 py-1.5 sm:px-4">
        {files.length > 0 && (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {files.map((picked) => (
              <span key={picked.key} className="relative inline-flex items-center gap-1.5 rounded-lg border border-line bg-subtle p-1 pr-1.5">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={picked.previewUrl} alt={picked.file.name} className="h-10 w-10 rounded object-cover" />
                <span className="max-w-32 truncate text-meta text-ink-soft">{picked.file.name}</span>
                <IconButton size="sm" label={`Remove ${picked.file.name}`} onClick={() => removeFile(picked.key)}>
                  <X className="h-3.5 w-3.5" />
                </IconButton>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <input
            ref={fileInput}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif"
            multiple
            className="hidden"
            onChange={(event) => pickFiles(event.target.files)}
          />
          <IconButton
            label="Attach receipt image"
            onClick={() => fileInput.current?.click()}
            disabled={files.length >= MAX_FILES || sending}
          >
            <ImagePlus className="h-5 w-5" />
          </IconButton>
          <Input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="Describe the expense or ask about it…"
            aria-label="Message"
            maxLength={4000}
            className="chat-composer-input min-w-0 flex-1"
          />
          <button
            type="submit"
            disabled={sending || (!text.trim() && files.length === 0)}
            aria-label="Send"
            onMouseDown={(event) => event.preventDefault()}
            className="flex h-[var(--control-h)] w-[var(--control-h)] shrink-0 items-center justify-center rounded-lg bg-accent text-on-accent transition-colors hover:bg-accent-dark disabled:opacity-40"
          >
            <SendHorizonal className="h-4.5 w-4.5" />
          </button>
        </div>
      </form>
    </div>
  );
}

function Header({ groupName, onBack }: { groupName: string; onBack?: () => void }) {
  return (
    <div className="flex items-center gap-2 border-b border-line py-1 pl-1 pr-2 lg:pl-3">
      {onBack && (
        <IconButton onClick={onBack} label="Back to all chats" className="lg:hidden">
          <ArrowLeft className="h-5 w-5" />
        </IconButton>
      )}
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent-dark">
        <Sparkles className="h-4 w-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-row font-semibold">AI Chat · {groupName}</p>
        <p className="truncate text-meta text-ink-faint">Private to you · creates new expenses only</p>
      </div>
    </div>
  );
}
