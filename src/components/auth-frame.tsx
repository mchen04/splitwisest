"use client";

import { Wallet } from "lucide-react";

export function AuthFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-paper px-5 py-10 sm:py-16">
      <div className="rise-in w-full max-w-sm sm:max-w-md">
        <div className="mb-6 flex flex-col items-center gap-3">
          <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-accent text-on-accent shadow-card">
            <Wallet className="h-6 w-6" aria-hidden />
          </span>
          <span className="font-display text-section font-bold uppercase tracking-[0.22em] text-ink">Splitsies</span>
          <p className="text-pretty px-2 text-center text-body text-ink-soft [text-wrap:balance]">
            A private shared-expense ledger for friends — see who owes whom and settle up offline.
          </p>
        </div>
        <div className="rounded-2xl border border-line bg-card p-6 shadow-card sm:p-8">{children}</div>
        <p className="mt-5 text-pretty text-center text-body text-ink-soft [text-wrap:balance]">
          Not a payment app — settlements are records of payments made offline.
        </p>
      </div>
    </div>
  );
}
