"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, ApiClientError } from "@/lib/client";
import { Button, Field, Input, ErrorNote } from "@/components/ui";
import { AuthFrame } from "@/components/auth-frame";
import { HelpLink } from "@/components/help-link";

export default function LoginPage() {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const usernameRef = useRef<HTMLInputElement>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/api/auth/login", { body: { username, password } });
      const next = new URLSearchParams(window.location.search).get("next") ?? "";
      router.push(/^\/notifications(?:\/\d+)?$/.test(next) ? next : "/");
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : "Could not log in");
      setBusy(false);
      usernameRef.current?.focus();
    }
  }

  return (
    <AuthFrame>
      <h1 className="text-title font-semibold tracking-tight text-ink">Welcome back</h1>
      <p className="mt-1 text-body text-ink-soft">Log in to pick up where your group left off.</p>
      <form onSubmit={submit} className="mt-6 space-y-4">
        <Field label="Username">
          <Input
            ref={usernameRef}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoFocus
            required
            aria-invalid={error ? true : undefined}
          />
        </Field>
        <Field label="Password">
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
            aria-invalid={error ? true : undefined}
          />
        </Field>
        <ErrorNote message={error} />
        <Button type="submit" busy={busy} className="w-full">
          Log in
        </Button>
      </form>
      <div className="mt-6 flex items-center justify-between gap-3 border-t border-line pt-5 text-body">
        <Link href="/recover" className="whitespace-nowrap font-medium text-accent hover:text-accent-dark">
          Forgot password?
        </Link>
        <Link href="/signup" className="whitespace-nowrap font-semibold text-accent hover:text-accent-dark">
          Create account
        </Link>
      </div>
      <p className="mt-4 text-center text-body text-ink-soft">
        Trouble signing in? <HelpLink className="font-semibold text-accent hover:text-accent-dark">Get help</HelpLink>
      </p>
    </AuthFrame>
  );
}
