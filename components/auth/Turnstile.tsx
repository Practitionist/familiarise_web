"use client";

import * as Sentry from "@sentry/nextjs";
import { useCallback, useEffect, useRef, useState } from "react";

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() ?? "";
// Loaded from this exact URL: Cloudflare breaks proxied or cached copies.
const SCRIPT_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileRenderOptions {
  sitekey: string;
  callback: (token: string) => void;
  "expired-callback": () => void;
  "error-callback": (code?: string) => void;
  "timeout-callback": () => void;
  appearance: "always" | "execute" | "interaction-only";
  "refresh-expired": "auto" | "manual" | "never";
  "refresh-timeout": "auto" | "manual" | "never";
  theme: "light";
  size: "normal" | "flexible" | "compact";
}

interface TurnstileApi {
  render(container: HTMLElement, options: TurnstileRenderOptions): string;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

/** A blocked script can hang instead of failing; past this the person is told. */
const SCRIPT_TIMEOUT_MS = 15_000;

let scriptLoad: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptLoad ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    // Forgets the script, so a retry asks Cloudflare again.
    const fail = (reason: string) => {
      clearTimeout(timer);
      scriptLoad = null;
      script.remove();
      reject(new Error(reason));
    };
    const timer = setTimeout(() => fail("script-timeout"), SCRIPT_TIMEOUT_MS);
    script.onload = () => {
      if (!window.turnstile) return fail("script-without-api");
      clearTimeout(timer);
      resolve(window.turnstile);
    };
    script.onerror = () => fail("script-blocked");
    document.head.appendChild(script);
  });
  return scriptLoad;
}

type TurnstileStatus = "checking" | "ready" | "error" | "timeout";

const REPORT_AFTER_FAILURES = 2;
let failures = 0;

/** Once per page load, when it fails again: a log, which does not draw on the error quota. */
function countFailure(reason: string): void {
  failures += 1;
  if (failures !== REPORT_AFTER_FAILURES) return;
  Sentry.logger.warn("AUTH_CAPTCHA_WIDGET_FAILED", { reason });
}

export interface TurnstileHandle {
  /** False when no site key is configured; the server then checks nothing. */
  enabled: boolean;
  token: string | null;
  status: TurnstileStatus;
  /** Callback ref: the widget renders once its container is in the DOM. */
  containerRef: (node: HTMLDivElement | null) => void;
  /** Tokens are single-use: call after every submit, failed ones included. */
  reset: () => void;
  /** Loads the check again from the start, after it failed or timed out. */
  retry: () => void;
}

/** One explicit-render Turnstile widget; spread `captchaHeaders(handle)` into the auth call or the fetch headers. */
export function useTurnstile(): TurnstileHandle {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const widgetId = useRef<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [status, setStatus] = useState<TurnstileStatus>("checking");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!SITE_KEY || !container) return;
    let cancelled = false;
    loadTurnstile()
      .then((turnstile) => {
        if (cancelled) return;
        widgetId.current = turnstile.render(container, {
          sitekey: SITE_KEY,
          callback: (issued) => {
            setToken(issued);
            setStatus("ready");
          },
          "expired-callback": () => setToken(null),
          "error-callback": (code) => {
            countFailure(`widget-${code ?? "unknown"}`);
            setToken(null);
            setStatus("error");
          },
          "timeout-callback": () => {
            setToken(null);
            setStatus("timeout");
          },
          appearance: "interaction-only",
          "refresh-expired": "auto",
          "refresh-timeout": "manual",
          theme: "light",
          size: "flexible",
        });
      })
      .catch((failure: Error) => {
        if (cancelled) return;
        countFailure(failure.message);
        setStatus("error");
      });
    return () => {
      cancelled = true;
      if (widgetId.current && window.turnstile) {
        window.turnstile.remove(widgetId.current);
      }
      widgetId.current = null;
    };
  }, [container, attempt]);

  const reset = useCallback(() => {
    setToken(null);
    setStatus("checking");
    if (widgetId.current && window.turnstile) {
      window.turnstile.reset(widgetId.current);
    }
  }, []);

  const retry = useCallback(() => {
    setToken(null);
    setStatus("checking");
    setAttempt((n) => n + 1);
  }, []);

  return {
    enabled: SITE_KEY !== "",
    token,
    status,
    containerRef: setContainer,
    reset,
    retry,
  };
}

/** The header Better Auth's captcha plugin and /api/contact read; empty when Turnstile is off. */
export function captchaHeaders(
  handle: TurnstileHandle,
): Record<string, string> {
  return handle.enabled && handle.token
    ? { "x-captcha-response": handle.token }
    : {};
}

/** True when the form should hold the request until the check has a token. */
export function awaitingCaptcha(handle: TurnstileHandle): boolean {
  return handle.enabled && !handle.token;
}

const STATUS_COPY: Record<TurnstileStatus, string> = {
  checking: "Checking your browser…",
  ready: "Security check complete.",
  error:
    "The security check could not load. A privacy extension or network filter may be blocking challenges.cloudflare.com.",
  timeout: "The security check ran out of time.",
};

/** The widget plus a polite live region; renders nothing when Turnstile is off. */
export function TurnstileWidget({ handle }: { handle: TurnstileHandle }) {
  const group = useRef<HTMLDivElement>(null);
  if (!handle.enabled) return null;
  const failed = handle.status === "error" || handle.status === "timeout";
  return (
    <div
      ref={group}
      tabIndex={-1}
      className="mt-4 grid gap-1 focus:outline-none"
      aria-label="Security check"
      role="group"
    >
      <div ref={handle.containerRef} />
      <p
        aria-live="polite"
        className={
          failed ? "text-xs text-red-700" : "text-xs text-muted-foreground"
        }
      >
        {STATUS_COPY[handle.status]}
      </p>
      {failed && (
        <button
          type="button"
          className="min-h-11 justify-self-start font-bold underline underline-offset-4"
          onClick={() => {
            // The button goes away, so the keyboard stays with the check.
            group.current?.focus();
            handle.retry();
          }}
        >
          Try the check again
        </button>
      )}
    </div>
  );
}
