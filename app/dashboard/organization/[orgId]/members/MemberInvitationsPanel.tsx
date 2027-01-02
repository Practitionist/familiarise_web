"use client";

/** Invitations to join: who has one, whether its email went, and what can be done with it. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { More, Note, type MoreItem } from "@/components/dashboard/form/parts";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { errorMessageFromBody, parseJsonResponse } from "@/lib/fetch-helpers";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import { MemberRoleSchema, PersonaSchema } from "@/lib/labels/org-labels";
import { formatDateLabel, formatDateTimeLabel } from "@/lib/time/display";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { zoneLabel } from "@/lib/time/viewer-zone";
import type { Tone } from "@/lib/ui/tone";
import {
  InvitationDailyLimitRefusalSchema,
  InvitationsListResponseSchema,
  ResendInvitationResponseSchema,
  SendUnsentInvitationsResponseSchema,
  type InvitationEmailDelivery,
  type InvitationRow,
  type SendUnsentInvitationsResponse,
} from "@/schemas/organizations";

import { useRequireOrgAccess } from "../useOrgRole";
import { roleWords } from "./people-words";

/** The email badge beside a waiting invitation; never why an email failed. */
const EMAIL_DELIVERY: Record<
  InvitationEmailDelivery,
  { label: string; tone: Tone }
> = {
  sent: { label: "Email sent", tone: "success" },
  sending: { label: "Sending", tone: "neutral" },
  not_sent: { label: "Not emailed", tone: "caution" },
  daily_limit: { label: "Not emailed: daily limit reached", tone: "caution" },
};

const UNSENT: ReadonlySet<InvitationEmailDelivery> = new Set([
  "not_sent",
  "daily_limit",
]);

const SHOW = {
  waiting: { label: "Waiting", title: "Waiting for an answer" },
  accepted: { label: "Accepted", title: "Accepted" },
  lapsed: { label: "Stopped working", title: "Links that stopped working" },
  cancelled: { label: "Cancelled", title: "Cancelled" },
} as const;
type Show = keyof typeof SHOW;
const isShow = (v: string): v is Show => v in SHOW;

async function fetchInvitations(orgId: string) {
  const res = await fetch(`/api/organizations/${orgId}/invitations`);
  const parsed = await parseJsonResponse(
    res,
    InvitationsListResponseSchema,
    "We couldn’t load invitations. Please try again.",
  );
  return {
    invitations: parsed.data,
    emailAllowance: parsed.emailAllowance,
    sendingStop: parsed.sendingStop,
  };
}

async function postInvitationAction(
  url: string,
  fallback: string,
  onRefusal?: (body: unknown) => unknown,
) {
  const res = await fetchWithIdentity(url, { method: "POST" });
  const body = await res.json().catch(() => null);
  const handled = res.ok ? null : onRefusal?.(body);
  if (handled) return handled;
  if (!res.ok) {
    throw new Error(humanizeOrgError(errorMessageFromBody(body, fallback)));
  }
  return body;
}

async function sendAgain(orgId: string, invitationId: string) {
  return ResendInvitationResponseSchema.parse(
    await postInvitationAction(
      `/api/organizations/${orgId}/invitations/${invitationId}/resend`,
      "Couldn't send the invitation again.",
    ),
  );
}

/** The daily limit's 429 as an answer that sent nothing, so what went before it is still reported. */
function dailyLimitAsAnswer(
  body: unknown,
): SendUnsentInvitationsResponse | null {
  const refusal = InvitationDailyLimitRefusalSchema.safeParse(body);
  if (!refusal.success) return null;
  return {
    reissued: 0,
    newLinks: 0,
    sent: 0,
    notSent: 0,
    ownerOnly: 0,
    remaining: 0,
    sendingStop: null,
    dailyLimit: { freesAt: refusal.data.freesAt },
  };
}

/** Posts send-unsent until each invitation unsent at the start had one try, a request makes no progress, or sending or the daily limit stops it. */
async function sendAllUnsent(orgId: string) {
  let total = { reissued: 0, newLinks: 0, sent: 0, notSent: 0, ownerOnly: 0 };
  let last: SendUnsentInvitationsResponse;
  let unsentAtStart: number | null = null;
  do {
    last = SendUnsentInvitationsResponseSchema.parse(
      await postInvitationAction(
        `/api/organizations/${orgId}/invitations/send-unsent`,
        "Couldn't send the invitations.",
        dailyLimitAsAnswer,
      ),
    );
    unsentAtStart ??= last.reissued + last.remaining;
    total = {
      reissued: total.reissued + last.reissued,
      newLinks: total.newLinks + last.newLinks,
      sent: total.sent + last.sent,
      notSent: total.notSent + last.notSent,
      ownerOnly: Math.max(total.ownerOnly, last.ownerOnly),
    };
  } while (
    last.remaining > 0 &&
    last.reissued > 0 &&
    total.reissued < unsentAtStart &&
    !last.sendingStop &&
    !last.dailyLimit
  );
  return { ...total, last };
}

const when = (iso: string | null, zone: string) =>
  iso
    ? `${formatDateTimeLabel(new Date(iso), { zone })} ${zoneLabel(iso, zone)}`
    : "later";

function sendAllSummary(
  {
    newLinks,
    sent,
    notSent,
    ownerOnly,
    last,
  }: Awaited<ReturnType<typeof sendAllUnsent>>,
  zone: string,
): string {
  const parts = [`${sent} sent`];
  if (notSent > 0) parts.push(`${notSent} not sent`);
  if (newLinks > 0) {
    parts.push(
      `${newLinks} had expired and got a new link (the old ones stay dead)`,
    );
  }
  if (ownerOnly > 0) parts.push(`${ownerOnly} need an Owner to send`);
  if (last.dailyLimit) {
    parts.push(
      `daily limit reached until ${when(last.dailyLimit.freesAt, zone)}`,
    );
  }
  if (last.sendingStop) {
    parts.push(`sending is paused until ${when(last.sendingStop.until, zone)}`);
  }
  return parts.join("; ");
}

async function revokeInvitation(orgId: string, invitationId: string) {
  const res = await fetchWithIdentity(
    `/api/organizations/${orgId}/invitations/${invitationId}`,
    { method: "DELETE" },
  );
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(
      humanizeOrgError(
        errorMessageFromBody(
          body,
          "That invitation wasn’t cancelled. Refresh the page and try again.",
        ),
      ),
    );
  }
}

const isPending = (inv: InvitationRow, delivery: InvitationEmailDelivery) =>
  inv.status === "PENDING" && inv.emailDelivery === delivery;

const hasExpired = (inv: InvitationRow) =>
  inv.status === "EXPIRED" ||
  (inv.status === "PENDING" && Date.parse(inv.expiresAt) <= Date.now());

/** What "Send again" did to the link, for the person who clicked it. */
function linkOutcome(
  email: string,
  { newLink, invitation }: z.infer<typeof ResendInvitationResponseSchema>,
  zone: string,
): string {
  const until = formatDateLabel(new Date(invitation.expiresAt), { zone });
  if (newLink === null) return `${email}: the list shows the new expiry soon.`;
  return newLink
    ? `The invitation had expired, so ${email} gets a new link, valid until ${until}. The old link no longer works.`
    : `${email} keeps the same link, now valid until ${until}.`;
}

function badgeOf(inv: InvitationRow): { label: string; tone: Tone } {
  if (inv.status === "ACCEPTED") return { label: "Accepted", tone: "success" };
  if (inv.status === "CANCELED") return { label: "Cancelled", tone: "neutral" };
  return hasExpired(inv)
    ? { label: "Link stopped working", tone: "neutral" }
    : EMAIL_DELIVERY[inv.emailDelivery];
}

/** The row's role in words; a role this page doesn't know is shown as sent. */
function invitedAs(inv: InvitationRow): string {
  const role = MemberRoleSchema.safeParse(inv.role);
  const persona = PersonaSchema.nullable().safeParse(inv.persona);
  return role.success && persona.success
    ? roleWords(role.data, persona.data)
    : "Member";
}

const againLabel = (n: number) => {
  if (n === 1) return "Send it again";
  return n === 2 ? "Send both again" : `Send all ${n} again`;
};

export function MemberInvitationsPanel({ orgId }: Readonly<{ orgId: string }>) {
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "invitations.manage",
  });
  const queryClient = useQueryClient();
  const { zone } = useViewerZone();
  const { toast } = useToast();
  const [show, setShow] = useState<Show>("waiting");
  const [toCancel, setToCancel] = useState<InvitationRow | null>(null);

  const invitations = useQuery({
    queryKey: ["org-invitations", orgId],
    queryFn: () => fetchInvitations(orgId),
    enabled: allowed,
    // An email sent after the answer settles within seconds.
    refetchInterval: (query) =>
      query.state.data?.invitations.some((i) => isPending(i, "sending"))
        ? 5_000
        : false,
  });
  const { data } = invitations;
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["org-invitations", orgId] });

  const resend = useMutation({
    mutationFn: (inv: InvitationRow) => sendAgain(orgId, inv.id),
    onSuccess: (res, inv) => {
      void refresh();
      toast({
        title:
          res.delivery === "sent"
            ? "Invitation sent again"
            : "Invitation renewed; email not sent",
        description: linkOutcome(inv.email, res, zone),
      });
    },
    onError: (err: Error) =>
      toast({ title: "Not sent", description: err.message }),
  });

  const sendAll = useMutation({
    mutationFn: () => sendAllUnsent(orgId),
    onSuccess: (res) => {
      void refresh();
      toast({
        title: "Unsent invitations",
        description: sendAllSummary(res, zone),
      });
    },
    onError: (err: Error) => {
      void refresh();
      toast({ title: "Not sent", description: err.message });
    },
  });

  if (!allowed) return null;
  if (invitations.isError && !data) {
    return (
      <ErrorState
        title="We couldn’t load invitations"
        description="Check your connection and try again."
        onRetry={() => void invitations.refetch()}
      />
    );
  }
  if (!data) return <PanelSkeleton />;

  const all = data.invitations;
  const openOrJoined = new Set(
    all
      .filter((i) => i.status === "PENDING" || i.status === "ACCEPTED")
      .map((i) => i.email),
  );
  // An expired one can be sent again unless its person was invited anew since.
  const maySendAgain = (inv: InvitationRow) =>
    inv.status === "PENDING" ||
    (inv.status === "EXPIRED" && !openOrJoined.has(inv.email));
  const inView: Record<Show, (i: InvitationRow) => boolean> = {
    waiting: (i) =>
      i.status === "PENDING" || (i.status === "EXPIRED" && maySendAgain(i)),
    accepted: (i) => i.status === "ACCEPTED",
    lapsed: (i) => hasExpired(i),
    cancelled: (i) => i.status === "CANCELED",
  };
  const rows = all.filter(inView[show]);
  const unsent = all.filter(
    (i) => i.status === "PENDING" && UNSENT.has(i.emailDelivery),
  ).length;
  const { emailAllowance: allowance, sendingStop } = data;
  const freesAt =
    allowance.freesAt &&
    ` The next can go after ${when(allowance.freesAt, zone)}.`;
  const used = `${allowance.used} of ${allowance.limit} invitation emails went out in the last 24 hours.`;

  const copy = async (inv: InvitationRow) => {
    const url = `${window.location.origin}/organizations/invite/${inv.token}`;
    try {
      await navigator.clipboard.writeText(url);
      toast({ title: "Link copied." });
    } catch {
      toast({
        title: "Copy the link yourself",
        description: url,
      });
    }
  };

  const actions = (inv: InvitationRow): MoreItem[] => [
    ...(!hasExpired(inv) && inv.status === "PENDING"
      ? [{ label: "Copy the link", onSelect: () => void copy(inv) }]
      : []),
    ...(maySendAgain(inv)
      ? [
          {
            label: "Send again",
            title: hasExpired(inv)
              ? "A new link, valid for 14 days; the expired one stays dead"
              : "The same link, valid for 14 more days",
            onSelect: () => resend.mutate(inv),
          },
        ]
      : []),
    ...(inv.status === "PENDING"
      ? [
          {
            label: "Cancel invitation",
            destructive: true,
            onSelect: () => setToCancel(inv),
          },
        ]
      : []),
  ];

  return (
    <>
      {sendingStop && (
        <Note>
          Email sending is paused until {when(sendingStop.until, zone)}.
          Invitations stay valid; copy a link to share it now, or send again
          after that.
        </Note>
      )}
      {unsent > 0 && (
        <Note
          action={
            <Button
              variant="outline"
              className="min-h-10"
              disabled={sendAll.isPending}
              onClick={() => sendAll.mutate()}
            >
              {sendAll.isPending ? "Sending…" : againLabel(unsent)}
            </Button>
          }
        >
          <strong className="font-semibold">
            {unsent === 1
              ? "1 invitation wasn’t emailed."
              : `${unsent} invitations weren’t emailed.`}
          </strong>{" "}
          {used}
          {freesAt} You can also copy a link and share it yourself.
        </Note>
      )}
      {invitations.isError && (
        <Note
          action={
            <Button
              variant="outline"
              className="min-h-10"
              disabled={invitations.isFetching}
              onClick={() => void invitations.refetch()}
            >
              Try again
            </Button>
          }
        >
          We couldn’t refresh invitations; this is the last list we loaded.
        </Note>
      )}
      <Panel title={SHOW[show].title} count={rows.length}>
        <div className="border-b border-border px-4 py-3 sm:px-5">
          <Select value={show} onValueChange={(v) => isShow(v) && setShow(v)}>
            <SelectTrigger aria-label="Status" className="min-h-10 w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(SHOW).map(([value, { label }]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {rows.length === 0 ? (
          <EmptyState
            className="px-5"
            title="No invitations here"
            description={
              show === "waiting"
                ? "People you invite are listed here until they answer."
                : "Choose another status to see the rest."
            }
          />
        ) : (
          <PanelRows>
            {rows.map((inv) => {
              const items = actions(inv);
              return (
                <PanelRow
                  key={inv.id}
                  title={<span className="break-all">{inv.email}</span>}
                  detail={`${invitedAs(inv)} · ${
                    hasExpired(inv) ? "Stopped working" : "Stops working"
                  } ${formatDateLabel(new Date(inv.expiresAt), { zone })}`}
                  status={<StatusBadge {...badgeOf(inv)} />}
                  actions={
                    items.length > 0 ? (
                      <More label={`More for ${inv.email}`} items={items} />
                    ) : undefined
                  }
                />
              );
            })}
          </PanelRows>
        )}
      </Panel>
      {!unsent && (
        <p className="text-sm text-muted-foreground">
          {used}
          {freesAt}
        </p>
      )}
      <ConfirmDialog
        open={toCancel !== null}
        onOpenChange={(open) => !open && setToCancel(null)}
        title="Cancel this invitation?"
        description={`The link sent to ${toCancel?.email} stops working. You can invite them again at any time.`}
        confirmLabel="Cancel invitation"
        cancelLabel="Keep it"
        tone="destructive"
        onConfirm={async () => {
          if (!toCancel) return;
          await revokeInvitation(orgId, toCancel.id);
          await refresh();
          toast({ title: "Invitation cancelled." });
        }}
      />
    </>
  );
}
