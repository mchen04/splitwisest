import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import LoginPage from "@/app/login/page";
import RecoverPage from "@/app/recover/page";
import SettingsPage from "@/app/settings/page";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
// The shell needs a running router and session; only the Settings content is under test.
vi.mock("@/components/shell", () => ({ AppShell: ({ children }: { children: ReactNode }) => children }));

// Intent: the ask for a way to send a help request from the app, as approved: Get help on Settings,
// sign-in and recovery opens the board's private form in a new tab and sends nothing about the account.
const screens: [string, ComponentType][] = [["Settings", SettingsPage], ["sign-in", LoginPage], ["recovery", RecoverPage]];

describe("Get help", () => {
  it.each(screens)("on %s opens the private Splitsies form in a new tab without a referrer", (_, Screen) => {
    const link = renderToStaticMarkup(createElement(Screen)).match(/<a ([^>]*)>\s*Get help\s*<\/a>/)?.[1] ?? "";
    expect(link).toContain('href="https://mchen-feedback.vercel.app/new?project=splitwisest&amp;private=1"');
    expect(link).toContain('target="_blank"');
    expect(link).toContain('rel="noopener noreferrer"');
  });
});
