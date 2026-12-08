"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Search, SendHorizonal } from "lucide-react";
import { api, ApiClientError, fmtTime, markRead, useApiData } from "@/lib/client";
import { startsMessageBurst } from "@/lib/chat";
import { useTextDraft } from "@/lib/drafts";
import { ActionError, Avatar, Input, LoadError, toast } from "./ui";

interface Message {
  id: number;
  senderId: number;
  senderName: string;
  body: string;
  createdAt: string;
}

// Renders message text, turning URLs into links. `mine` messages sit on an
// accent-filled bubble, so their links must inherit the on-accent color —
// using text-accent there would paint the link the same green as its bubble
// and the URL would vanish. Other bubbles are neutral, so accent reads fine.
function MessageBody({ text, mine }: { text: string; mine: boolean }) {
  const parts = text.split(/(https?:\/\/[^\s]+)/g);
  return (
    <>
      {parts.map((p, i) =>
        /^https?:\/\//.test(p) ? (
          <a
            key={i}
            href={p}
            target="_blank"
            rel="noopener noreferrer"
            className={`break-all underline ${mine ? "text-on-accent" : "text-accent"}`}
          >
            {p}
          </a>
        ) : (
          <span key={i}>{p}</span>
        )
      )}
    </>
  );
}

function markConversationRead(scope: string | undefined, id: number, onMarkedRead?: () => void) {
  if (!scope || id <= 0) return;
  void Promise.resolve(markRead(scope, id)).then(() => onMarkedRead?.());
}

export function ChatPane({
  endpoint,
  meId,
  refreshKey,
  emptyHint,
  readScope,
  fill,
  focusMessageId = null,
  onMarkedRead,
}: {
  endpoint: string; // e.g. /api/groups/1/messages
  meId: number;
  refreshKey: number;
  emptyHint: string;
  readScope?: string; // e.g. msg:group:1 — marks the conversation read on view
  fill?: boolean; // fill the parent's height instead of the fixed mobile height
  focusMessageId?: number | null;
  onMarkedRead?: () => void;
}) {
  const { data: initialData, error: initialError, reload: reloadInitial } = useApiData<{ messages: Message[]; hasMore?: boolean }>(
    endpoint, 0, { sync: false }
  );
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [draft, setDraft] = useTextDraft(meId, `chat:${endpoint}`);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<{ endpoint: string; message: string | null } | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [highlightMessageId, setHighlightMessageId] = useState<number | null>(null);
  const [focusMissing, setFocusMissing] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const lastId = useRef(0);
  const inflight = useRef<Promise<void> | null>(null);
  const searchSeq = useRef(0);
  const markedRead = useRef(onMarkedRead);

  useEffect(() => {
    markedRead.current = onMarkedRead;
  }, [onMarkedRead]);
  // A send that got no reply may still have been saved. Before sending the same
  // text again, look for it after the newest message seen then, so a retry never
  // posts it twice.
  const unconfirmed = useRef<{ endpoint: string; body: string; afterId: number } | null>(null);
  const focusLoading = useRef(false);
  const focusedMessage = useRef<number | null>(null);

  useLayoutEffect(() => {
    // Reset on a conversation change. A persistent result replaces the old
    // conversation before paint when one is available.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMessages(initialData?.messages ?? null);
    setHasMoreOlder(!!initialData?.hasMore);
    lastId.current = initialData?.messages.at(-1)?.id ?? 0;
    if (readScope && lastId.current > 0) markConversationRead(readScope, lastId.current, markedRead.current);
  }, [endpoint, initialData, readScope]);

  // Prepend an older page of history while preserving scroll position.
  async function loadEarlier() {
    if (loadingOlder || !messages || messages.length === 0) return;
    setLoadingOlder(true);
    const before = messages[0].id;
    const scrollEl = scroller.current;
    const prevHeight = scrollEl?.scrollHeight ?? 0;
    try {
      const r = await api<{ messages: Message[]; hasMore?: boolean }>(`${endpoint}?before=${before}`);
      setMessages((m) => {
        const have = new Set((m ?? []).map((x) => x.id));
        return [...r.messages.filter((x) => !have.has(x.id)), ...(m ?? [])];
      });
      setHasMoreOlder(!!r.hasMore);
      // Keep the viewport anchored where the user was after prepending.
      requestAnimationFrame(() => {
        if (scrollEl) scrollEl.scrollTop += scrollEl.scrollHeight - prevHeight;
      });
    } catch {
      toast("Could not load earlier messages. Try again.", { tone: "error" });
    } finally {
      setLoadingOlder(false);
    }
  }

  // Serialized + deduped: concurrent callers share one request, and appends
  // skip ids we already have, so a sync tick racing a send can't duplicate.
  function loadNew(): Promise<void> {
    if (inflight.current) return inflight.current;
    const p = (async () => {
      const r = await api<{ messages: Message[] }>(`${endpoint}?since=${lastId.current}`);
      if (r.messages.length > 0) {
        setMessages((m) => {
          const have = new Set((m ?? []).map((x) => x.id));
          return [...(m ?? []), ...r.messages.filter((x) => !have.has(x.id))];
        });
        lastId.current = Math.max(lastId.current, r.messages.at(-1)!.id);
        if (readScope && lastId.current > 0) markConversationRead(readScope, lastId.current, markedRead.current);
      }
    })().finally(() => {
      inflight.current = null;
    });
    inflight.current = p;
    return p;
  }

  useEffect(() => {
    if (refreshKey > 0 && !searching) loadNew().catch(() => {});
    // Fire on each sync tick (refreshKey bump) only; loadNew/searching are refs
    // or read fresh and intentionally excluded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  // Scroll to the newest message only when the last id advances (a new message
  // arrived or was sent) — not when older history is prepended.
  const newestMessageId = messages?.at(-1)?.id;
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [newestMessageId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFocusMissing(false);
    setHighlightMessageId(null);
    focusedMessage.current = null;
  }, [focusMessageId, endpoint]);

  useEffect(() => {
    if (focusMessageId === null || messages === null) return;
    if (messages.some((message) => message.id === focusMessageId)) {
      if (focusedMessage.current === focusMessageId) return;
      focusedMessage.current = focusMessageId;
      setFocusMissing(false);
      setHighlightMessageId(focusMessageId);
      const frame = requestAnimationFrame(() => {
        document.getElementById(`chat-message-${focusMessageId}`)?.scrollIntoView({ block: "center" });
      });
      const timer = setTimeout(() => setHighlightMessageId(null), 4000);
      return () => {
        cancelAnimationFrame(frame);
        clearTimeout(timer);
      };
    }
    if (hasMoreOlder && !loadingOlder && !focusLoading.current) {
      focusLoading.current = true;
      void loadEarlier().finally(() => { focusLoading.current = false; });
      return;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!hasMoreOlder && !loadingOlder) setFocusMissing(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusMessageId, messages, hasMoreOlder, loadingOlder]);

  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchFiredAt = useRef<number | null>(null);

  function runSearch(q: string) {
    setQuery(q);
    if (searchTimer.current) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    const term = q.trim();
    if (!term) {
      searchSeq.current++;
      searchFiredAt.current = null;
      setSearching(false);
      setSearchError(null);
      reloadInitial();
      return;
    }
    const now = Date.now();
    const last = searchFiredAt.current;
    const execute = async () => {
      setSearching(true);
      const seq = ++searchSeq.current;
      try {
        const r = await api<{ messages: Message[] }>(`${endpoint}?q=${encodeURIComponent(term)}`);
        if (seq === searchSeq.current) {
          setSearchError(null);
          setMessages(r.messages);
        }
      } catch (err) {
        if (seq === searchSeq.current) setSearchError(err instanceof ApiClientError ? err.message : "Could not load data");
      }
    };
    if (last === null || now - last >= 250) {
      searchFiredAt.current = now;
      void execute();
      return;
    }
    searchTimer.current = setTimeout(() => {
      searchTimer.current = null;
      searchFiredAt.current = Date.now();
      void execute();
    }, Math.max(0, 250 - (now - last)));
  }

  useEffect(() => () => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
  }, []);

  async function send(e?: React.FormEvent) {
    e?.preventDefault();
    const body = draft.trim();
    if (!body || sending) return;
    setSending(true);
    setSendError(null);
    let confirmed: Message | null = null;
    try {
      const pending = unconfirmed.current;
      const alreadySent = pending?.endpoint === endpoint && pending.body === body &&
        (await api<{ messages: Message[] }>(`${endpoint}?since=${pending.afterId}`)).messages
          .some((m) => m.senderId === meId && m.body === body);
      if (!alreadySent) {
        const response = await api<{ id: number; message?: Message }>(endpoint, { body: { body } });
        confirmed = response.message ?? null;
      }
      unconfirmed.current = null;
      setDraft("");
    } catch (err) {
      // A server reply means the message was refused; no reply leaves it unknown.
      const pending = unconfirmed.current;
      if (!(err instanceof ApiClientError) && !(pending?.endpoint === endpoint && pending.body === body)) {
        unconfirmed.current = { endpoint, body, afterId: lastId.current };
      }
      setSendError({ endpoint, message: err instanceof ApiClientError ? err.message : null });
      return;
    } finally {
      setSending(false);
    }
    if (confirmed) {
      const message = confirmed;
      setMessages((current) => {
        if (!current) return [message];
        return current.some((item) => item.id === message.id) ? current : [...current, message];
      });
      lastId.current = Math.max(lastId.current, message.id);
      if (readScope && lastId.current > 0) markConversationRead(readScope, lastId.current, markedRead.current);
    } else {
      await loadNew().catch(() => {});
    }
  }
  const sendFailure = sendError?.endpoint === endpoint ? sendError : null;

  return (
    <div className={`flex flex-col md:h-full md:min-h-0 ${fill ? "min-h-0 flex-1" : "h-[21rem] sm:h-[28rem]"}`}>
      <div className="border-b border-line px-3 py-1.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-faint" />
          <Input
            value={query}
            onChange={(e) => runSearch(e.target.value)}
            placeholder="Search messages"
            className="!min-h-[var(--control-h-sm)] !border-transparent !bg-subtle/60 !py-1 pl-8 focus:!border-accent focus:!bg-card"
            aria-label="Search messages"
          />
        </div>
      </div>
      <div ref={scroller} className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 py-3 sm:px-4">
        {focusMissing && (
          <p role="status" className="rounded-lg bg-subtle px-3 py-2 text-body text-ink-faint">
            That message is not available.
          </p>
        )}
        {hasMoreOlder && !searching && messages && messages.length > 0 && (
          <div className="text-center">
            <button
              onClick={loadEarlier}
              disabled={loadingOlder}
              className="min-h-[var(--control-h-sm)] rounded-full border border-line px-3 text-body font-medium text-ink-soft hover:border-accent disabled:opacity-50"
            >
              {loadingOlder ? "Loading…" : "Load earlier messages"}
            </button>
          </div>
        )}
        {searching && searchError ? (
          <LoadError what="search results" message={searchError} onRetry={() => runSearch(query)} />
        ) : messages === null ? (
          initialError ? (
            <LoadError what="messages" message={initialError} onRetry={reloadInitial} />
          ) : (
            <div role="status" className="space-y-3">
              <span className="sr-only">Loading messages…</span>
              {[...Array(4)].map((_, i) => (
                <div key={i} className="skeleton h-10 w-2/3" />
              ))}
            </div>
          )
        ) : messages.length === 0 ? (
          <p className="py-10 text-center text-body text-ink-faint">{searching ? "No messages match." : emptyHint}</p>
        ) : (
          messages.map((m, index) => {
            const mine = m.senderId === meId;
            const showTimestamp = startsMessageBurst(m.createdAt, messages[index - 1]?.createdAt);
            return (
              <div key={m.id} id={`chat-message-${m.id}`} className={showTimestamp ? "space-y-3" : ""}>
                {showTimestamp && <p className="text-center text-meta text-ink-faint">{fmtTime(m.createdAt)}</p>}
                <div className={`flex items-end gap-2 ${mine ? "flex-row-reverse" : ""}`}>
                  {!mine && <Avatar name={m.senderName} size="sm" />}
                  <div className={`max-w-[78%] ${mine ? "text-right" : ""}`}>
                    <div
                      className={`inline-block rounded-2xl px-3.5 py-2 text-left text-row ${
                        mine ? "rounded-br-sm bg-accent text-on-accent" : "rounded-bl-sm bg-subtle/70 text-ink"
                      } ${highlightMessageId === m.id ? "ring-2 ring-accent" : ""}`}
                    >
                      <MessageBody text={m.body} mine={mine} />
                    </div>
                    {!mine && <p className="mt-0.5 text-meta font-medium text-ink-faint">{m.senderName}</p>}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
      {sendFailure && !sending && (
        <div className="border-t border-line px-3 pt-1.5">
          <ActionError title="Message not sent. Your text is kept." message={sendFailure.message} onRetry={() => void send()} />
        </div>
      )}
      <form onSubmit={send} className="flex items-center gap-2 border-t border-line px-3 py-1.5">
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Write a message…"
          aria-label="Message"
          className="chat-composer-input !rounded-full !bg-subtle/60 px-4 focus:!bg-card"
          maxLength={4000}
        />
        <button
          type="submit"
          disabled={!draft.trim() || sending}
          aria-label="Send"
          // Keep focus in the message field. On a phone a tap that blurred it
          // brought the bottom navigation back mid-tap, the composer jumped up,
          // and the tap landed beside Send instead of on it.
          onMouseDown={(e) => e.preventDefault()}
          className="flex h-[var(--control-h)] w-[var(--control-h)] shrink-0 items-center justify-center rounded-full bg-accent text-on-accent shadow-card transition-colors hover:bg-accent-dark disabled:opacity-40"
        >
          <SendHorizonal className="h-4.5 w-4.5" />
        </button>
      </form>
    </div>
  );
}
