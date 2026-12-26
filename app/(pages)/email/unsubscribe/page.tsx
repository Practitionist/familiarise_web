import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { BrandWordmark } from "@/components/brand/BrandWordmark";
import {
  OUTLINE,
  PRIMARY,
  TEXT_LINK,
} from "@/components/explore/details/styles";
import {
  TASK_TITLE,
  TaskActions,
  TaskColumn,
} from "@/components/marketing/Reading";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { goHref } from "@/lib/dashboard/go";
import { EMAIL_CATEGORY_COLUMN } from "@/lib/email/preferences";
import { signedLink, signedLinkQuery } from "@/lib/email/unsubscribe";
import { SERVICE_EMAILS_PHRASE } from "@/lib/notifications/required-notices";
import {
  CATEGORY_SWITCH,
  ONE_SWITCH,
  capitalise,
} from "@/lib/notifications/switch-labels";
import { cn } from "@/utils/tailwind";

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
  failed?: string | string[];
}>;

const STILL_SENT = `${capitalise(SERVICE_EMAILS_PHRASE)} for your own bookings still arrive by email, as do account, security and other required notices.`;

function first(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

/** A button that posts the signed link back; the GET that opened the page flipped nothing. */
function PostButton({
  action,
  className,
  children,
}: Readonly<{ action: string; className: string; children: ReactNode }>) {
  return (
    <form method="post" action={action} className="w-full sm:w-auto">
      <button type="submit" className={cn(className, "w-full")}>
        {children}
      </button>
    </form>
  );
}

// The go resolver opens the viewer's own Settings, after sign-in if needed.
const SETTINGS = goHref("auto", "settings/notifications");

function Message({
  title,
  children,
  actions,
}: Readonly<{ title: string; children: ReactNode; actions: ReactNode }>) {
  return (
    <TaskColumn>
      <h1 className={TASK_TITLE}>{title}</h1>
      <div className="mt-5 max-w-[34em] space-y-4 text-lg">{children}</div>
      <TaskActions>{actions}</TaskActions>
    </TaskColumn>
  );
}

const settingsLink = (
  <Link href={SETTINGS} className={TEXT_LINK}>
    Choose what we send you
  </Link>
);
const settingsButton = (
  <Link href={SETTINGS} className={cn(PRIMARY, "w-full sm:w-auto")}>
    Choose what we send you
  </Link>
);

export default async function EmailUnsubscribePage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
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
  const query = link ? `?${signedLinkQuery(link)}` : "";
  const turnOff = `/api/notifications/unsubscribe${query}`;
  const turnOn = `/api/notifications/resubscribe${query}`;
  const failed = first(params.failed);

  let message: ReactNode;
  if (!link) {
    message =
      first(params.old) === "1" ? (
        <Message
          title="This link no longer turns off email"
          actions={settingsButton}
        >
          <p>
            It is from an older email and no longer changes what we send you.
            You can choose each kind of notification in your Settings.
          </p>
        </Message>
      ) : (
        <Message title="This link is not valid" actions={settingsButton}>
          <p>
            It may have been altered on the way here. Nothing was changed. You
            can still change what we send you from your Settings.
          </p>
        </Message>
      );
  } else {
    const label = `“${CATEGORY_SWITCH[EMAIL_CATEGORY_COLUMN[link.category]].label}”`;
    if (failed === "off" || failed === "on") {
      message = (
        <Message
          title="We couldn’t save that"
          actions={
            <>
              <PostButton
                action={failed === "off" ? turnOff : turnOn}
                className={PRIMARY}
              >
                Try again
              </PostButton>
              {settingsLink}
            </>
          }
        >
          <p>
            {label} notifications are still {failed === "off" ? "on" : "off"}.
            Please try again in a minute.
          </p>
        </Message>
      );
    } else if (first(params.resubscribed) === "1") {
      message = (
        <Message
          title={`${label} notifications are back on`}
          actions={settingsLink}
        >
          <p>
            They will reach you again, as your other notification settings
            allow.
          </p>
        </Message>
      );
    } else if (first(params.done) === "1") {
      message = (
        <Message
          title={`${label} notifications are off`}
          actions={
            <>
              <PostButton action={turnOn} className={OUTLINE}>
                Turn them back on
              </PostButton>
              {settingsLink}
            </>
          }
        >
          <p>
            You will no longer receive {label} emails. {ONE_SWITCH.after(label)}
          </p>
          <p>{STILL_SENT}</p>
        </Message>
      );
    } else {
      message = (
        <Message
          title={`Turn off ${label} notifications?`}
          actions={
            <>
              <PostButton action={turnOff} className={PRIMARY}>
                Turn them off
              </PostButton>
              {settingsLink}
            </>
          }
        >
          <p>
            This turns off {label} emails for your account.{" "}
            {ONE_SWITCH.before(label)}
          </p>
          <p>{STILL_SENT}</p>
        </Message>
      );
    }
  }

  return (
    <Shell palette={PALETTES.blush}>
      <div className="min-h-screen">
        <header className={cn(WRAP, "flex min-h-20 items-center")}>
          <BrandWordmark size="md" />
        </header>
        {message}
      </div>
    </Shell>
  );
}
