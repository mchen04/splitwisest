"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { MessageSquare, Pin, PinOff, Plus, Search, Sparkles, Users } from "lucide-react";
import { apiCached, useApiData, useMe, useSync } from "@/lib/client";
import { AppShell, requestSyncRefresh } from "@/components/shell";
import { Card, Chip, EmptyState, Avatar, Button, IconButton, Input, Modal } from "@/components/ui";
import { ChatPane } from "@/components/chat";
import { AiAssistantHeader, AiExpenseChatPane } from "@/components/ai-expense-chat";
import { parseChatQuery } from "@/components/deep-links";

interface Conversation {
  kind: "group" | "dm";
  id: number;
  name: string;
  subtitle: string;
  lastBody: string | null;
  lastAt: string | null;
  lastSender: string | null;
  lastId: number;
  unread: boolean;
}

interface AiChat {
  groupId: number;
  groupName: string;
  title: string;
  lastBody: string | null;
  lastAt: string | null;
  hasDraft: boolean;
}

const PIN_KEY = "splitwisest-pinned-chats";

function convKey(c: Pick<Conversation, "kind" | "id">) {
  return `${c.kind}:${c.id}`;
}

function loadPins(): string[] {
  try {
    const raw = localStorage.getItem(PIN_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

// Compact timestamp for conversation rows: time today, month+day otherwise.
function fmtRowTime(d: string): string {
  const date = new Date(d);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function ChatPageInner() {
  const me = useMe();
  const router = useRouter();
  const params = useSearchParams();
  const { data, error, reload } = useApiData<{ conversations: Conversation[]; aiChats: AiChat[] }>(
    "/api/conversations", 0, { sync: false }
  );
  const conversations = data?.conversations ?? null;
  const aiChats = data?.aiChats ?? null;
  const [query, setQuery] = useState("");
  const [pins, setPins] = useState<string[]>([]);
  const [locallyRead, setLocallyRead] = useState<string[]>([]);
  const [refreshKey, setRefreshKey] = useState(0);
  const [newOpen, setNewOpen] = useState(false);
  const [newQuery, setNewQuery] = useState("");
  const [pendingSelection, setPendingSelection] = useState<{ key: string; from: string } | null>(null);

  const paramString = params.toString();
  const groupId = Number(params.get("g"));
  const dmId = Number(params.get("dm"));
  const rawAiId = Number(params.get("ai"));
  const aiId = Number.isInteger(rawAiId) && rawAiId > 0 ? rawAiId : null;
  const chatMessageId = parseChatQuery(new URLSearchParams(params.toString())).messageId;
  const aiChat = aiId === null ? null : aiChats?.find((chat) => chat.groupId === aiId) ?? null;
  const urlKey =
    aiId !== null ? `ai:${aiId}` :
    Number.isInteger(groupId) && groupId > 0 ? `group:${groupId}` :
    Number.isInteger(dmId) && dmId > 0 ? `dm:${dmId}` : null;
  const selectedKey =
    (pendingSelection && pendingSelection.from === paramString ? pendingSelection.key : null) ?? urlKey;

  function load() {
    reload();
  }

  function markLocallyRead(key: string) {
    setLocallyRead((prev) => (prev.includes(key) ? prev : [...prev, key]));
  }

  function handleMarkedRead() {
    if (selectedKey) markLocallyRead(selectedKey);
    load();
    requestSyncRefresh();
  }

  useEffect(() => {
    // Load per-device pinned chats.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPins(loadPins());
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingSelection(null);
  }, [paramString]);
  useSync((c, prev) => {
    if (c.messageCursor === prev.messageCursor) return;
    setLocallyRead([]);
    load();
    setRefreshKey((k) => k + 1);
  });

  function togglePin(c: Conversation) {
    setPins((prev) => {
      const key = convKey(c);
      const next = prev.includes(key) ? prev.filter((p) => p !== key) : [...prev, key];
      try {
        localStorage.setItem(PIN_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  }

  const selected = useMemo(
    () => conversations?.find((c) => convKey(c) === selectedKey) ?? null,
    [conversations, selectedKey]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = (conversations ?? []).filter(
      (c) => !q || c.name.toLowerCase().includes(q) || c.subtitle.toLowerCase().includes(q)
    );
    const pinRank = (c: Conversation) => {
      const i = pins.indexOf(convKey(c));
      return i === -1 ? Number.MAX_SAFE_INTEGER : i;
    };
    return [...rows].sort((a, b) => {
      const pa = pinRank(a);
      const pb = pinRank(b);
      if (pa !== pb) return pa - pb;
      return b.lastId - a.lastId || a.name.localeCompare(b.name);
    });
  }, [conversations, query, pins]);

  const newRows = useMemo(() => {
    const q = newQuery.trim().toLowerCase();
    const matches = (name: string, subtitle = "") =>
      !q || name.toLowerCase().includes(q) || subtitle.toLowerCase().includes(q);
    return {
      friends: (conversations ?? []).filter((c) => c.kind === "dm" && matches(c.name, c.subtitle)),
      groups: (conversations ?? []).filter((c) => c.kind === "group" && matches(c.name, c.subtitle)),
      assistants: (aiChats ?? []).filter((chat) => matches(`${chat.groupName} Assistant`, chat.title)),
    };
  }, [conversations, aiChats, newQuery]);

  function closeNew() {
    setNewOpen(false);
    setNewQuery("");
  }

  function openNewChat(href: string) {
    closeNew();
    setPendingSelection(null);
    router.push(href, { scroll: false });
  }

  function open(c: Conversation) {
    const key = convKey(c);
    markLocallyRead(key);
    if (key !== urlKey) setPendingSelection({ key, from: paramString });
    const endpoint = c.kind === "group" ? `/api/groups/${c.id}/messages` : `/api/dm/${c.id}/messages`;
    void apiCached(endpoint).catch(() => {});
    // push (not replace) so hardware/browser back returns to the chat list
    router.push(c.kind === "group" ? `/chat?g=${c.id}` : `/chat?dm=${c.id}`, { scroll: false });
  }

  const listPane = (
    <div className={`flex min-h-0 flex-1 flex-col lg:w-80 lg:flex-none lg:shrink-0 lg:border-r lg:border-line ${selectedKey ? "hidden lg:flex" : "flex"}`}>
      <div className="shrink-0 border-b border-line p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-faint" aria-hidden />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search chats"
            aria-label="Search chats"
            className="!border-transparent !bg-subtle/60 pl-9 focus:!border-accent focus:!bg-card"
          />
        </div>
      </div>
      {aiChats && aiChats.length > 0 && (
        <section aria-label="AI Chat" className="shrink-0 border-b border-line">
          <ul>
            {aiChats.map((chat) => {
              const active = `ai:${chat.groupId}` === selectedKey;
              return (
                <li key={chat.groupId}>
                  <button
                    onClick={() => {
                      setPendingSelection(null);
                      void apiCached(`/api/groups/${chat.groupId}/ai-chat`).catch(() => {});
                      router.push(`/chat?ai=${chat.groupId}`, { scroll: false });
                    }}
                    aria-current={active ? "true" : undefined}
                    className={`flex w-full items-start gap-3 px-3 py-3 text-left transition-colors ${
                      active ? "bg-accent-soft" : "hover:bg-subtle"
                    }`}
                  >
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
                      <Sparkles className="h-5 w-5" aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-row font-semibold text-ink">{`${chat.groupName} Assistant`}</span>
                        {chat.lastAt && <span className="shrink-0 text-meta text-ink-faint">{fmtRowTime(chat.lastAt)}</span>}
                      </span>
                      <span className="flex items-center gap-1 text-meta text-ink-faint">
                        <Sparkles className="h-3 w-3 shrink-0" aria-hidden />
                        <span className="sr-only">{chat.title} · </span>
                        Assistant
                      </span>
                      <span className="mt-0.5 flex items-center gap-1.5">
                        <span className="truncate text-body text-ink-soft">
                          {chat.lastBody ?? "Ask about expenses, balances, or plans."}
                        </span>
                        {chat.hasDraft && <Chip tone="accent" className="ml-auto shrink-0">Preview</Chip>}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto pb-2 md:pb-0">
        {conversations === null && !error ? (
          <div className="space-y-3 p-3">{[...Array(5)].map((_, i) => <div key={i} className="skeleton h-12 w-full" />)}</div>
        ) : error && conversations === null ? (
          <EmptyState
            icon={<MessageSquare className="h-8 w-8" />}
            title="Could not load conversations"
            hint={error}
            action={<Button variant="secondary" onClick={load}>Retry</Button>}
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<MessageSquare className="h-8 w-8" />}
            title={query ? "No chats match" : "No conversations yet"}
            hint={query ? "Try a different name." : "Join a group or add a friend to start chatting."}
          />
        ) : (
          <ul>
            {filtered.map((c) => {
              const key = convKey(c);
              const pinned = pins.includes(key);
              const active = key === selectedKey;
              const unread = c.unread && !locallyRead.includes(key);
              return (
                <li key={key} className="group/row relative border-b border-line last:border-b-0">
                  <button
                    onClick={() => open(c)}
                    aria-current={active ? "true" : undefined}
                    className={`flex w-full items-start gap-3 py-3 pl-3 text-left transition-colors ${pinned ? "pr-12 [@media(hover:hover)]:pr-3" : "pr-3"} ${
                      active ? "bg-accent-soft" : "hover:bg-subtle"
                    }`}
                  >
                    {c.kind === "group" ? (
                      <span className={`group-hue-${c.id % 6} flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--group-soft)] text-[var(--group-ink)]`}>
                        <Users className="h-5 w-5" aria-hidden />
                      </span>
                    ) : (
                      <Avatar name={c.name} size="lg" />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className={`truncate text-row text-ink ${unread ? "font-bold" : "font-semibold"}`}>{c.name}</span>
                        {c.lastAt && (
                          <span className={`shrink-0 text-meta transition-opacity [@media(hover:hover)]:group-hover/row:opacity-0 ${unread ? "font-semibold text-accent" : "text-ink-faint"}`}>
                            {fmtRowTime(c.lastAt)}
                          </span>
                        )}
                      </span>
                      <span className="flex items-center gap-1 text-meta text-ink-faint">
                        {c.kind === "group"
                          ? <Users className="h-3 w-3 shrink-0" aria-hidden />
                          : <MessageSquare className="h-3 w-3 shrink-0" aria-hidden />}
                        <span className="truncate">{c.kind === "group" ? `Group · ${c.subtitle}` : `Private message · ${c.subtitle}`}</span>
                        {pinned && <Pin className="ml-0.5 h-3 w-3 shrink-0" aria-label="Pinned" />}
                      </span>
                      <span className="mt-0.5 flex items-center gap-2">
                        <span className={`truncate text-body ${unread ? "font-medium text-ink" : "text-ink-soft"}`}>
                          {c.lastBody
                            ? c.kind === "dm"
                              ? `${c.lastSender === "You" ? "You: " : ""}${c.lastBody}`
                              : `${c.lastSender}: ${c.lastBody}`
                            : "No messages yet"}
                        </span>
                        {unread && (
                          <span className="ml-auto h-2.5 w-2.5 shrink-0 rounded-full bg-accent ring-2 ring-accent-soft" aria-label="Unread messages" />
                        )}
                      </span>
                    </span>
                  </button>
                  <IconButton
                    size="sm"
                    onClick={() => togglePin(c)}
                    label={pinned ? `Unpin ${c.name}` : `Pin ${c.name}`}
                    className={`absolute right-0.5 top-1/2 -translate-y-1/2 text-ink-faint [@media(hover:hover)]:right-1.5 [@media(hover:hover)]:top-1 [@media(hover:hover)]:translate-y-0 ${pinned ? "" : "!hidden [@media(hover:hover)]:group-hover/row:!inline-flex [@media(hover:hover)]:focus-visible:!inline-flex"}`}
                  >
                    {pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
                  </IconButton>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <div className="shrink-0 border-t border-line p-3">
        <Button className="w-full" onClick={() => setNewOpen(true)}>
          <Plus className="h-4 w-4" aria-hidden />
          New conversation
        </Button>
      </div>
      <Modal open={newOpen} onClose={closeNew} title="New conversation">
        <div className="space-y-4">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-faint" aria-hidden />
            <Input
              value={newQuery}
              onChange={(e) => setNewQuery(e.target.value)}
              placeholder="Search people and groups"
              aria-label="Search people and groups"
              className="pl-9"
              data-autofocus
            />
          </div>
          {conversations === null ? (
            <div className="space-y-2">{[...Array(3)].map((_, i) => <div key={i} className="skeleton h-10 w-full" />)}</div>
          ) : (
            <div className="space-y-4">
              {newRows.assistants.length > 0 && (
                <section aria-label="Assistants" className="space-y-1">
                  <p className="px-1 text-meta font-semibold uppercase tracking-wide text-ink-faint">Assistants</p>
                  <ul className="overflow-hidden rounded-xl border border-line">
                    {newRows.assistants.map((chat) => (
                      <li key={`ai:${chat.groupId}`} className="border-b border-line last:border-b-0">
                        <button
                          type="button"
                          onClick={() => openNewChat(`/chat?ai=${chat.groupId}`)}
                          className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-subtle"
                        >
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
                            <Sparkles className="h-4 w-4" aria-hidden />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-row font-semibold text-ink">{chat.groupName} Assistant</span>
                            <span className="block truncate text-meta text-ink-faint">Assistant</span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {newRows.groups.length > 0 && (
                <section aria-label="Groups" className="space-y-1">
                  <p className="px-1 text-meta font-semibold uppercase tracking-wide text-ink-faint">Groups</p>
                  <ul className="overflow-hidden rounded-xl border border-line">
                    {newRows.groups.map((group) => (
                      <li key={`group:${group.id}`} className="border-b border-line last:border-b-0">
                        <button
                          type="button"
                          onClick={() => openNewChat(`/chat?g=${group.id}`)}
                          className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-subtle"
                        >
                          <span className={`group-hue-${group.id % 6} flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--group-soft)] text-[var(--group-ink)]`}>
                            <Users className="h-4 w-4" aria-hidden />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-row font-semibold text-ink">{group.name}</span>
                            <span className="block truncate text-meta text-ink-faint">{group.subtitle}</span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {newRows.friends.length > 0 && (
                <section aria-label="Friends" className="space-y-1">
                  <p className="px-1 text-meta font-semibold uppercase tracking-wide text-ink-faint">Friends</p>
                  <ul className="overflow-hidden rounded-xl border border-line">
                    {newRows.friends.map((friend) => (
                      <li key={`dm:${friend.id}`} className="border-b border-line last:border-b-0">
                        <button
                          type="button"
                          onClick={() => openNewChat(`/chat?dm=${friend.id}`)}
                          className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-subtle"
                        >
                          <Avatar name={friend.name} size="md" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-row font-semibold text-ink">{friend.name}</span>
                            <span className="block truncate text-meta text-ink-faint">{friend.subtitle}</span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {newRows.assistants.length === 0 && newRows.groups.length === 0 && newRows.friends.length === 0 && (
                <p className="rounded-xl bg-subtle px-3 py-4 text-center text-body text-ink-soft">No conversations match.</p>
              )}
            </div>
          )}
          <p className="text-meta text-ink-faint">
            Need someone new?{" "}
            <Link prefetch={false} href="/balances" onClick={closeNew} className="font-semibold text-accent hover:underline">
              Add a friend in Friends
            </Link>
            .
          </p>
        </div>
      </Modal>
    </div>
  );

  const detailPane = (
    <div className={`min-h-0 flex-1 flex-col ${selectedKey ? "flex" : "hidden lg:flex"}`}>
      {aiId !== null ? (
        aiChat || aiChats === null ? (
          <AiExpenseChatPane
            key={`ai:${aiId}`}
            groupId={aiId}
            groupName={aiChat?.groupName ?? ""}
            onBack={() => router.replace("/chat", { scroll: false })}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <AiAssistantHeader />
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState
                icon={<Sparkles className="h-8 w-8" />}
                title="AI chat not available"
                hint="This group does not have AI chat enabled, or you no longer have access."
                action={
                  <Button variant="secondary" onClick={() => router.replace("/chat", { scroll: false })}>
                    Back to conversations
                  </Button>
                }
              />
            </div>
          </div>
        )
      ) : selected ? (
        <>
          <div className="flex items-center gap-2 border-b border-line py-1 pl-1 pr-2 lg:pl-3">
            {selected.kind === "group" ? (
              <span className={`group-hue-${selected.id % 6} flex h-8 w-8 items-center justify-center rounded-full bg-[var(--group-soft)] text-[var(--group-ink)]`}>
                <Users className="h-4 w-4" aria-hidden />
              </span>
            ) : (
              <Avatar name={selected.name} size="sm" />
            )}
            <Link
              href={selected.kind === "group" ? `/groups/${selected.id}` : `/people/${selected.id}`}
              className="group/title flex min-h-[var(--control-h-sm)] min-w-0 flex-1 flex-col justify-center rounded-lg"
            >
              <span className="block truncate text-row font-semibold group-hover/title:text-accent-dark group-hover/title:underline">{selected.name}</span>
              <span className="truncate text-meta text-ink-faint">{selected.subtitle}</span>
            </Link>
            <Link
              href={selected.kind === "group" ? `/groups/${selected.id}` : `/people/${selected.id}`}
              className="inline-flex min-h-[var(--control-h-sm)] shrink-0 items-center rounded-lg border border-line px-2.5 text-body font-medium text-ink-soft hover:border-accent hover:text-accent-dark"
            >
              {selected.kind === "group" ? "Open group" : "View profile"}
            </Link>
          </div>
          {me && (
            <ChatPane
              key={selectedKey}
              endpoint={selected.kind === "group" ? `/api/groups/${selected.id}/messages` : `/api/dm/${selected.id}/messages`}
              meId={me.id}
              refreshKey={refreshKey}
              emptyHint="No messages yet — start the conversation."
              readScope={selected.kind === "group" ? `msg:group:${selected.id}` : `msg:dm:${selected.id}`}
              focusMessageId={chatMessageId}
              onMarkedRead={handleMarkedRead}
              fill
            />
          )}
        </>
      ) : selectedKey && conversations === null ? (
        <div className="flex flex-1 items-center justify-center">
          <div className="skeleton h-10 w-48" />
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center p-8 text-center">
          <div>
            <MessageSquare className="mx-auto h-8 w-8 text-ink-faint" />
            <p className="mt-3 text-row font-medium text-ink-soft">
              {selectedKey ? "Conversation not found" : "Select a conversation"}
            </p>
            <p className="mt-1 text-body text-ink-faint">
              {selectedKey ? "It may have been removed, or you no longer have access." : "Pick a group or friend on the left to start chatting."}
            </p>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <AppShell
      title="Chat"
      mobileBack={selectedKey ? { label: "Back to all chats", onClick: () => {
        setPendingSelection(null);
        router.replace("/chat", { scroll: false });
      } } : undefined}
    >
      <Card className="mb-4 flex min-h-0 flex-1 flex-col overflow-hidden md:mb-0 lg:flex-row">
        {listPane}
        {detailPane}
      </Card>
    </AppShell>
  );
}

export default function ChatPage() {
  return (
    <Suspense>
      <ChatPageInner />
    </Suspense>
  );
}
