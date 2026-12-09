"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { usePathname, useRouter } from "next/navigation";
import { ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  LayoutDashboard, Users, UserRound, Receipt, LogOut, Wallet,
  MessageSquare, ScrollText, Moon, Sun, Plus, ChevronDown, ChevronLeft, Bell, WifiOff, Search,
} from "lucide-react";
import { api, useApiData, useMe, useUnread, type Unread } from "@/lib/client";
import { warmNavOnClick } from "@/lib/nav-warm";
import { useTheme } from "@/lib/theme";
import { syncExistingPush } from "@/lib/push-client";
import { defaultExpenseGroup, readExpenseGroup } from "@/lib/last-group";
import { clearAllDrafts } from "@/lib/drafts";
import { readExpenseDraft } from "./expense-draft";
import { Avatar, ConfirmHost, IconButton, ToastRegion } from "./ui";

const QuickAddExpense = dynamic(() => import("./quick-add-expense").then((m) => m.QuickAddExpense));

const SHELL_MODULE_PRELOADS = [
  () => import("./quick-add-expense"),
];
const shellModulesPreloaded = new Set<() => Promise<unknown>>();
function preloadShellModules() {
  for (const load of SHELL_MODULE_PRELOADS) {
    if (shellModulesPreloaded.has(load)) continue;
    shellModulesPreloaded.add(load);
    void load().catch(() => { shellModulesPreloaded.delete(load); });
  }
}

interface GroupRef {
  id: number;
  name: string;
  currency: string;
  memberCount: number;
  myNetCents: number;
  unreadMessages?: number;
}

type BadgeKey = keyof Unread;

const subscribeOnline = (listener: () => void) => {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => { window.removeEventListener("online", listener); window.removeEventListener("offline", listener); };
};

/** True while the browser reports no connection. */
export function useOffline() {
  return useSyncExternalStore(subscribeOnline, () => !navigator.onLine, () => false);
}

const SYNC_REFRESH_EVENT = "splitwisest:sync";

export function requestSyncRefresh() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(SYNC_REFRESH_EVENT));
  window.dispatchEvent(new Event("online"));
  window.setTimeout(() => window.dispatchEvent(new Event("online")), 600);
}

const NAV: { href: string; label: string; icon: typeof LayoutDashboard; badge?: BadgeKey }[] = [
  { href: "/", label: "Home", icon: LayoutDashboard },
  { href: "/groups", label: "Groups", icon: Users },
  { href: "/balances", label: "Friends", icon: UserRound, badge: "balances" },
  { href: "/chat", label: "Chat", icon: MessageSquare, badge: "messages" },
  { href: "/expenses", label: "Expenses", icon: Receipt },
  { href: "/activity", label: "Activity", icon: ScrollText, badge: "activity" },
  { href: "/notifications", label: "Notifications", icon: Bell, badge: "notifications" },
];

const MOBILE_NAV: { href: string; label: string; icon: typeof LayoutDashboard; badge?: BadgeKey }[] = [
  { href: "/", label: "Home", icon: LayoutDashboard },
  { href: "/groups", label: "Groups", icon: Users },
  { href: "/balances", label: "Friends", icon: UserRound, badge: "balances" },
  { href: "/chat", label: "Chat", icon: MessageSquare, badge: "messages" },
];

// What a nav badge counts, for screen readers ("Home, 3 unread notifications").
const BADGE_WORDS: Partial<Record<BadgeKey, string>> = {
  notifications: "unread notifications",
  messages: "unread messages",
  balances: "need attention",
  activity: "new",
};

const PARENT_ROUTES: Record<string, string> = { "/people": "/balances" };

function parentPath(pathname: string) {
  const segments = pathname.split("/").filter(Boolean);
  const parent = segments.length > 1 ? `/${segments.slice(0, -1).join("/")}` : "/";
  return PARENT_ROUTES[parent] ?? parent;
}

function Wordmark({ className = "" }: { className?: string }) {
  return (
    <span className={`whitespace-nowrap font-display font-bold uppercase text-ink ${className}`}>Splitsies</span>
  );
}

function BrandMark({ size = "md" }: { size?: "sm" | "md" }) {
  return (
    <span aria-hidden className={`flex shrink-0 items-center justify-center rounded-xl bg-accent text-on-accent shadow-card ${size === "sm" ? "h-8 w-8" : "h-9 w-9"}`}>
      <Wallet className="h-4 w-4" />
    </span>
  );
}

function Badge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1.5 text-meta font-bold leading-none text-on-accent">
      {count > 9 ? "9+" : count}
    </span>
  );
}

function MobileNavLink({ href, label, icon: Icon, badge, active, count }: {
  href: string; label: string; icon: typeof LayoutDashboard; badge?: BadgeKey; active: boolean; count: number;
}) {
  return (
    <Link
      prefetch={false}
      href={href}
      onClick={(e) => warmNavOnClick(e, href)}
      aria-current={active ? "page" : undefined}
      aria-label={badge && count > 0 ? `${label}, ${count > 9 ? "9+" : count} ${BADGE_WORDS[badge]}` : label}
      className={`relative flex min-h-[var(--control-h)] flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 text-meta focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent ${
        active ? "font-semibold text-accent-dark" : "font-medium text-ink-faint"
      }`}
    >
      <span className={`relative flex h-7 w-12 items-center justify-center rounded-full transition-colors ${active ? "bg-accent-soft" : ""}`}>
        <Icon className="h-5 w-5" aria-hidden />
        {badge && count > 0 && (
          <span aria-hidden className="absolute -top-1 right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-meta font-bold leading-none text-on-accent ring-2 ring-card">
            {count > 9 ? "9+" : count}
          </span>
        )}
      </span>
      <span aria-hidden>{label}</span>
    </Link>
  );
}

function MobileHeader({ pathname, notifications, me, mobileBack, isSelfProfile = false }: {
  pathname: string;
  notifications: number;
  me: { displayName: string } | null | undefined;
  mobileBack?: { label: string; onClick: () => void };
  isSelfProfile?: boolean;
}) {
  const topLevelTab = pathname === "/" || pathname === "/groups" || pathname === "/balances" || pathname === "/chat";
  const notificationsActive = pathname === "/notifications" || pathname.startsWith("/notifications/");
  return (
    <header className="relative z-30 grid min-h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center border-b border-line bg-paper px-2 md:hidden">
      <div className="flex items-center justify-self-start">
        {mobileBack ? (
          <button
            type="button"
            onClick={mobileBack.onClick}
            aria-label={mobileBack.label}
            className="flex h-11 w-11 items-center justify-center rounded-full text-ink-soft transition-colors hover:bg-subtle hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <ChevronLeft className="h-5 w-5" aria-hidden />
          </button>
        ) : topLevelTab ? (
          <span className="flex h-11 w-11 items-center justify-center">
            <BrandMark size="sm" />
          </span>
        ) : (
          <Link
            prefetch={false}
            href={parentPath(pathname)}
            aria-label="Back"
            className="flex h-11 w-11 items-center justify-center rounded-full text-ink-soft transition-colors hover:bg-subtle hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <ChevronLeft className="h-5 w-5" aria-hidden />
          </Link>
        )}
      </div>
      <Link prefetch={false} href="/" className="flex min-h-11 items-center px-1">
        <Wordmark className="text-body tracking-[0.16em] min-[22.5rem]:text-section min-[22.5rem]:tracking-[0.22em]" />
      </Link>
      <div className="flex items-center justify-self-end">
        <Link
          prefetch={false}
          href="/expenses"
          onClick={(e) => warmNavOnClick(e, "/expenses")}
          aria-current={pathname === "/expenses" ? "page" : undefined}
          aria-label="Search expenses"
          className={`flex h-11 items-center justify-center rounded-full transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${pathname === "/expenses" ? "w-11 bg-accent-soft text-accent ring-2 ring-accent/30" : pathname === "/" ? "gap-1 px-2.5 text-body font-medium text-ink-soft hover:bg-subtle hover:text-ink" : "w-11 text-ink-soft hover:bg-subtle hover:text-ink"}`}
        >
          <Search className="h-5 w-5" aria-hidden />
          {pathname === "/" && <span className="hidden min-[22.5rem]:inline">Search</span>}
        </Link>
        <Link
          prefetch={false}
          href="/notifications"
          onClick={(e) => warmNavOnClick(e, "/notifications")}
          aria-current={notificationsActive ? "page" : undefined}
          aria-label={`Notifications${notifications ? `, ${notifications > 9 ? "9+" : notifications} unread` : ""}`}
          className={`relative flex h-11 w-11 items-center justify-center rounded-full transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${notificationsActive ? "bg-accent-soft text-accent ring-2 ring-accent/30" : "text-ink-soft hover:bg-subtle hover:text-ink"}`}
        >
          <Bell className="h-5 w-5" aria-hidden />
          {notifications > 0 && (
            <span aria-hidden className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-meta font-bold leading-none text-on-accent ring-2 ring-paper">
              {notifications > 9 ? "9+" : notifications}
            </span>
          )}
        </Link>
        {me ? (
          <Link
            prefetch={false}
            href="/settings"
            aria-current={isSelfProfile || pathname === "/settings" ? "page" : undefined}
            aria-label="Account settings"
            className="flex h-11 w-11 items-center justify-center rounded-full transition-colors hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <span className={`rounded-full ${isSelfProfile ? "ring-2 ring-accent ring-offset-2 ring-offset-paper" : ""}`}>
              <Avatar name={me.displayName} size="sm" />
            </span>
          </Link>
        ) : (
          <span className="flex h-11 w-11 items-center justify-center" aria-hidden>
            <span className="h-8 w-8 rounded-full bg-subtle animate-pulse" />
          </span>
        )}
      </div>
    </header>
  );
}

export function AppShell({ title, children, mobileBack, onAddExpense }: {
  title?: string;
  children: ReactNode;
  mobileBack?: { label: string; onClick: () => void };
  onAddExpense?: () => void;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const me = useMe();
  const unread = useUnread();
  const { theme, toggle } = useTheme();
  const {
    data: groupsData,
    error: groupsError,
    reload: reloadGroups,
  } = useApiData<{ groups: GroupRef[] }>("/api/groups");
  const groups = groupsData?.groups ?? [];
  const currentGroupId = pathname.match(/^\/groups\/(\d+)/)?.[1];
  const isChatPage = pathname === "/chat";
  const isSelfProfile = !!me && pathname === `/people/${me.id}`;
  const offline = useOffline();
  const [quickAdd, setQuickAdd] = useState<{ step: "closed" | "pick" | "form"; groupId: number | null }>({ step: "closed", groupId: null });
  const [readGroupIds, setReadGroupIds] = useState<Set<number>>(() => new Set());

  useEffect(() => {
    const refresh = () => reloadGroups();
    window.addEventListener(SYNC_REFRESH_EVENT, refresh);
    return () => window.removeEventListener(SYNC_REFRESH_EVENT, refresh);
  }, [reloadGroups]);

  useEffect(() => {
    const onGroupRead = (event: Event) => {
      const groupId = (event as CustomEvent<{ groupId?: number }>).detail?.groupId;
      if (typeof groupId !== "number" || !Number.isFinite(groupId)) return;
      setReadGroupIds((current) => {
        if (current.has(groupId)) return current;
        const next = new Set(current);
        next.add(groupId);
        return next;
      });
    };
    window.addEventListener("splitwisest:group-read", onGroupRead);
    return () => window.removeEventListener("splitwisest:group-read", onGroupRead);
  }, []);

  useEffect(() => {
    if (!groupsData) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReadGroupIds((current) => {
      if (current.size === 0) return current;
      const next = new Set(current);
      let changed = false;
      for (const groupId of current) {
        const group = groupsData.groups.find((candidate) => candidate.id === groupId);
        if (!group || !group.unreadMessages) {
          next.delete(groupId);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [groupsData]);

  useEffect(() => {
    if (!me) return;
    const refresh = () => { if (!document.hidden) void syncExistingPush(me.id).catch(() => {}); };
    refresh();
    window.addEventListener("pageshow", refresh);
    window.addEventListener("focus", refresh);
    return () => { window.removeEventListener("pageshow", refresh); window.removeEventListener("focus", refresh); };
  }, [me]);

  const draftChecked = useRef(false);
  useEffect(() => {
    if (draftChecked.current || !me || !groupsData) return;
    draftChecked.current = true;
    const draft = readExpenseDraft(me.id);
    if (!draft || !groupsData.groups.some((group) => group.id === draft.groupId)) return;
    if (draft.mode === "new") {
      requestAnimationFrame(() => {
        if (document.querySelector('[role="dialog"][aria-label="Add expense"]')) return;
        setQuickAdd({ step: "form", groupId: draft.groupId });
      });
    } else if (pathname !== `/groups/${draft.groupId}`) {
      router.push(`/groups/${draft.groupId}`);
    }
  }, [me, groupsData, pathname, router]);

  const [groupsOpen, setGroupsOpen] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setGroupsOpen(localStorage.getItem("nav.groupsOpen") !== "0");
  }, []);
  const toggleGroups = () => {
    setGroupsOpen((o) => {
      localStorage.setItem("nav.groupsOpen", o ? "0" : "1");
      return !o;
    });
  };

  async function logout() {
    await api("/api/auth/logout", { method: "POST" });
    clearAllDrafts();
    router.push("/login");
  }

  function openForGroups(list: GroupRef[]) {
    if (list.length === 0) {
      setQuickAdd({ step: "closed", groupId: null });
      router.push("/groups");
      return;
    }
    const groupId = defaultExpenseGroup(list.map((group) => group.id), readExpenseGroup());
    setQuickAdd(groupId === null ? { step: "pick", groupId: null } : { step: "form", groupId });
  }

  function launchExpense() {
    if (offline) return;
    if (onAddExpense) {
      onAddExpense();
      return;
    }
    if (currentGroupId) {
      router.push(`/groups/${currentGroupId}?add=1`);
      return;
    }
    if (groupsData === null) {
      setQuickAdd({ step: "pick", groupId: null });
      return;
    }
    openForGroups(groups);
  }

  useEffect(() => {
    const resolvedGroups = groupsData?.groups;
    if (quickAdd.step !== "pick" || quickAdd.groupId !== null || !resolvedGroups) return;
    // A quick tap can open the picker before groups load. Apply the same
    // remembered-group and zero/one-group shortcuts once that request resolves.
    const groupId = defaultExpenseGroup(resolvedGroups.map((group) => group.id), readExpenseGroup());
    if (resolvedGroups.length === 0 || groupId !== null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      openForGroups(resolvedGroups);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quickAdd.step, groupsData]);

  const isActive = (href: string) => {
    if (href === "/balances" && pathname.startsWith("/people/") && !isSelfProfile) return true;
    return href === "/" ? pathname === "/" : pathname.startsWith(href);
  };

  const badgeCount = (key: BadgeKey) => key === "activity" && pathname === "/activity" ? 0 : unread[key];

  return (
    <div className="app-frame md:flex md:h-dvh md:flex-col">
      {/* Desktop / tablet sidebar */}
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-60 flex-col border-r border-line bg-card md:flex">
        <Link prefetch={false} href="/" className="flex items-center gap-2.5 px-5 pb-4 pt-5">
          <BrandMark />
          <Wordmark className="text-body tracking-[0.2em]" />
        </Link>
        <div className="px-3.5 pb-3">
          <button
            type="button"
            onClick={launchExpense}
            onPointerEnter={onAddExpense ? undefined : preloadShellModules}
            onFocus={onAddExpense ? undefined : preloadShellModules}
            disabled={offline}
            title={offline ? "You're offline. Reconnect to add an expense." : undefined}
            className="flex min-h-[var(--control-h)] w-full items-center justify-center gap-1.5 rounded-xl bg-accent-soft px-3 py-2 text-body font-semibold text-accent transition-colors hover:bg-accent/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:pointer-events-none disabled:bg-subtle disabled:text-ink-soft disabled:shadow-none"
          >
            <Plus className="h-4 w-4" /> Add expense
          </button>
        </div>
        <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-3 py-1">
          {NAV.map(({ href, label, icon: Icon, badge }) => (
            <div key={href}>
              <div
                className={`flex items-center rounded-xl transition-colors ${
                  isActive(href)
                    ? "bg-accent-soft font-semibold text-accent-dark"
                    : "font-medium text-ink-soft hover:bg-subtle hover:text-ink"
                }`}
              >
                <Link prefetch={false} href={href} onClick={(e) => warmNavOnClick(e, href)} aria-current={isActive(href) ? "page" : undefined} className="flex min-h-[var(--nav-h)] min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 py-1.5 text-body focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="flex-1 truncate">{label}</span>
                  {badge && <Badge count={badgeCount(badge)} />}
                </Link>
                {href === "/groups" && (groupsData?.groups?.length ?? 0) > 0 && (
                  <IconButton
                    size="sm"
                    onClick={() => toggleGroups()}
                    label={groupsOpen ? "Collapse group list" : "Expand group list"}
                    aria-expanded={groupsOpen}
                    className="mr-0.5"
                  >
                    <ChevronDown className={`h-3.5 w-3.5 transition-transform ${groupsOpen ? "rotate-180" : ""}`} />
                  </IconButton>
                )}
              </div>
              {href === "/groups" && groupsOpen && (
                <div className="mt-0.5 flex flex-col gap-0.5">
                  {groupsData?.groups?.map((g) => {
                    const groupUnread = readGroupIds.has(g.id) ? 0 : (g.unreadMessages ?? 0);
                    return (
                      <Link prefetch={false}
                        key={g.id}
                        href={`/groups/${g.id}`}
                        onClick={(e) => warmNavOnClick(e, `/groups/${g.id}`)}
                        className={`group-hue-${g.id % 6} flex min-h-[var(--nav-h)] items-center gap-2 rounded-xl py-1 pl-8 pr-3 text-body transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent ${
                          pathname === `/groups/${g.id}`
                            ? "bg-accent-soft font-medium text-accent-dark"
                            : "text-ink-soft hover:bg-subtle hover:text-ink"
                        }`}
                      >
                        <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--group-color)]" aria-hidden />
                        <span className="min-w-0 flex-1 truncate" title={g.name}>{g.name}</span>
                        <Badge count={groupUnread} />
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>
          ))}
        </nav>
        <div className="border-t border-line p-3">
          <button
            onClick={toggle}
            className="mb-1 flex min-h-[var(--nav-h)] w-full items-center gap-2.5 rounded-xl px-3 py-1.5 text-body font-medium text-ink-soft transition-colors hover:bg-subtle hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          >
            {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            <span className="flex-1 text-left">{theme === "dark" ? "Light mode" : "Dark mode"}</span>
          </button>
          {me && (
            <div className="flex items-center gap-1.5">
              <Link href="/settings" aria-current={isSelfProfile || pathname === "/settings" ? "page" : undefined} className={`flex min-h-[var(--control-h)] min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2 py-1 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent ${isSelfProfile || pathname === "/settings" ? "bg-accent-soft text-accent-dark" : "hover:bg-subtle"}`} title="Account settings">
                <Avatar name={me.displayName} size="md" />
                <div className="min-w-0 flex-1">
                  <p className={`truncate text-body font-semibold ${isSelfProfile || pathname === "/settings" ? "text-accent-dark" : "text-ink"}`} title={me.displayName}>{me.displayName}</p>
                  <p className="truncate text-meta text-ink-faint" title={`@${me.username}`}>@{me.username}</p>
                </div>
              </Link>
              <IconButton label="Log out" variant="danger" onClick={logout}>
                <LogOut className="h-4 w-4" />
              </IconButton>
            </div>
          )}
        </div>
      </aside>

      {/* No route shows a title, but every route still needs one: without it
          these pages have no heading at all, and a screen reader announces
          nothing on navigation. */}
      <MobileHeader pathname={pathname} notifications={unread.notifications} me={me} mobileBack={mobileBack} isSelfProfile={isSelfProfile} />

      <ToastRegion />

      <main className={`px-4 pt-3 sm:px-6 md:ml-60 md:min-h-0 md:flex-1 md:overflow-y-auto md:pb-6 md:pt-6 lg:px-8 ${isChatPage ? "app-fixed flex min-h-0 flex-1 flex-col overflow-hidden" : "app-scroll pb-4"}`}>
        <div className={`mx-auto flex w-full max-w-6xl flex-col md:h-full md:min-h-0 ${isChatPage ? "min-h-0 flex-1" : ""}`}>
          {title && <h1 className="sr-only">{title}</h1>}
          {offline && (
            <p role="status" className="mb-2 flex items-center gap-2 rounded-xl bg-owe-soft px-3.5 py-2.5 text-body text-owe md:shrink-0">
              <WifiOff className="h-4 w-4 shrink-0" aria-hidden />
              You&rsquo;re offline. Saved data still shows; adding or changing anything needs a connection.
            </p>
          )}
          {children}
        </div>
      </main>

      {/* Mobile bottom nav */}
      <nav aria-label="Main" className="mobile-nav relative z-40 grid grid-cols-5 border-t border-line bg-card md:hidden">
        {MOBILE_NAV.slice(0, 2).map((item) => (
          <MobileNavLink key={item.href} {...item} active={isActive(item.href)} count={item.badge ? unread[item.badge] : 0} />
        ))}
        <button
          type="button"
          onClick={launchExpense}
          onPointerEnter={onAddExpense ? undefined : preloadShellModules}
          onFocus={onAddExpense ? undefined : preloadShellModules}
          aria-label="Add expense"
          disabled={offline}
          title={offline ? "You're offline. Reconnect to add an expense." : undefined}
          className="relative flex flex-col items-center gap-0.5 rounded-xl py-1.5 text-meta font-semibold text-accent-dark focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:text-ink-faint"
        >
          <span className={`-mt-6 flex h-12 w-12 items-center justify-center rounded-full border-4 border-paper transition-colors ${
            offline
              ? "bg-subtle text-ink-faint shadow-none ring-1 ring-line"
              : "bg-accent text-on-accent shadow-pop active:bg-accent-dark"
          }`}>
            <Plus className="h-5 w-5" />
          </span>
          Add
        </button>
        {MOBILE_NAV.slice(2).map((item) => (
          <MobileNavLink key={item.href} {...item} active={isActive(item.href)} count={item.badge ? unread[item.badge] : 0} />
        ))}
      </nav>

      {quickAdd.step !== "closed" && <QuickAddExpense
        step={quickAdd.step}
        groupId={quickAdd.groupId}
        groups={groupsData?.groups ?? null}
        groupsError={groupsError}
        onRetryGroups={reloadGroups}
        onPick={(groupId) => setQuickAdd({ step: "form", groupId })}
        onClose={() => setQuickAdd({ step: "closed", groupId: null })}
      />}
      <ConfirmHost />
    </div>
  );
}
