"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Bell, ChevronDown, Smartphone, type LucideIcon } from "lucide-react";
import { api, fmtTime, useMe, useSync } from "@/lib/client";
import { NOTIFICATION_CATEGORIES, type NotificationPreferences, type NotificationSettings } from "@/lib/notification-types";
import { devicePushStatus, disablePush, enablePush, type DevicePushStatus } from "@/lib/push-client";
import { Button, Card, CardHeader, ErrorNote, HeaderLink } from "./ui";

const STATUS_TEXT: Record<"on" | "off", string> = {
  on: "Notifications are on for this device.",
  off: "Notifications are off for this device.",
};

const ACTIVE_STATUS: Record<"on" | "off", {
  title: string;
  description: string;
  icon: LucideIcon;
  tone: "neutral";
}> = {
  on: {
    title: STATUS_TEXT.on.replace(/\.$/, ""),
    description: "Alerts can arrive on this device.",
    icon: Bell,
    tone: "neutral",
  },
  off: {
    title: STATUS_TEXT.off.replace(/\.$/, ""),
    description: "Turn notifications on to receive alerts on this device.",
    icon: Bell,
    tone: "neutral",
  },
};

const INACTIVE_STATUS: Record<"denied" | "unsupported" | "unavailable" | "development" | "install", {
  title: string;
  description: string;
  icon: LucideIcon;
  tone: "danger" | "neutral";
}> = {
  denied: {
    title: "Notifications are blocked",
    description: "Open site settings in your browser address bar, set Notifications to Allow, then reload this page.",
    icon: AlertTriangle,
    tone: "danger",
  },
  unsupported: {
    title: "Push isn't supported in this browser",
    description: "Your notification inbox still works here.",
    icon: Bell,
    tone: "neutral",
  },
  unavailable: {
    title: "Push notifications aren't available yet",
    description: "Your notification inbox still works here.",
    icon: Bell,
    tone: "neutral",
  },
  development: {
    title: "Notifications are off in this preview",
    description: "Use the hosted app to turn them on. The notification inbox still works here.",
    icon: Bell,
    tone: "neutral",
  },
  install: {
    title: "Add Splitsies to your Home Screen",
    description: "In Safari, tap Share → Add to Home Screen, then open that app to turn on notifications.",
    icon: Smartphone,
    tone: "neutral",
  },
};

function Switch({ checked, disabled, label, labelledBy, onChange }: {
  checked: boolean;
  disabled?: boolean;
  label?: string;
  labelledBy?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="inline-flex shrink-0 items-center rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:pointer-events-none"
    >
      <span aria-hidden className={`relative h-6 w-10 rounded-full transition-colors ${disabled ? "bg-line-strong" : checked ? "bg-accent" : "bg-line-strong"}`}>
        <span className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-card shadow transition-transform ${checked ? "translate-x-4" : ""}`} />
      </span>
    </button>
  );
}

export function NotificationSettingsCard() {
  const me = useMe();
  const [data, setData] = useState<NotificationSettings | null>(null);
  const [device, setDevice] = useState<{ status: DevicePushStatus; id: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [testId, setTestId] = useState<number | null>(null);
  const [testOpen, setTestOpen] = useState(false);
  const reload = useCallback(async () => {
    const next = await api<NotificationSettings>("/api/notification-settings");
    setData(next);
    setDevice(await devicePushStatus(next.publicKey));
  }, []);
  useEffect(() => {
    const refresh = () => {
      if (!document.hidden) void reload().catch(() => setError("Could not load notification settings. Try again."));
    };
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [reload]);

  const pendingTest = useRef<number | null>(null);
  useEffect(() => () => { pendingTest.current = null; }, [testId]);
  useSync(testId ? () => {
    if (pendingTest.current === testId) return;
    pendingTest.current = testId;
    void api<{ state: string; attempts: number }>(`/api/push/test?id=${testId}`)
      .then((result) => {
        if (pendingTest.current !== testId) return;
        if (result.state === "sent") {
          setNotice("Push service accepted the test. Confirm arrival and tap it on this device."); setTestId(null);
        } else if (result.state === "failed" || result.state === "skipped") {
          setError("The test could not reach this device. Turn notifications off and on, then try again."); setTestId(null);
        } else if (result.attempts > 0) setNotice("The test is waiting for delivery. It will retry automatically.");
      })
      .catch(() => {})
      .finally(() => { if (pendingTest.current === testId) pendingTest.current = null; });
  } : undefined, true);

  async function act(work: () => Promise<unknown>, success: string) {
    if (busy) return;
    setBusy(true); setError(null); setNotice("");
    try { await work(); await reload(); setNotice(success); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not save notifications. Try again."); }
    finally { setBusy(false); }
  }
  function preference(patch: Partial<NotificationPreferences>) {
    if (busy) return;
    void (async () => {
      setBusy(true); setError(null); setNotice("");
      try {
        setData(await api<NotificationSettings>("/api/notification-settings", { method: "PATCH", body: patch }));
        setNotice("Preferences saved.");
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not save notifications. Try again.");
      } finally {
        setBusy(false);
      }
    })();
  }
  function test(delaySeconds: 0 | 15) {
    if (busy) return;
    void (async () => {
      setBusy(true); setError(null); setNotice("");
      try {
        const result = await api<{ id: number }>("/api/push/test", { body: { subscriptionId: device?.id, delaySeconds } });
        setTestId(result.id);
        setNotice(delaySeconds ? "Test queued for 15 seconds from now. Leave the app, then tap the notification when it arrives."
          : "Test queued. Confirm it appears on this device, then tap it.");
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not save notifications. Try again.");
      } finally {
        setBusy(false);
      }
    })();
  }
  const statusCallout = device && device.status !== "on" && device.status !== "off" ? INACTIVE_STATUS[device.status] : null;
  const activeStatus = device && (device.status === "on" || device.status === "off") ? ACTIVE_STATUS[device.status] : null;
  const deviceStatus = activeStatus ?? statusCallout;
  const statusText = device === null ? "Checking this device…" : null;
  const StatusIcon = deviceStatus?.icon ?? Bell;

  return <section id="notifications" data-push-status={device?.status ?? "loading"}><Card>
    <CardHeader title={<span className="flex items-center gap-2.5">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-dark" aria-hidden><Bell className="h-4 w-4" /></span>
      Notifications
    </span>}
      action={<HeaderLink href="/notifications">Open inbox</HeaderLink>} />
    <div className="space-y-3 px-4 py-4">
      <div className="space-y-3">
        {deviceStatus ? (
          <div role={deviceStatus.tone === "danger" ? "alert" : "status"} className={`rounded-xl border px-3.5 py-3 text-body ${deviceStatus.tone === "danger" ? "border-danger/30 bg-danger-soft text-danger" : "border-line bg-subtle/60 text-ink-soft"}`}>
            <p className={`flex items-center gap-2 font-semibold ${deviceStatus.tone === "danger" ? "" : "text-ink"}`}><StatusIcon className="h-4 w-4 shrink-0" aria-hidden /> {deviceStatus.title}</p>
            <p className={`mt-1 ${deviceStatus.tone === "danger" ? "" : "text-ink-soft"}`}>{deviceStatus.description}</p>
            {device?.status === "denied" && <Button variant="secondary" size="sm" className="mt-2" disabled={busy} onClick={() => void act(reload, "Checked notification permission.")}>Check again</Button>}
          </div>
        ) : (
          <p className="text-body text-ink-soft" role="status">{statusText}</p>
        )}
        <p className="text-meta text-ink-faint">Alerts hide names, messages, and amounts. Open Splitsies to see the details.</p>
        {device?.status === "off" && data?.publicKey && me && <Button className="w-full sm:w-auto" disabled={busy} onClick={() => {
          // act calls work synchronously, so Safari still sees the user's tap.
          void act(() => enablePush(data.publicKey!, me.id), "Notifications are on for this device.");
        }}>Turn on notifications</Button>}
        {device?.status === "on" && <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" className="w-full sm:w-auto" disabled={busy} onClick={() => void act(() => disablePush(device.id), "Notifications are off for this device.")}>Turn off this device</Button>
            <Button type="button" variant="secondary" className="w-full sm:w-auto" aria-expanded={testOpen} onClick={() => setTestOpen((open) => !open)}>
              Test notifications
              <ChevronDown className={`h-4 w-4 transition-transform ${testOpen ? "rotate-180" : ""}`} aria-hidden />
            </Button>
          </div>
          {testOpen && <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => test(0)}>Send test</Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => test(15)}>Test in 15 seconds</Button>
          </div>}
        </div>}
      </div>
      {data && <fieldset className="space-y-1 border-t border-line pt-3" disabled={busy}>
        <legend className="sr-only">Account-wide preferences</legend>
        <p className="flex flex-wrap items-center gap-2 px-3 text-body font-semibold text-ink">
          Account-wide preferences
          {statusCallout && <span className="inline-flex items-center rounded-full bg-subtle px-2.5 py-0.5 text-meta font-semibold text-ink-soft">Not active on this device</span>}
        </p>
        <p className="px-3 pb-1 text-meta text-ink-faint">
          {statusCallout ? "Saved for your other devices — alerts won't arrive here." : "Saved for devices where notifications are turned on."}
        </p>
        <div className="flex min-h-11 items-center justify-between gap-3 rounded-xl bg-subtle/60 px-3 text-body font-semibold text-ink">
          <span id="push-all-devices">Push notifications on all devices</span>
          <Switch checked={data.preferences.pushEnabled} labelledBy="push-all-devices"
            onChange={(checked) => preference({ pushEnabled: checked })} />
        </div>
        <p className="px-3 pb-2 pt-1 text-meta text-ink-faint">Choose which alerts reach your devices. All activity stays in your notification inbox for 90 days.</p>
        {Object.entries(NOTIFICATION_CATEGORIES).map(([key, label]) => <div key={key} className={`flex min-h-11 items-center justify-between gap-3 border-b border-line px-3 text-body last:border-0 ${data.preferences.pushEnabled ? "text-ink-soft" : "text-ink-faint"}`}>
          <span id={`push-category-${key}`}>{label}</span>
          <Switch checked={data.preferences.categories[key as keyof typeof NOTIFICATION_CATEGORIES]}
            disabled={!data.preferences.pushEnabled} labelledBy={`push-category-${key}`}
            onChange={(checked) => preference({ categories: { ...data.preferences.categories, [key]: checked } })} />
        </div>)}
      </fieldset>}
      {!!data?.devices.length && <div className="space-y-2 border-t border-line pt-3">
        <p className="text-body font-semibold text-ink">Your devices</p>
        {data.devices.map((d) => <div key={d.id} className="flex items-center gap-3 text-body">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-subtle text-ink-soft"><Smartphone className="h-4 w-4" aria-hidden /></span>
          <div className="min-w-0 flex-1"><p className="truncate text-ink">{d.label}{d.id === device?.id ? " · This device" : ""}</p><p className="text-meta text-ink-faint">Last connected {fmtTime(d.updatedAt)}</p></div>
          <Button variant="ghost" disabled={busy} aria-label={`Remove ${d.label}${d.id === device?.id ? " on this device" : " device"}`}
            onClick={() => void act(() => d.id === device?.id ? disablePush(d.id)
              : api("/api/push/subscriptions", { method: "DELETE", body: { id: d.id } }), "Device removed.")}>Remove</Button>
        </div>)}
      </div>}
      <ErrorNote message={error} />
      {error && <Button variant="secondary" disabled={busy} onClick={() => void act(reload, "Settings refreshed.")}>Try again</Button>}
      {notice && <p role="status" className="rounded-xl bg-accent-soft px-3.5 py-2.5 text-body text-accent-dark">{notice}</p>}
    </div>
  </Card></section>;
}
