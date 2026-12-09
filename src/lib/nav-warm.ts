import { apiCached, warmEphemeralRead } from "./client";

const NAV_WARM_PATHS: Record<string, readonly string[]> = {
  "/expenses": ["/api/expenses?limit=50"],
  "/activity": ["/api/activity?limit=50"],
  "/chat": ["/api/conversations"],
  "/notifications": ["/api/notifications?unread=0"],
  "/groups": ["/api/groups"],
  "/balances": ["/api/friends"],
};

type NavClick = {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  button: number;
};

export function navWarmPaths(href: string): readonly string[] {
  const pathname = href.split(/[?#]/)[0];
  const group = pathname.match(/^\/groups\/(\d+)$/);
  if (group) return [`/api/groups/${group[1]}`, `/api/groups/${group[1]}/expenses?limit=50`];
  return NAV_WARM_PATHS[pathname] ?? [];
}

export function warmNavOnClick(event: NavClick, href: string): void {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  for (const path of navWarmPaths(href)) {
    if (path.startsWith("/api/notifications")) void warmEphemeralRead(path).catch(() => {});
    else void apiCached(path).catch(() => {});
  }
}
