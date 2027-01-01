"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { StaffSupportComposeDialog } from "@/components/dashboard/backoffice/support/StaffSupportComposeDialog";
import { More } from "@/components/dashboard/form/parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useViewCase } from "@/hooks/usePaymentView";
import type { Persona } from "@/lib/auth/personas";
import { personasOf } from "@/lib/auth/personas";
import {
  accountRoleWords,
  accountStatusBadge,
} from "@/lib/backoffice/account-status";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import { forCase } from "@/lib/backoffice/payment-view-request";
import { formatPerson } from "@/lib/backoffice/person";
import type { User360 } from "@/lib/backoffice/user-360";
import {
  readDashboardViewRequest,
  type DashboardKind,
} from "@/lib/dashboard/dashboard-view";
import { loadPage, replaceUrl } from "@/lib/navigation/history";
import { OperatorTime } from "@/lib/time/operator-time";

import { ErrorsDialog } from "./ErrorsDialog";
import { postDoor } from "./post-door";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";

/** The personal dashboard a persona opens, as the view-dashboard action names it. */
const FACET: Record<Persona, { facet: DashboardKind; label: string }> = {
  EXPERT: { facet: "expert", label: "See their expert dashboard" },
  LEARNER: { facet: "learner", label: "See their learner dashboard" },
};

/**
 * Who the person is, with the email, phone and id copyable. Writing to them is
 * the one button; their dashboard, timeline and errors sit in the menu. Opening a dashboard follows the audited action's own surface;
 * the error lookup is an admin's. An operator sent here from a dashboard they
 * gave no reason for finds the reason box open, and goes on to the page they asked for.
 */
export function User360Header({ data }: Readonly<{ data: User360 }>) {
  const { basePath, can } = useBackofficeCapability();
  const pathname = usePathname();
  const request = readDashboardViewRequest(useSearchParams());
  const caseId = useViewCase();
  const { profile, status } = data;
  const person = formatPerson(profile);
  const [caseOpen, setCaseOpen] = useState(false);
  const [errorsOpen, setErrorsOpen] = useState(false);
  const [viewAs, setViewAs] = useState<Persona | null>(null);

  const account = {
    role: profile.role,
    expertProfileId: profile.expertProfile?.id,
    learnerProfileId: profile.learnerProfile?.id,
  };
  const isAdmin = can("users.moderate");
  // The surface the view-dashboard action is gated on.
  const personas = can("users.read") ? personasOf(account) : [];
  // The dashboard the guard asked a reason for; none when this person has no such side.
  const asked =
    (request &&
      personas.find((persona) => FACET[persona].facet === request.kind)) ||
    null;
  const viewing = viewAs ?? asked;
  const closeReasonBox = () => {
    setViewAs(null);
    if (request) replaceUrl(pathname);
  };
  const canTrace = can("payments.read");

  return (
    <>
      <PageHeader
        title={person.primary}
        breadcrumbs={recordCrumbs("user", basePath, person.primary)}
        meta={
          <>
            <span>{accountRoleWords(account).join(", ")}</span>
            <StatusBadge {...accountStatusBadge(status)} />
            <span>
              Joined <OperatorTime value={profile.createdAt} kind="date" />
            </span>
            <CopyId value={profile.email} label="email" />
            {profile.phone && <CopyId value={profile.phone} label="phone" />}
            <CopyId value={profile.id} label="user id" />
          </>
        }
        actions={
          <div className="flex gap-2">
            <More
              items={[
                ...personas.map((persona) => ({
                  label: FACET[persona].label,
                  onSelect: () => setViewAs(persona),
                })),
                ...(canTrace
                  ? [
                      {
                        label: "Follow the money and events",
                        href: forCase(
                          traceHref(basePath, "user", profile.id),
                          caseId,
                        ),
                      },
                    ]
                  : []),
                ...(isAdmin
                  ? [
                      {
                        label: "Errors they hit",
                        onSelect: () => setErrorsOpen(true),
                      },
                    ]
                  : []),
              ]}
            />
            {can("tickets.manage") && (
              <Button
                className="min-h-10 flex-1"
                onClick={() => setCaseOpen(true)}
              >
                Write to {person.primary.split(" ")[0]}
              </Button>
            )}
          </div>
        }
      />

      {caseOpen && (
        <StaffSupportComposeDialog
          open
          onOpenChange={setCaseOpen}
          initial={{
            user: {
              id: profile.id,
              name: profile.name,
              email: profile.email,
              role: profile.role,
            },
            title: "",
          }}
        />
      )}
      <ConfirmDialog
        open={viewing !== null}
        onOpenChange={(open) => !open && closeReasonBox()}
        title={`Open ${person.primary}'s dashboard?`}
        description="You see their dashboard as they do. Anything you do there runs as you. This visit is recorded in the activity log, and after an hour you are asked again."
        confirmLabel="Open dashboard"
        requireReason={{ label: "Why are you opening it?" }}
        onConfirm={async ({ reason }) => {
          if (!viewing) return;
          const { href } = await postDoor(
            `/api/admin/users/${profile.id}/view-dashboard`,
            {
              facet: FACET[viewing].facet,
              reason,
              ...(viewAs === null && request?.returnTo
                ? { returnTo: request.returnTo }
                : {}),
            },
          );
          // A full load: the client router may still hold the redirect that led here.
          if (href) loadPage(href);
        }}
      />
      {isAdmin && (
        <ErrorsDialog
          userId={profile.id}
          open={errorsOpen}
          onOpenChange={setErrorsOpen}
        />
      )}
    </>
  );
}
