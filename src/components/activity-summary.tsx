"use client";

import { createElement } from "react";
import Link from "next/link";
import {
  Bell, HandCoins, Pencil, Receipt, RefreshCcw, Scale, Tag, Trash2, UserMinus, UserPlus, Users, type LucideIcon,
} from "lucide-react";
import { activityAfterActor } from "@/lib/activity";
import { useMe } from "@/lib/client";

export interface ActivitySummaryData {
  actorId: number;
  actorName: string;
  actionText: string;
  type?: string;
  payerId?: number | null;
  recipientId?: number | null;
}

const ACCENT = "bg-accent-soft text-accent";
const CORAL = "bg-owe-soft text-owe";
const EMERALD = "bg-owed-soft text-owed";
const QUIET = "bg-subtle text-ink-soft";

function activityBadge(type = ""): [LucideIcon, string] {
  if (type === "expense.edited") return [Pencil, ACCENT];
  if (type === "expense.deleted") return [Trash2, QUIET];
  if (type.startsWith("expense.")) return [Receipt, ACCENT];
  if (type.startsWith("settlement.")) return [HandCoins, EMERALD];
  if (type.startsWith("reminder.")) return [Bell, CORAL];
  if (type.startsWith("group_balance.")) return [Scale, ACCENT];
  if (type.startsWith("recurring.")) return [RefreshCcw, ACCENT];
  if (type.startsWith("unit.") || type.startsWith("group_unit.")) return [Tag, ACCENT];
  if (type === "friend.removed" || type === "group.member_removed") return [UserMinus, QUIET];
  if (type.startsWith("friend.") || type === "user.joined") return [UserPlus, ACCENT];
  return [Users, ACCENT];
}

export function ActivityIcon({ type }: { type?: string }) {
  const [icon, tone] = activityBadge(type);
  return (
    <span aria-hidden className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${tone}`}>
      {createElement(icon, { className: "h-4.5 w-4.5" })}
    </span>
  );
}

function quoteUnitNames(text: string): string {
  const quote = (name: string) => /^["“].*["”]$/.test(name) ? name : `"${name}"`;
  const added = /^(added|deleted) the unit (.+)$/i.exec(text);
  if (added) return `${added[1]} the unit ${quote(added[2])}`;
  const renamed = /^renamed the unit (.+?) to (.+)$/i.exec(text);
  if (renamed) return `renamed the unit ${quote(renamed[1])} to ${quote(renamed[2])}`;
  return text;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function secondPerson(text: string, name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return text;
  return text.replace(new RegExp(`\\b${escapeRegExp(trimmed)}\\b`, "g"), (match, offset: number, whole: string) => {
    const before = whole.slice(0, offset).trimEnd();
    const sentenceStart = before === "" || /[.!?]$/.test(before);
    return sentenceStart ? "You" : "you";
  });
}

export function ActivitySummary({ activity, meId, meName }: {
  activity: ActivitySummaryData;
  meId?: number;
  meName?: string;
}) {
  const me = useMe();
  const viewerId = meId ?? me?.id;
  const viewerName = meName ?? me?.displayName;
  const actionText = quoteUnitNames(activity.actionText);
  const rest = activityAfterActor({ ...activity, actionText, viewerId, viewerName });
  return (
    <p className="text-body leading-snug">
      <Link prefetch={false} href={`/people/${activity.actorId}`} className="font-semibold text-ink hover:text-accent-dark hover:underline">
        {activity.actorId === viewerId ? "You" : activity.actorName}
      </Link>
      <span className="text-ink-soft">{viewerName && activity.type !== "settlement.recorded" ? secondPerson(rest, viewerName) : rest}</span>
    </p>
  );
}
