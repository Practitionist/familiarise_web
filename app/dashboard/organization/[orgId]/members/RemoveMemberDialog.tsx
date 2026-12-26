"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import type { MemberRow } from "@/schemas/organizations";
import {
  ApiResponseError,
  apiErrorSchema,
  parseJsonResponse,
} from "@/lib/fetch-helpers";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import {
  HostedSessionSchema,
  REMOVAL_OBLIGATION_KEYS,
  REMOVAL_OBLIGATION_RESOLUTION,
  describeRemovalObligations,
  refusedSessions,
  type RemovalObligationKey,
} from "@/lib/enterprise/removal-obligations";
import { Blocked } from "@/components/dashboard/form/parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { formatForViewer } from "@/lib/time/viewer-zone";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { humanizeEnum } from "@/lib/ui/tone";

const ObligationsResponseSchema = z.object({
  items: z.array(
    z.object({
      key: z.enum(REMOVAL_OBLIGATION_KEYS),
      count: z.number().int().positive(),
      label: z.string(),
    }),
  ),
  sessions: z.array(HostedSessionSchema),
});
type Obligations = z.infer<typeof ObligationsResponseSchema>;

const obligationsKey = (orgId: string, memberId: string) =>
  ["org-members", orgId, "remove-obligations", memberId] as const;

async function fetchObligations(
  orgId: string,
  memberId: string,
): Promise<Obligations> {
  const res = await fetch(
    `/api/organizations/${orgId}/members/${memberId}/obligations`,
    { cache: "no-store" },
  );
  return parseJsonResponse(
    res,
    ObligationsResponseSchema,
    "We couldn’t check what is still open for this person.",
  );
}

async function deleteMember(orgId: string, memberId: string, force: boolean) {
  const res = await fetchWithIdentity(
    `/api/organizations/${orgId}/members/${memberId}${force ? "?force=true" : ""}`,
    { method: "DELETE" },
  );
  if (res.ok) return;
  const body: unknown = await res.json().catch(() => null);
  const envelope = apiErrorSchema.safeParse(body);
  const message = envelope.success ? envelope.data.error : undefined;
  throw new ApiResponseError(
    humanizeOrgError(
      message ?? "They weren’t removed. Refresh the page and try again.",
    ),
    {
      status: res.status,
      code: envelope.success ? envelope.data.code : undefined,
      fromServerBody: message !== undefined,
      body,
    },
  );
}

/** The per-key counts a `MEMBER_HAS_OBLIGATIONS` refusal carries. */
function refusalCounts(err: ApiResponseError): Record<string, number> {
  const parsed = z
    .object({ counts: z.record(z.string(), z.number()) })
    .safeParse(err.body);
  return parsed.success ? parsed.data.counts : {};
}

/**
 * Remove a person, with what the removal guard refuses on shown first. Sessions
 * an expert still has to give stop everyone; an owner may remove past the rest
 * after typing the person's email. A refusal that lands anyway shows here.
 */
export function RemoveMemberDialog({
  orgId,
  member,
  canForce,
  links = {},
  onClose,
  onRemoved,
}: Readonly<{
  orgId: string;
  member: Pick<MemberRow, "id" | "user">;
  /** Owners only; the server refuses `?force=true` from anyone else. */
  canForce: boolean;
  /** Where each open item is dealt with, for the pages this viewer can read. */
  links?: Partial<Record<RemovalObligationKey, string>>;
  onClose: () => void;
  onRemoved?: () => void;
}>) {
  const queryClient = useQueryClient();
  const viewer = useViewerZone();
  const typedId = useId();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const memberId = member.id;
  const name = member.user.name ?? member.user.email;

  const obligations = useQuery({
    queryKey: obligationsKey(orgId, memberId),
    queryFn: () => fetchObligations(orgId, memberId),
    staleTime: 0,
  });
  const items = obligations.data?.items ?? [];
  const sessions = obligations.data?.sessions ?? [];
  const blocked = items.length > 0;
  const mayForce = canForce;
  const confirmWord = member.user.email;

  const remove = useMutation({
    mutationFn: () => deleteMember(orgId, memberId, blocked && mayForce),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["org-members", orgId] });
      onRemoved?.();
      onClose();
    },
    onError: (err: Error) => {
      setError(err.message);
      // A race: something opened after the read. Show what the guard counted.
      if (!(err instanceof ApiResponseError)) return;
      const known = queryClient.getQueryData<Obligations>(
        obligationsKey(orgId, memberId),
      );
      const refused: Partial<Obligations> =
        err.code === "MEMBER_HAS_OBLIGATIONS"
          ? { items: describeRemovalObligations(refusalCounts(err)) }
          : { sessions: refusedSessions(err.body) };
      queryClient.setQueryData<Obligations>(obligationsKey(orgId, memberId), {
        items: known?.items ?? [],
        sessions: known?.sessions ?? [],
        ...refused,
      });
    },
  });

  if (sessions.length > 0) {
    return (
      <Blocked
        title={`${name} can’t be removed yet`}
        description={`They still have ${sessions.length === 1 ? "1 booking" : `${sessions.length} bookings`} to give on your offerings. Cancel each one, which refunds the learners, or let them finish.`}
        onClose={onClose}
        blockers={sessions.map((s) => ({
          title: s.title,
          detail: `${humanizeEnum(s.kind)} · ${
            s.startsAt
              ? formatForViewer(s.startsAt, viewer, "EEE d MMM yyyy, h:mm a")
              : "No time booked yet"
          }`,
          href: `/dashboard/organization/${orgId}/appointments/${s.appointmentId}`,
          link: "Open",
          linkLabel: `Open ${s.title}`,
        }))}
      />
    );
  }

  const confirmDisabled =
    remove.isPending ||
    obligations.isPending ||
    (blocked && (!mayForce || typed !== confirmWord));

  return (
    <ResponsiveModal
      open
      onOpenChange={(open) => {
        if (!open && !remove.isPending) onClose();
      }}
    >
      <ResponsiveModalContent>
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Remove {name}?</ResponsiveModalTitle>
          <ResponsiveModalDescription>
            They lose access to this organisation today. You can invite them
            again later.
            {blocked && " Some things are still open:"}
          </ResponsiveModalDescription>
        </ResponsiveModalHeader>

        <div className="space-y-4">
          {obligations.isPending && (
            <p className="text-sm text-muted-foreground">
              Checking for upcoming sessions, places and payments…
            </p>
          )}
          {obligations.isError && (
            <p className="text-sm text-muted-foreground">
              We couldn&apos;t check for open sessions, places or payments. The
              removal is still refused if any are open.
            </p>
          )}
          {blocked && (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {items.map((item) => {
                const href = links[item.key];
                return (
                  <li
                    key={item.key}
                    className="flex items-center gap-3 px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium">{item.label}</p>
                      <p className="text-[13px] text-muted-foreground">
                        {REMOVAL_OBLIGATION_RESOLUTION[item.key]}
                      </p>
                    </div>
                    {href && (
                      <Button asChild variant="outline" className="min-h-10">
                        <Link href={href} aria-label={`Open ${item.label}`}>
                          Open
                        </Link>
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {blocked && (
            <p className="text-sm text-muted-foreground">
              {mayForce
                ? "As an owner you can remove them anyway. Their places on programs end now, everything else stays open, and the activity log records what was left."
                : "Settle these first, or ask an owner to remove them anyway."}
            </p>
          )}
          {blocked && mayForce && (
            <div className="space-y-1.5">
              <Label htmlFor={typedId}>
                Type{" "}
                <span className="break-all font-mono font-semibold">
                  {confirmWord}
                </span>{" "}
                to remove them anyway
              </Label>
              <Input
                id={typedId}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                disabled={remove.isPending}
                className="min-h-10"
              />
            </div>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>

        <ResponsiveModalFooter>
          <Button
            variant="outline"
            className="min-h-10"
            onClick={onClose}
            disabled={remove.isPending}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            className="min-h-10"
            onClick={() => {
              setError(null);
              remove.mutate();
            }}
            disabled={confirmDisabled}
          >
            {remove.isPending && "Removing…"}
            {!remove.isPending &&
              (blocked && mayForce ? "Remove anyway" : "Remove")}
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
