"use client";

/**
 * The Overview of an owner, maintainer or manager: what needs them, the
 * programs, recent changes and a few figures. A new organisation sees its
 * setting-up steps instead.
 */
import { LinkRow } from "@/components/dashboard/LinkRow";
import { UsageMeter } from "@/components/dashboard/UsageMeter";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelLink, PanelRows } from "@/components/dashboard/Panel";
import { SetupChecklist } from "@/components/dashboard/SetupChecklist";
import { Button } from "@/components/ui/button";
import { hasOrgPermission, type OrgSurface } from "@/lib/auth/org-permissions";
import { canOpenOrgPage } from "@/lib/dashboard/nav/organization";
import {
  deriveActionCenter,
  deriveActivationChecklist,
  isNewOrg,
  type OrgActivationSnapshot,
  type OrgViewer,
} from "@/lib/enterprise/org-activation";
import { fetchBilling } from "../billing/billing-api";
import { useViewerZone } from "@/lib/time/use-viewer-zone";

import { evidenceItems } from "./own-needs";
import { toSnapshot } from "./snapshot";
import {
  fetchActivity,
  fetchAnalytics,
  fetchEvidence,
  fetchLateInvoices,
  fetchPayouts,
  fetchPrograms,
  type OverviewProgram,
} from "./overview-queries";
import {
  Columns,
  CYCLE_WORD,
  FiguresPanel,
  Needs,
  OverviewLoading,
  OverviewPage,
  RecentChanges,
  rupees,
  type FigureRow,
} from "./OverviewParts";

const PROGRAMS_SHOWN = 3;

function programLine(program: OverviewProgram) {
  const { activeAssignments, engagementsUsed, consumedPaise, extra } =
    program.utilization;
  const people = `${activeAssignments} ${activeAssignments === 1 ? "person" : "people"}`;
  if (program.creditPoolConfig) {
    const { creditBudgetPaise, cycle } = program.creditPoolConfig;
    const total = creditBudgetPaise * activeAssignments;
    const used = consumedPaise - extra;
    const past = extra > 0 ? `, and ${rupees(extra)} extra` : "";
    return {
      detail: `${people} · ${rupees(creditBudgetPaise)} a ${CYCLE_WORD[cycle]} for each person`,
      meter: {
        used,
        total,
        label: `${rupees(used)} of ${rupees(total)}${past}`,
      },
    };
  }
  const cap = program.licensedSeatConfig?.coveredEngagementsPerCycle ?? null;
  const cycle = program.licensedSeatConfig?.cycle ?? "MONTHLY";
  const total = cap === null ? null : cap * activeAssignments;
  const used = engagementsUsed - extra;
  const past = extra > 0 ? `, and ${extra} extra` : "";
  return {
    detail: `${people} · ${
      cap === null
        ? "No limit on sessions"
        : `${cap} sessions a ${CYCLE_WORD[cycle]} for each person`
    }`,
    meter: {
      used,
      total,
      label:
        total === null
          ? `${used} sessions`
          : `${used} of ${total} sessions${past}`,
    },
  };
}

function ProgramsPanel({
  programs,
  href,
}: Readonly<{ programs: OverviewProgram[]; href: string }>) {
  const running = programs.filter((p) => p.status === "ACTIVE");
  return (
    <Panel
      title="Programs this month"
      action={<PanelLink href={href}>All programs</PanelLink>}
    >
      {running.length === 0 ? (
        <EmptyState
          className="px-5"
          title="No program is running"
          description="A program says what you pay for, and for whom."
        />
      ) : (
        <PanelRows>
          {running.slice(0, PROGRAMS_SHOWN).map((program) => {
            const line = programLine(program);
            return (
              <LinkRow
                key={program.id}
                href={`${href}/${program.id}`}
                title={program.name}
                detail={line.detail}
              >
                <UsageMeter {...line.meter} />
              </LinkRow>
            );
          })}
        </PanelRows>
      )}
    </Panel>
  );
}

export function OperatorOverview({
  orgId,
  orgName,
  viewer,
}: Readonly<{ orgId: string; orgName: string; viewer: OrgViewer }>) {
  const { zone } = useViewerZone();
  const base = `/dashboard/organization/${orgId}`;
  const can = (surface: OrgSurface) => hasOrgPermission(viewer, surface);
  const opens = (path: string) => canOpenOrgPage(viewer, `${base}/${path}`);
  const readsMoney = viewer.canSponsor && can("billing.read");

  const analytics = useQuery({
    queryKey: ["org-analytics", orgId],
    queryFn: () => fetchAnalytics(orgId),
  });
  const activity = useQuery({
    queryKey: ["org-activity", orgId],
    queryFn: () => fetchActivity(orgId),
  });
  const programs = useQuery({
    queryKey: ["org-overview-programs", orgId],
    queryFn: () => fetchPrograms(orgId),
    enabled: viewer.canSponsor && can("programs.read"),
  });
  const billing = useQuery({
    queryKey: ["org-billing", orgId],
    queryFn: () => fetchBilling(orgId),
    enabled: readsMoney,
  });
  const late = useQuery({
    queryKey: ["org-overview-late-invoices", orgId],
    queryFn: () => fetchLateInvoices(orgId),
    enabled: readsMoney && (analytics.data?.invoices?.pastDueCount ?? 0) > 0,
  });
  const payouts = useQuery({
    queryKey: ["org-overview-payouts", orgId],
    queryFn: () => fetchPayouts(orgId),
    enabled: viewer.canHost && can("payouts.approve"),
  });
  const evidence = useQuery({
    queryKey: ["org-overview-evidence", orgId],
    queryFn: () => fetchEvidence(orgId),
  });

  const description = `What needs doing at ${orgName}.`;
  if (analytics.isPending) {
    return (
      <OverviewPage description={description}>
        <OverviewLoading />
      </OverviewPage>
    );
  }
  if (analytics.isError) {
    return (
      <OverviewPage description={description}>
        <ErrorState
          title="Couldn’t load the overview"
          onRetry={() => void analytics.refetch()}
        />
      </OverviewPage>
    );
  }

  const data = analytics.data;
  const snapshot: OrgActivationSnapshot = {
    ...toSnapshot(data),
    overdueInvoice: late.data?.oldest ?? null,
    payoutsAwaitingApproval: payouts.data?.awaiting ?? null,
  };
  const steps = deriveActivationChecklist(snapshot, orgId, viewer);
  // Setting up is configuration, so it shows to those who can change settings.
  const setsUp = can("settings.manage") && data.status !== "SUSPENDED";
  const changes = opens("audit") && (
    <RecentChanges
      rows={activity.data?.activity}
      logHref={`${base}/audit`}
      isError={activity.isError}
      onRetry={() => void activity.refetch()}
    />
  );

  const needs = [
    ...deriveActionCenter(snapshot, orgId, viewer, { zone }),
    ...evidenceItems(evidence.data ?? [], orgId, zone),
  ];
  // A permitted viewer's null count means delivery could not be read.
  const deliveryUnread =
    can("invitations.manage") && data.activation.unsentInvitationCount === null;
  const incomplete =
    deliveryUnread || [late, payouts, evidence].some((read) => read.isError);

  if (isNewOrg(snapshot)) {
    return (
      <OverviewPage description={description}>
        <Needs items={needs} incomplete={incomplete} />
        {setsUp ? (
          <SetupChecklist steps={steps} />
        ) : (
          <Panel title="Get started">
            <EmptyState
              className="px-5"
              title="The owner is setting things up"
              description="Programs, people and bookings show here once they’re ready."
            />
          </Panel>
        )}
        {changes}
      </OverviewPage>
    );
  }

  const figures: FigureRow[] = [];
  const figure = (label: string, value: string, hint: string, path: string) =>
    figures.push({ label, value, hint, href: `${base}/${path}` });
  const invited = data.activation.pendingInvitationCount ?? 0;
  figure(
    "Members",
    String(data.members.total),
    invited > 0 ? `${invited} more invited` : `${data.members.active} active`,
    "members",
  );
  if (viewer.canSponsor && !can("payouts.read")) {
    figure(
      "People on a program",
      String(data.programs.people ?? 0),
      `of ${data.members.total} members`,
      "programs",
    );
  }
  if (billing.data) {
    const { monthToDate, outstanding, pendingCharges } = billing.data;
    figure(
      "Spent this month",
      rupees(monthToDate.net),
      `${monthToDate.paymentCount} bookings, after refunds`,
      "billing",
    );
    const lateCount = data.invoices?.pastDueCount ?? 0;
    figure(
      "Unpaid invoices",
      rupees(outstanding.amount),
      `${outstanding.invoiceCount} ${outstanding.invoiceCount === 1 ? "invoice" : "invoices"}${lateCount > 0 ? `, ${lateCount} late` : ""}`,
      "billing",
    );
    if (pendingCharges && can("payouts.read")) {
      figure(
        "Not on an invoice yet",
        rupees(pendingCharges.amount),
        `${pendingCharges.paymentCount} bookings`,
        "billing?tab=invoices#accrued-usage",
      );
    }
  }
  if (data.wallet && can("billing.read")) {
    figure(
      "Wallet balance",
      rupees(data.wallet.balancePaise),
      "For bookings",
      "billing?tab=wallet",
    );
  }
  if (viewer.canHost && can("payouts.read") && data.earnings) {
    const waiting = data.earnings
      .filter((e) => e.status === "READY" || e.status === "BATCHED")
      .reduce((sum, e) => sum + e.orgSharePaise - e.refundedPaise, 0);
    figure(
      "Earned from hosting",
      rupees(Math.max(0, waiting)),
      "Waiting to be paid out",
      "payouts",
    );
  }

  const canInvite = can("invitations.manage") && data.status !== "SUSPENDED";
  const canAssign =
    viewer.canSponsor &&
    can("programs.assign") &&
    data.status === "ACTIVE" &&
    data.programs.active > 0;

  // With one program running, "Add people" goes straight to it.
  const running = programs.data?.filter((p) => p.status === "ACTIVE") ?? [];
  const addPeople =
    running.length === 1
      ? `${base}/programs/${running[0].id}/add`
      : `${base}/programs`;

  return (
    <OverviewPage
      description={description}
      actions={
        (canInvite || canAssign) && (
          <>
            {canInvite && (
              <Button asChild variant="outline" className="min-h-10">
                <Link href={`${base}/members?tab=invitations`}>
                  Invite people
                </Link>
              </Button>
            )}
            {canAssign && (
              <Button asChild variant="outline" className="min-h-10">
                <Link href={addPeople}>Add people to a program</Link>
              </Button>
            )}
          </>
        )
      }
    >
      <Columns side={<FiguresPanel title="At a glance" rows={figures} />}>
        <Needs items={needs} incomplete={incomplete} />
        {setsUp && steps.some((s) => !s.done) && (
          <SetupChecklist steps={steps} />
        )}
        {viewer.canSponsor && can("programs.read") && programs.data && (
          <ProgramsPanel programs={programs.data} href={`${base}/programs`} />
        )}
        {billing.isError && (
          <ErrorState
            title="Couldn’t load your billing figures"
            description="This is a loading problem, not a zero balance."
            onRetry={() => void billing.refetch()}
          />
        )}
        {programs.isError && (
          <ErrorState
            title="Couldn’t load your programs"
            onRetry={() => void programs.refetch()}
          />
        )}
        {changes}
      </Columns>
    </OverviewPage>
  );
}
