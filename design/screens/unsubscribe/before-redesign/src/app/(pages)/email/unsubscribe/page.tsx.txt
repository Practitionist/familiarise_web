import type { Metadata } from "next";
import Link from "next/link";
import { MailX } from "lucide-react";
import { BrandWordmark } from "@/components/brand/BrandWordmark";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { goHref } from "@/lib/dashboard/go";
import { EMAIL_CATEGORY_COLUMN } from "@/lib/email/preferences";
import { signedLink, signedLinkQuery } from "@/lib/email/unsubscribe";
import { SERVICE_EMAILS_PHRASE } from "@/lib/notifications/required-notices";
import {
  CATEGORY_SWITCH,
  ONE_SWITCH,
  capitalise,
} from "@/lib/notifications/switch-labels";

export const metadata: Metadata = {
  title: "Email notifications — Familiarise",
  robots: { index: false, follow: false },
};

// The landing page behind the footer's "Unsubscribe" link. The GET that
// brought the reader here flipped nothing (scanners prefetch links); the forms
// POST to the API, which answers a browser with a 303 back here.
type SearchParams = Promise<{
  u?: string | string[];
  c?: string | string[];
  t?: string | string[];
  error?: string | string[];
  old?: string | string[];
  done?: string | string[];
  resubscribed?: string | string[];
}>;

const STILL_SENT = `${capitalise(SERVICE_EMAILS_PHRASE)} for your own bookings still arrive by email, as do account, security and other required notices.`;

function pageTitle(state: {
  label: string | null;
  old: boolean;
  done: boolean;
  resubscribed: boolean;
}): string {
  const { label, old, done, resubscribed } = state;
  if (!label) {
    return old
      ? "This link no longer turns off email"
      : "This link is not valid";
  }
  if (resubscribed) return `${label} notifications are back on`;
  if (done) return `${label} notifications are off`;
  return `Turn off ${label} notifications`;
}

function first(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

export default async function EmailUnsubscribePage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  const done = first(params.done) === "1";
  const resubscribed = first(params.resubscribed) === "1";
  const old = first(params.old) === "1";
  const link =
    first(params.error) === "1"
      ? null
      : signedLink(
          new URLSearchParams({
            u: first(params.u),
            c: first(params.c),
            t: first(params.t),
          }),
        );
  const label = link
    ? `“${CATEGORY_SWITCH[EMAIL_CATEGORY_COLUMN[link.category]].label}”`
    : null;
  const query = link ? `?${signedLinkQuery(link)}` : "";
  const title = pageTitle({ label, old, done, resubscribed });

  return (
    <section className="w-full">
      <div className="container mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="mb-8 flex h-9 items-center justify-center">
          <BrandWordmark size="md" />
        </div>
        <div className="text-center mb-12">
          <div className="flex justify-center mb-4">
            <MailX className="h-16 w-16 text-foreground" />
          </div>
          <h1 className="text-fluid-4xl md:text-fluid-5xl font-bold tracking-tight mb-4">
            Email notifications
          </h1>
        </div>

        <div className="max-w-xl mx-auto">
          <Card className="shadow-elevation-1">
            <CardHeader>
              <CardTitle className="text-fluid-2xl">{title}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-6">
              {label && resubscribed && (
                <p className="text-muted-foreground">
                  {label} notifications will reach you again, as your other
                  notification settings allow.
                </p>
              )}
              {label && done && !resubscribed && (
                <>
                  <p className="text-muted-foreground">
                    You will no longer receive {label} emails. {STILL_SENT}
                  </p>
                  <p className="text-muted-foreground">
                    {ONE_SWITCH.after(label)}
                  </p>
                  <form
                    method="post"
                    action={`/api/notifications/resubscribe${query}`}
                  >
                    <Button type="submit" variant="outline">
                      Turn them back on
                    </Button>
                  </form>
                </>
              )}
              {label && !done && !resubscribed && (
                <>
                  <p className="text-muted-foreground">
                    This turns off {label} emails for your account. Your other
                    notification settings stay as they are. {STILL_SENT}
                  </p>
                  <p className="text-muted-foreground">
                    {ONE_SWITCH.before(label)}
                  </p>
                  <form
                    method="post"
                    action={`/api/notifications/unsubscribe${query}`}
                  >
                    <Button type="submit" variant="night">
                      Turn off {label} notifications
                    </Button>
                  </form>
                </>
              )}
              {!label && old && (
                <p className="text-muted-foreground">
                  This link is from an older email and no longer changes what we
                  send you. You can choose each kind of notification in your
                  Settings.
                </p>
              )}
              {!label && !old && (
                <p className="text-muted-foreground">
                  This link is not valid. It may have been altered on the way
                  here. You can still change what we send you from your
                  Settings.
                </p>
              )}
              <p className="text-sm">
                {/* The go resolver opens the viewer's own Settings ›
                    Notifications, after sign-in if needed. */}
                <Link
                  href={goHref("auto", "settings/notifications")}
                  className="underline underline-offset-4"
                >
                  Manage notification preferences
                </Link>
              </p>
            </CardContent>
          </Card>
        </div>
      </div>
    </section>
  );
}
