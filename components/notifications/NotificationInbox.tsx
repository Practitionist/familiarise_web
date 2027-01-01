"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Bell, Inbox, InboxContent } from "@novu/nextjs";
import { Bell as BellIcon, Settings } from "lucide-react";
import { useRouter } from "next/navigation";
import { accountSettingsHref } from "@/lib/dashboard/account-href";
import { useSession } from "@/lib/auth-client";
import { useToast } from "@/hooks/use-toast";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNovuSubscriberSync } from "@/hooks/useNovuSubscriberSync";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import { resolveInboxAuth } from "@/lib/novu/inbox-auth";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

const NOVU_APP_ID = process.env.NEXT_PUBLIC_NOVU_APP_ID;

type OrgMembershipLite = {
  organizationId: string;
  organizationName: string;
};

/** Hands Novu's unread count (known only inside `renderBell`) to the trigger's name. */
function UnreadReporter({
  count,
  onChange,
}: Readonly<{ count: number; onChange: (count: number) => void }>) {
  useEffect(() => {
    onChange(count);
  }, [count, onChange]);
  return null;
}

export function NotificationInbox() {
  const router = useRouter();
  const { data: session } = useSession();
  const {
    data: subscriberSync,
    status: syncStatus,
    refetch: retrySubscriberSync,
  } = useNovuSubscriberSync();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const hydrated = useHydrated();

  const { ready: authReady, subscriberHash } = resolveInboxAuth(
    syncStatus,
    subscriberSync,
  );

  const memberships = useMemo(() => {
    const raw = (session?.user as Record<string, unknown> | undefined)
      ?.organizationMemberships;
    if (!Array.isArray(raw)) return [] as OrgMembershipLite[];
    // Validate rather than coerce. `String(someObject)` yields
    // "[object Object]", which would become a tab filter matching nothing and a
    // label rendering that literal — a malformed entry should drop out, not
    // produce a broken tab. (Also the SonarCloud finding on this block.)
    return raw.flatMap((m): OrgMembershipLite[] => {
      if (typeof m !== "object" || m === null) return [];
      const { organizationId, organizationName } = m as Record<string, unknown>;
      if (typeof organizationId !== "string" || organizationId === "")
        return [];
      return [
        {
          organizationId,
          organizationName:
            typeof organizationName === "string" && organizationName !== ""
              ? organizationName
              : "Organization",
        },
      ];
    });
  }, [session?.user]);

  /**
   * ADR 23 — one subscriber per user means every context shares a feed. Tabs
   * filter it back apart on the `scope` / `organizationId` the payloads now
   * carry.
   *
   * Only rendered for someone who actually belongs to an organization: a purely
   * B2C expert has one context, and an "All / Personal" pair that always
   * shows the same list is noise. `scope` exists precisely so this filter can be
   * written — Novu matches payload fields by equality, and "organizationId is
   * null" is not expressible that way.
   */
  const tabs = useMemo(() => {
    if (memberships.length === 0) return undefined;
    return [
      { label: "All", filter: {} },
      { label: "Personal", filter: { data: { scope: "personal" } } },
      ...memberships.map((m) => ({
        label: m.organizationName,
        filter: { data: { organizationId: m.organizationId } },
      })),
    ];
  }, [memberships]);

  const settingsHref = session?.user
    ? accountSettingsHref(session.user, "notifications")
    : null;

  // #1527 QA — the server never renders the bell (no session there), so it
  // waits for hydration; a session resolved first threw #418 on slow pages.
  if (!hydrated || !session?.user?.id || !NOVU_APP_ID) {
    return null;
  }

  if (!authReady) {
    const label =
      syncStatus === "pending"
        ? "Loading notifications"
        : "Notifications unavailable. Retry";
    return (
      <button
        type="button"
        className="rounded-md p-2 text-muted-foreground disabled:opacity-50"
        disabled={syncStatus === "pending"}
        aria-label={label}
        title={label}
        onClick={() => void retrySubscriberSync()}
      >
        <BellIcon className="h-5 w-5" aria-hidden="true" />
      </button>
    );
  }

  /**
   * Novu's bundled popover is deliberately not used. Given children, `Inbox`
   * drops to a provider and the panel becomes ours to place, which is what the
   * calendar needed: its own popover took a fixed 400px at a bespoke z-index of
   * 9999, could not be closed programmatically, and so stayed parked over the
   * Friday and Saturday columns of the slot grid after a notification click
   * navigated there.
   *
   * The repo's Radix popover fixes the placement (collision-aware, capped at
   * the viewport, on the shared z-layer) and, because the open state is ours,
   * the panel dismisses itself before routing rather than following the user
   * onto the page they asked for.
   */
  return (
    <Inbox
      applicationIdentifier={NOVU_APP_ID}
      subscriberId={session.user.id}
      subscriberHash={subscriberHash}
      tabs={tabs}
      appearance={{
        variables: {
          colorBackground: "#ffffff",
          colorForeground: "#18181b",
          colorPrimary: "#18181b",
          colorPrimaryForeground: "#ffffff",
          colorSecondary: "#f4f4f5",
          colorSecondaryForeground: "#3f3f46",
          colorCounter: "#b91c1c",
          colorCounterForeground: "#ffffff",
          colorNeutral: "#a1a1aa",
          colorShadow: "rgba(0, 0, 0, 0.08)",
          fontSize: "0.875rem",
          borderRadius: "0.5rem",
        },
        elements: {
          // Novu's InboxContent is height:auto by default. When the Radix
          // popover was `overflow-y-auto` + shrink-to-content, a short feed
          // made the whole panel squat and tabs ("LearnPro Academy") overflowed
          // sideways. Give Novu a filled column and scroll the *list* only.
          inboxContent: {
            height: "100%",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            minWidth: 0,
          },
          // Org tab labels can be long; horizontal scroll here is fine —
          // vertical scroll must stay on the notification list below.
          tabsList: {
            flexShrink: 0,
            overflowX: "auto",
            overflowY: "hidden",
            minWidth: 0,
          },
          notificationList: {
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            overflowX: "hidden",
          },
          notification: {
            padding: "12px 16px",
            gap: "12px",
            minWidth: 0,
          },
          // Long reminder copy was forcing horizontal overflow; wrap instead.
          notificationSubject: {
            overflowWrap: "anywhere",
            wordBreak: "break-word",
          },
          notificationBody: {
            overflowWrap: "anywhere",
            wordBreak: "break-word",
          },
        },
      }}
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={
              unread > 0 ? `Notifications, ${unread} unread` : "Notifications"
            }
            aria-haspopup="dialog"
            className="relative inline-flex h-9 w-9 items-center justify-center rounded-md text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-50"
          >
            <Bell
              renderBell={(unreadCount) => {
                const count = unreadCount?.total ?? 0;
                return (
                  <span className="relative flex items-center justify-center">
                    <BellIcon className="h-5 w-5" />
                    <UnreadReporter count={count} onChange={setUnread} />
                    {count > 0 && (
                      <span
                        aria-hidden="true"
                        className="absolute -top-2 -right-2 flex h-4 w-4 items-center justify-center rounded-full bg-red-600 text-[10px] font-bold text-white"
                      >
                        {count > 99 ? "99+" : count}
                      </span>
                    )}
                  </span>
                );
              }}
            />
          </button>
        </PopoverTrigger>
        {/* Restore ~400px width (was narrowed to 22rem and felt cramped). Fixed
            height + overflow-hidden so the panel does not shrink-wrap content
            and invent a horizontal scrollbar; list scroll is configured above. */}
        <PopoverContent
          align="end"
          sideOffset={8}
          collisionPadding={12}
          className="flex h-[min(36rem,calc(100vh-5rem))] w-[min(400px,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] flex-col overflow-hidden p-0"
        >
          {/* hideNav removes Novu's preference editor: preferences live only in
              Settings (the header gear), and the families are read-only in Novu. */}
          <div className="relative min-h-0 flex-1">
            {/* Novu's header has no slot, so the gear sits over its title row,
                left of the ⋯ menu, at @novu/react 3.19.2's offsets (that row
                starts 10 px down); first in the DOM so it precedes the feed. */}
            {settingsHref && (
              <Link
                href={settingsHref}
                onClick={() => setOpen(false)}
                aria-label="Notification settings"
                title="Notification settings"
                className="absolute right-[52px] top-[10px] z-10 inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Settings className="h-4 w-4" aria-hidden="true" />
              </Link>
            )}
            <InboxContent
              hideNav
              onNotificationClick={(notification) => {
                // Closed first: the panel must not still be sitting over the
                // grid it just sent the user to.
                setOpen(false);
                // Mark read so the dot clears. Fire-and-forget: navigation is
                // what was asked for, and a failed ack must never block it
                // (sync throws and async rejections both land in the catch).
                void Promise.resolve()
                  .then(() => notification.read())
                  .catch(() => {});
                // Redirect first; the wire copy (`payload.href`) and the
                // event's own field behind it, for a redirect Novu dropped.
                const data = (notification.data ?? {}) as Record<
                  string,
                  unknown
                >;
                const raw =
                  notification.redirect?.url ??
                  (typeof data.href === "string" ? data.href : undefined) ??
                  (typeof data.dashboardUrl === "string"
                    ? data.dashboardUrl
                    : undefined);
                if (!raw) {
                  toast({
                    title: "No linked page",
                    description:
                      "This notification has no destination yet — nothing to open.",
                  });
                  return;
                }
                // `dashboardUrl` values are absolute (getAppUrl) and the
                // router wants a path. Anything off-origin (a recording
                // file, an invite link) opens in a new tab instead. Only
                // http(s) ever navigates: a `javascript:`/`data:` payload
                // must never reach the router or a new tab.
                try {
                  const parsed = new URL(raw, window.location.origin);
                  if (
                    parsed.protocol !== "http:" &&
                    parsed.protocol !== "https:"
                  ) {
                    throw new Error("unsupported notification protocol");
                  }
                  if (parsed.origin === window.location.origin) {
                    const path = safeSameOriginPath(
                      `${parsed.pathname}${parsed.search}${parsed.hash}`,
                    );
                    if (!path) throw new Error("not a page of this site");
                    router.push(path);
                  } else {
                    window.open(parsed.href, "_blank", "noopener,noreferrer");
                  }
                } catch {
                  toast({
                    title: "Invalid link",
                    description:
                      "This notification's link could not be opened.",
                  });
                }
              }}
            />
          </div>
        </PopoverContent>
      </Popover>
    </Inbox>
  );
}
