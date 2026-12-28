"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2, Copy, Send } from "lucide-react";
import type { OrgRole } from "@prisma/client";
import type { z } from "zod";
import { useOrgRole, useRequireOrgAccess } from "../useOrgRole";
import { MEMBER_ROLE_LABEL } from "@/lib/labels/org-labels";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import {
  InvitationsListResponseSchema,
  ResendInvitationResponseSchema,
  InvitationDailyLimitRefusalSchema,
  SendUnsentInvitationsResponseSchema,
  type InvitationEmailDelivery,
  type InvitationRow,
  type SendUnsentInvitationsResponse,
} from "@/schemas/organizations";
import { formatDateLabel } from "@/lib/time/display";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { parseJsonResponse, errorMessageFromBody } from "@/lib/fetch-helpers";
import type { Tone } from "@/lib/ui/tone";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { useToast } from "@/hooks/use-toast";

const INVITATION_STATUS: Record<string, { label: string; tone: Tone }> = {
  PENDING: { label: "Pending", tone: "caution" },
  ACCEPTED: { label: "Accepted", tone: "success" },
  CANCELED: { label: "Canceled", tone: "neutral" },
  EXPIRED: { label: "Expired", tone: "neutral" },
};

/** The email badge beside a pending invitation; never why an email failed. */
const EMAIL_DELIVERY: Record<
  InvitationEmailDelivery,
  { label: string; tone: Tone }
> = {
  sent: { label: "Email sent", tone: "success" },
  sending: { label: "Sending", tone: "neutral" },
  not_sent: { label: "Not sent", tone: "caution" },
  daily_limit: { label: "Not sent: daily limit reached", tone: "caution" },
};

const UNSENT: ReadonlySet<InvitationEmailDelivery> = new Set([
  "not_sent",
  "daily_limit",
]);

import { PanelHeader } from "@/components/dashboard/PageScaffold";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { AddPeopleDialog } from "./AddPeopleDialog";
import { BulkImportDialog } from "./BulkImportDialog";

// `InvitationRow` lives in `@/schemas/organizations` so the same shape
// powers the wizard, this page, and any future operator tooling.

async function fetchInvitations(orgId: string) {
  const res = await fetch(`/api/organizations/${orgId}/invitations`);
  const parsed = await parseJsonResponse(
    res,
    InvitationsListResponseSchema,
    "Failed to load invitations",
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

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString() : "later";

function sendAllSummary({
  newLinks,
  sent,
  notSent,
  ownerOnly,
  last,
}: Awaited<ReturnType<typeof sendAllUnsent>>): string {
  const parts = [`${sent} sent`];
  if (notSent > 0) parts.push(`${notSent} not sent`);
  if (newLinks > 0) {
    parts.push(
      `${newLinks} had expired and got a new link (the old ones stay dead)`,
    );
  }
  if (ownerOnly > 0) parts.push(`${ownerOnly} need an Owner to send`);
  if (last.dailyLimit) {
    parts.push(`daily limit reached until ${when(last.dailyLimit.freesAt)}`);
  }
  if (last.sendingStop) {
    parts.push(`sending is paused until ${when(last.sendingStop.until)}`);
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
    throw new Error(errorMessageFromBody(body, "Failed to revoke invitation"));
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

/** The organisation's invitation emails today, and the account's sending pause. */
function EmailNotices({
  data,
}: Readonly<{ data: Awaited<ReturnType<typeof fetchInvitations>> }>) {
  const { emailAllowance: allowance, sendingStop } = data;
  return (
    <div className="mb-3 space-y-1 text-sm">
      <p className="text-muted-foreground">
        {allowance.used} of {allowance.limit} invitation emails sent in the last
        24 hours
        {allowance.freesAt
          ? `; the next can go after ${when(allowance.freesAt)}.`
          : "."}
      </p>
      {sendingStop && (
        <p role="alert" className="text-amber-700">
          Email sending is paused until {when(sendingStop.until)}. Invitations
          stay valid; copy a link to share it now, or send again after that.
        </p>
      )}
    </div>
  );
}

export function MemberInvitationsPanel({ orgId }: { orgId: string }) {
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "invitations.manage",
  });
  const { canSponsor, canHost } = useOrgRole(orgId);
  const queryClient = useQueryClient();
  const { zone } = useViewerZone();

  const invitations = useQuery({
    queryKey: ["org-invitations", orgId],
    queryFn: () => fetchInvitations(orgId),
    // Don't fire the fetch until we know the caller passes the MAINTAINER
    // gate — otherwise non-privileged users who deep-link here get a 403
    // in the network tab before the redirect kicks in.
    enabled: allowed,
    // An email sent after the answer settles within seconds.
    refetchInterval: (query) =>
      query.state.data?.invitations.some((i) => isPending(i, "sending"))
        ? 5_000
        : false,
  });
  const { data, isLoading } = invitations;
  const { toast } = useToast();
  const unsentCount =
    data?.invitations.filter(
      (i) => i.status === "PENDING" && UNSENT.has(i.emailDelivery),
    ).length ?? 0;
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["org-invitations", orgId] });

  const resendMutation = useMutation({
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

  const sendAllMutation = useMutation({
    mutationFn: () => sendAllUnsent(orgId),
    onSuccess: (res) => {
      void refresh();
      toast({ title: "Unsent invitations", description: sendAllSummary(res) });
    },
    onError: (err: Error) => {
      void refresh();
      toast({ title: "Not sent", description: err.message });
    },
  });

  // Confirm-before-revoke so a mis-click doesn't nuke a pending invite
  // and force the user to re-send it. Using the same dialog primitives
  // as the rest of the dashboard rather than window.confirm() keeps the
  // styling consistent and shows which email is about to be revoked.
  const [invToRevoke, setInvToRevoke] = useState<InvitationRow | null>(null);

  const revokeMutation = useMutation({
    mutationFn: (id: string) => revokeInvitation(orgId, id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["org-invitations", orgId] });
      setInvToRevoke(null);
    },
  });

  if (!allowed) return null;

  const openOrJoined = new Set(
    (data?.invitations ?? [])
      .filter((i) => i.status === "PENDING" || i.status === "ACCEPTED")
      .map((i) => i.email),
  );
  // An expired one can be sent again unless its person was invited anew since.
  const maySendAgain = (inv: InvitationRow) =>
    inv.status === "PENDING" ||
    (inv.status === "EXPIRED" && !openOrJoined.has(inv.email));

  const copyInviteLink = (token: string) => {
    const url = `${window.location.origin}/organizations/invite/${token}`;
    navigator.clipboard.writeText(url);
  };

  const columns: ResponsiveColumn<InvitationRow>[] = [
    {
      key: "email",
      header: "Email",
      primary: true,
      cell: (inv) => inv.email,
    },
    {
      key: "role",
      header: "Role",
      cell: (inv) => (
        <Badge variant="secondary">
          {MEMBER_ROLE_LABEL[inv.role as OrgRole] ?? inv.role}
        </Badge>
      ),
    },
    {
      key: "status",
      header: "Status",
      cell: (inv) => (
        <div className="flex flex-wrap gap-1">
          <StatusBadge
            label={INVITATION_STATUS[inv.status]?.label ?? inv.status}
            tone={INVITATION_STATUS[inv.status]?.tone ?? "neutral"}
          />
          {inv.status === "PENDING" && (
            <StatusBadge
              label={EMAIL_DELIVERY[inv.emailDelivery].label}
              tone={EMAIL_DELIVERY[inv.emailDelivery].tone}
            />
          )}
        </div>
      ),
    },
    {
      key: "expires",
      header: "Expires",
      className: "text-xs text-muted-foreground",
      cell: (inv) => formatDateLabel(new Date(inv.expiresAt), { zone }),
    },
  ];

  const renderRowActions = (inv: InvitationRow) => (
    <div className="flex items-center gap-1">
      {!hasExpired(inv) && (
        <Button
          variant="ghost"
          size="icon"
          aria-label="Copy invite link"
          onClick={() => copyInviteLink(inv.token)}
        >
          <Copy className="h-4 w-4" />
        </Button>
      )}
      {maySendAgain(inv) && (
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Send again to ${inv.email}`}
          title={
            hasExpired(inv)
              ? "Send again: a new link, valid for 14 days; the expired one stays dead"
              : "Send again: the same link, valid for 14 more days"
          }
          disabled={resendMutation.isPending}
          onClick={() => resendMutation.mutate(inv)}
        >
          <Send className="h-4 w-4" />
        </Button>
      )}
      {inv.status === "PENDING" && (
        <Button
          variant="ghost"
          size="icon"
          aria-label="Revoke invitation"
          onClick={() => setInvToRevoke(inv)}
        >
          <Trash2 className="h-4 w-4 text-red-500" />
        </Button>
      )}
    </div>
  );

  return (
    <>
      <PanelHeader
        description="Pending invitations to join this organization"
        actions={
          <div className="flex flex-wrap gap-2">
            {unsentCount > 0 && (
              <Button
                size="sm"
                variant="outline"
                disabled={sendAllMutation.isPending}
                onClick={() => sendAllMutation.mutate()}
              >
                {sendAllMutation.isPending
                  ? "Sending…"
                  : `Send all unsent (${unsentCount})`}
              </Button>
            )}
            {/* Learners only, so sponsor orgs only. */}
            {canSponsor && <BulkImportDialog orgId={orgId} />}
            <AddPeopleDialog
              orgId={orgId}
              canSponsor={canSponsor}
              canHost={canHost}
            />
          </div>
        }
      />
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {isLoading
                ? "Loading…"
                : invitations.isError && !data
                  ? "Invitations unavailable"
                  : `${data?.invitations.length ?? 0} invitations`}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {data && <EmailNotices data={data} />}
            {invitations.isError && data && (
              <p
                role="alert"
                className="mb-3 flex flex-wrap items-center gap-2 text-sm text-amber-700"
              >
                Couldn&apos;t refresh invitations; showing the last loaded list.
                <Button
                  variant="outline"
                  size="sm"
                  disabled={invitations.isFetching}
                  onClick={() => void invitations.refetch()}
                >
                  Retry
                </Button>
              </p>
            )}
            {isLoading ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : invitations.isError && !data ? (
              <ErrorState
                title="We couldn't load invitations"
                description="Check your connection and try again."
                onRetry={() => void invitations.refetch()}
              />
            ) : (
              <ResponsiveTable<InvitationRow>
                columns={columns}
                rows={data?.invitations ?? []}
                getRowId={(inv) => inv.id}
                rowActions={renderRowActions}
                empty={
                  <p className="text-center text-sm text-muted-foreground py-6">
                    No pending invitations.
                  </p>
                }
              />
            )}
          </CardContent>
        </Card>
      </div>

      <ResponsiveModal
        open={!!invToRevoke}
        onOpenChange={(open) => !open && setInvToRevoke(null)}
      >
        <ResponsiveModalContent>
          <ResponsiveModalHeader>
            <ResponsiveModalTitle>Revoke invitation?</ResponsiveModalTitle>
            <ResponsiveModalDescription>
              {invToRevoke?.email} will no longer be able to use their invite
              link. You can send a fresh invitation at any time.
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>
          <ResponsiveModalFooter>
            <Button
              variant="outline"
              onClick={() => setInvToRevoke(null)}
              disabled={revokeMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() =>
                invToRevoke && revokeMutation.mutate(invToRevoke.id)
              }
              disabled={revokeMutation.isPending}
            >
              {revokeMutation.isPending ? "Revoking…" : "Revoke invitation"}
            </Button>
          </ResponsiveModalFooter>
        </ResponsiveModalContent>
      </ResponsiveModal>
    </>
  );
}
