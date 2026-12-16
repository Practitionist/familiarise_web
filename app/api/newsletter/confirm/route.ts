/**
 * The double opt-in landing, clicked from an email client, so it answers with
 * a small self-contained HTML page rather than JSON.
 *
 * GET  — shows a "Confirm subscription" button and changes nothing, so a mail
 *        scanner that follows the link subscribes no one.
 * POST — the button: the same signed link, the same expiry, subscribes.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest } from "next/server";
import {
  confirmLinkState,
  confirmSubscription,
} from "@/lib/newsletter/service";
import { getAppUrl } from "@/lib/url";

function page(
  title: string,
  body: string,
  status: number,
  confirmAction?: string,
): Response {
  return new Response(resultHtml(title, body, confirmAction), {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

const PAGES = {
  incomplete: [
    "Link incomplete",
    "That confirmation link is missing information. Try signing up again.",
    400,
  ],
  expired: [
    "Link expired",
    "This confirmation link is no longer valid — they expire after 48 hours. Sign up again and we will send a fresh one.",
    400,
  ],
  already: [
    "Already confirmed",
    "You are already subscribed to the newsletter. Nothing more to do.",
    200,
  ],
  confirmed: [
    "You are subscribed",
    "Thanks for confirming. We will email you product news and launch updates; every email has an unsubscribe link.",
    200,
  ],
  failed: [
    "Something went wrong",
    "We could not confirm your subscription right now. Please try the link again in a moment.",
    500,
  ],
} as const;

const show = (key: keyof typeof PAGES) => {
  const [title, body, status] = PAGES[key];
  return page(title, body, status);
};

function linkOf(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const email = searchParams.get("email");
  const token = searchParams.get("token");
  const issuedAt = Number(searchParams.get("issued"));
  return email && token ? { email, token, issuedAt } : null;
}

function failed(error: unknown, op: string): Response {
  Sentry.captureException(
    error instanceof Error ? error : new Error(String(error)),
    { tags: { subsystem: "newsletter" } },
  );
  console.error(`[newsletter/confirm:${op}]`, error);
  return show("failed");
}

export async function GET(request: NextRequest): Promise<Response> {
  const link = linkOf(request);
  if (!link) return show("incomplete");
  try {
    const state = await confirmLinkState(link);
    if (state === "INVALID") return show("expired");
    if (state === "ALREADY_CONFIRMED") return show("already");
    const action = `${getAppUrl()}/api/newsletter/confirm?email=${encodeURIComponent(
      link.email,
    )}&issued=${link.issuedAt}&token=${encodeURIComponent(link.token)}`;
    return page(
      "Confirm your subscription",
      "Press the button to start receiving the Familiarise newsletter.",
      200,
      action,
    );
  } catch (error) {
    return failed(error, "get");
  }
}

export async function POST(request: NextRequest): Promise<Response> {
  const link = linkOf(request);
  if (!link) return show("incomplete");
  try {
    const result = await confirmSubscription(link);
    if (result.outcome === "INVALID") return show("expired");
    if (result.outcome === "ALREADY_CONFIRMED") return show("already");
    return show("confirmed");
  } catch (error) {
    return failed(error, "post");
  }
}

const escapeAttr = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

function resultHtml(
  title: string,
  body: string,
  confirmAction?: string,
): string {
  const cta = confirmAction
    ? `<form method="post" action="${escapeAttr(confirmAction)}" style="margin:0"><button type="submit" style="cursor:pointer;border:0;background:#000;color:#fff;padding:12px 20px;border-radius:5px;font-size:15px">Confirm subscription</button></form>`
    : `<a href="${getAppUrl()}" style="display:inline-block;background:#000;color:#fff;padding:12px 20px;border-radius:5px;text-decoration:none;font-size:15px">Go to Familiarise</a>`;
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>${title} — Familiarise</title>
  </head>
  <body style="margin:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',sans-serif">
    <div style="max-width:520px;margin:0 auto;padding:64px 20px">
      <div style="background:#fff;border-radius:8px;padding:32px">
        <h1 style="margin:0 0 12px;font-size:24px;color:#111">${title}</h1>
        <p style="margin:0 0 24px;font-size:16px;line-height:1.5;color:#444">${body}</p>
        ${cta}
      </div>
    </div>
  </body>
</html>`;
}
