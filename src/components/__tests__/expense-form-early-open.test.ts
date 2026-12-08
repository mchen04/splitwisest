// @vitest-environment jsdom

import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { amountInputToCents } from "@/lib/client";
import { ExpenseForm, canPersistExpenseDraft, loadedExpenseFields } from "../expense-form";
import type { ExpenseFields } from "../expense-draft";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client")>();
  return {
    ...actual,
    useApiData: () => ({
      data: null,
      error: null,
      status: null,
      settled: true,
      reload: () => {},
      reloadFresh: () => {},
      reloadFreshCoalesced: () => {},
    }),
  };
});

type FormProps = Parameters<typeof ExpenseForm>[0];

function renderForm(overrides: Partial<FormProps> = {}) {
  return renderToStaticMarkup(createElement(ExpenseForm, {
    groupId: 3,
    groupName: "",
    groupCurrency: "",
    members: [],
    meId: 0,
    open: true,
    onClose: () => {},
    onSaved: () => {},
    dataLoading: true,
    dataError: null,
    onRetryData: () => {},
    ...overrides,
  }));
}

function inputTag(html: string, id: string) {
  return html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0] ?? "";
}

function currencySelect(html: string) {
  return html.match(/<select[^>]*aria-label="Currency"[^>]*>[\s\S]*?<\/select>/)?.[0] ?? "";
}

function submitButton(html: string) {
  return html.match(/<button[^>]*type="submit"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
}

const typed: ExpenseFields = {
  title: "Sushi",
  amount: "1234",
  currency: "",
  unitId: null,
  date: "2026-12-08",
  payerId: 0,
  categoryId: 9,
  notes: "with the team",
  showDetails: true,
  method: "equal",
  selected: [],
  values: {},
  items: [],
  taxEnabled: false,
  taxRate: "7.25",
  tipEnabled: false,
  tipRate: "20",
};

describe("expense form opens before group data arrives", () => {
  it("renders the amount and description immediately with loading placeholders and a disabled save", () => {
    const html = renderForm({ groupCurrency: "JPY" });
    const amountInput = inputTag(html, "expense-amount");
    const titleInput = inputTag(html, "expense-title");
    const currency = currencySelect(html);

    expect(amountInput).not.toBe("");
    expect(amountInput).not.toContain(' disabled=""');
    expect(amountInput).not.toContain("readonly");
    expect(titleInput).not.toBe("");
    expect(titleInput).not.toContain(' disabled=""');
    expect(html).toContain('aria-label="Description"');
    expect(html).toContain('aria-label="Date"');
    expect(html).toContain("Loading group members…");
    expect(html).toContain("Loading group details…");
    expect(currency).toContain("Loading…");
    expect(currency).toContain('disabled=""');
    expect(currency).not.toMatch(/<option[^>]*selected[^>]*>USD<\/option>/);
    expect(submitButton(html)).toContain("disabled");
    expect(submitButton(html)).toContain("Add expense");
  });

  it("keeps drafts off for meId 0 and while loading", () => {
    expect(canPersistExpenseDraft(0, false)).toBe(false);
    expect(canPersistExpenseDraft(0, true)).toBe(false);
    expect(canPersistExpenseDraft(9, true)).toBe(false);
    expect(canPersistExpenseDraft(9, false)).toBe(true);
  });

  it("preserves typed values and hydrates real JPY group data when loading ends", () => {
    const members = [
      { id: 42, displayName: "Me" },
      { id: 7, displayName: "Sam" },
    ];
    const hydrated = loadedExpenseFields(typed, "JPY", 42, members);

    expect(hydrated.title).toBe("Sushi");
    expect(hydrated.amount).toBe("1234");
    expect(hydrated.notes).toBe("with the team");
    expect(hydrated.date).toBe("2026-12-08");
    expect(hydrated.categoryId).toBe(9);
    expect(hydrated.method).toBe("equal");
    expect(hydrated.showDetails).toBe(true);
    expect(hydrated.currency).toBe("JPY");
    expect(hydrated.currency).not.toBe("USD");
    expect(hydrated.payerId).toBe(42);
    expect(hydrated.selected).toEqual([42, 7]);
    expect(amountInputToCents(hydrated.amount)).toBe(123400);
    expect(canPersistExpenseDraft(hydrated.payerId, false)).toBe(true);
  });

  it("shows a data error with retry and keeps save disabled", () => {
    const html = renderForm({ dataError: "You are not a member of this group" });

    expect(html).toContain("You are not a member of this group");
    expect(html).toContain("Try again");
    expect(submitButton(html)).toContain("disabled");
  });

  it("prefers the data error over the loading note", () => {
    const html = renderForm({ dataLoading: false, dataError: "Group not found" });

    expect(html).toContain("Group not found");
    expect(html).not.toContain("Loading group details…");
    expect(submitButton(html)).toContain("disabled");
  });

  it("survives the dataLoading true to false transition with a typed amount", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const members = [
      { id: 1, displayName: "Me" },
      { id: 2, displayName: "Sam" },
    ];
    const loadingProps: FormProps = {
      groupId: 3,
      groupName: "",
      groupCurrency: "",
      members: [],
      meId: 0,
      open: true,
      onClose: () => {},
      onSaved: () => {},
      dataLoading: true,
      dataError: null,
      onRetryData: () => {},
    };
    const loadedProps: FormProps = {
      ...loadingProps,
      groupName: "Trip",
      groupCurrency: "JPY",
      members,
      meId: 1,
      dataLoading: false,
    };
    let thrown: unknown = null;

    try {
      await act(async () => {
        root.render(createElement(ExpenseForm, loadingProps));
      });

      const amountInput = container.querySelector<HTMLInputElement>("#expense-amount");
      expect(amountInput).not.toBeNull();

      await act(async () => {
        const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setValue?.call(amountInput, "12.34");
        amountInput?.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(container.querySelector<HTMLInputElement>("#expense-amount")?.value).toBe("12.34");

      await act(async () => {
        root.render(createElement(ExpenseForm, loadedProps));
      });

      const currencySelect = container.querySelector<HTMLSelectElement>('select[aria-label="Currency"]');
      const payerSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Paid by"]');
      const participants = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"][aria-label]')];
      const saveButton = container.querySelector<HTMLButtonElement>('button[type="submit"]');

      expect(container.querySelector<HTMLInputElement>("#expense-amount")?.value).toBe("12.34");
      expect(currencySelect?.value).toBe("JPY");
      expect(payerSelect?.value).toBe("1");
      expect(participants.map((input) => input.getAttribute("aria-label"))).toEqual(["Me", "Sam"]);
      expect(participants.every((input) => input.checked)).toBe(true);
      expect(saveButton?.disabled).toBe(false);
      expect(saveButton?.textContent).toContain("Add expense");
    } catch (error) {
      thrown = error;
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }

    expect(thrown).toBeNull();
  });
});
