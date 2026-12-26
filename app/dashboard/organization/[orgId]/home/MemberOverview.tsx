"use client";

/**
 * The Overview of a member: the next session, what waits on them, what a
 * learner has left or what an expert has earned, and what is coming.
 */
import { LinkRow } from "@/components/dashboard/LinkRow";
import { UsageMeter } from "@/components/dashboard/UsageMeter";
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CoveredPlanType } from "@prisma/client";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ComingDays } from "@/components/dashboard/home/ComingDays";
import {
  awayLabel,
  dayAndTime,
  joinOpensNote,
  untilLabel,
} from "@/components/dashboard/home/labels";
import { NextSession } from "@/components/dashboard/home/NextSession";
import { nextFirst } from "@/components/dashboard/home/order";
import { Panel, PanelLink, PanelRows } from "@/components/dashboard/Panel";
import { useLazyJoinMeeting } from "@/hooks/scheduling/useLazyJoinMeeting";
import { useNowTick } from "@/hooks/use-now-tick";
import {
  EXPERT_JOIN_WINDOW_MS,
  getCurrentOrNextOccurrence,
  getJoinableOccurrence,
  getOccurrenceJoinState,
  LEARNER_JOIN_WINDOW_MS,
} from "@/lib/appointments/occurrences";
import { isConfirmedStatus } from "@/lib/appointments/status";
import type {
  MemberAllowance,
  OrgMemberOverview,
} from "@/lib/data/org-overview";
import { canOpenOrgPage } from "@/lib/dashboard/nav/organization";
import type { OrgViewer } from "@/lib/enterprise/org-activation";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone, type ViewerZone } from "@/lib/time/viewer-zone";
import { humanizeEnum } from "@/lib/ui/tone";
import StreamProvider from "@/providers/StreamProvider";

import {
  resolveIdentity,
  type MyAppointmentItem,
} from "../appointments/MyAppointmentsClient";
import { evidenceItems, owedItems, requestItems } from "./own-needs";
import { fetchEvidence, fetchOwnEarnings } from "./overview-queries";
import {
  Columns,
  FiguresPanel,
  Needs,
  OverviewPage,
  rupees,
  type FigureRow,
} from "./OverviewParts";

const COMING_SHOWN = 5;

const COVERS: Record<CoveredPlanType, string> = {
  CONSULTATION: "one-to-one calls",
  MENTORSHIP: "mentorships",
  WEBINAR: "webinars",
  CLASS: "classes",
};

export type MemberKind = "learner" | "expert" | "member";

interface Session {
  item: MyAppointmentItem;
  startsAt: Date;
  endsAt: Date;
  slot: MyAppointmentItem["occurrences"][number];
  joinable: boolean;
  asExpert: boolean;
  title: string;
  withName: string | null;
}

/** Confirmed bookings with a time, the one to join or the soonest first. */
function toSessions(
  items: MyAppointmentItem[],
  viewerId: string,
  now: Date,
): Session[] {
  return items
    .flatMap((item) => {
      const booking =
        item.consultation ?? item.mentorship ?? item.webinar ?? item.class;
      const slot = getCurrentOrNextOccurrence(
        // An ended session past its rejoin window is not the next one.
        item.occurrences.filter(
          (o) =>
            !o.isTentative && getOccurrenceJoinState(o, { now }) !== "ended",
        ),
        now,
      );
      if (!slot?.endsAt || !isConfirmedStatus(booking?.status ?? "SCHEDULED")) {
        return [];
      }
      const who = resolveIdentity(item, viewerId);
      const asExpert = who.expertUserId === viewerId;
      const open = getJoinableOccurrence([slot], {
        joinWindowMs: asExpert ? EXPERT_JOIN_WINDOW_MS : LEARNER_JOIN_WINDOW_MS,
        now,
      });
      return [
        {
          item,
          slot,
          startsAt: new Date(slot.startsAt),
          endsAt: new Date(slot.endsAt),
          joinable: open !== null,
          asExpert,
          title: who.title,
          withName: who.counterpart,
        },
      ];
    })
    .sort(nextFirst(now));
}

function NextBlock({
  session,
  orgId,
  viewerId,
  viewerZone,
  now,
}: Readonly<{
  session: Session;
  orgId: string;
  viewerId: string;
  viewerZone: ViewerZone;
  now: Date;
}>) {
  const join = useLazyJoinMeeting();
  const [joining, setJoining] = useState(false);
  const { item, slot, joinable, asExpert, withName } = session;

  const onJoin = async () => {
    setJoining(true);
    const who = resolveIdentity(item, viewerId);
    const opened = await join(
      {
        id: item.id,
        appointmentType: item.appointmentType,
        occurrences: item.occurrences,
        organizationId: orgId,
        expertUserId: who.expertUserId,
        learnerUserId: who.learnerUserId,
      },
      slot,
    );
    if (!opened) setJoining(false);
  };

  const block = (
    <NextSession
      away={awayLabel(session, viewerZone.zone, now)}
      when={dayAndTime(session.startsAt, viewerZone, now)}
      title={session.title}
      person={{ name: withName ?? session.title, image: null }}
      detail={[withName, untilLabel(session, viewerZone)]
        .filter(Boolean)
        .join(" · ")}
      openHref={`/dashboard/organization/${orgId}/appointments/${item.id}`}
      onJoin={joinable ? () => void onJoin() : undefined}
      joining={joining}
      joinNote={
        joinable
          ? undefined
          : joinOpensNote(
              session.startsAt,
              asExpert ? EXPERT_JOIN_WINDOW_MS : LEARNER_JOIN_WINDOW_MS,
              viewerZone,
              now,
            )
      }
    />
  );
  // Join needs a connected video client, so it connects only when offered.
  return joinable ? (
    <StreamProvider userId={viewerId} enableChat={false} enableVideo={true}>
      {block}
    </StreamProvider>
  ) : (
    block
  );
}

function allowanceMeter(a: MemberAllowance) {
  let label = `${a.used} sessions so far`;
  if (a.unit === "RUPEES") {
    label = `${rupees(a.used)} of ${rupees(a.total ?? 0)}`;
  } else if (a.total !== null) {
    label = `${a.used} of ${a.total} sessions`;
  }
  return { used: a.used, total: a.total, label };
}

function AllowancePanel({
  allowances,
  orgName,
  href,
  zone,
}: Readonly<{
  allowances: MemberAllowance[];
  orgName: string;
  href: string;
  zone: string;
}>) {
  const monthly = allowances.every((a) => a.cycle === "MONTHLY");
  return (
    <Panel
      title={monthly ? "What you have left this month" : "What you have left"}
      action={<PanelLink href={href}>My program</PanelLink>}
    >
      {allowances.length === 0 ? (
        <EmptyState
          className="px-5"
          title="You’re not on a program yet"
          description={`When someone at ${orgName} adds you to a program, you’ll see what it covers here.`}
        />
      ) : (
        <PanelRows>
          {allowances.map((a) => {
            const covers = a.covers.map((c) => COVERS[c]);
            const kinds =
              covers.length > 1
                ? `${covers.slice(0, -1).join(", ")} and ${covers.at(-1)}`
                : (covers[0] ?? "all sessions");
            const again =
              a.total === null
                ? ""
                : ` · starts again ${formatInViewerZone(
                    // The cycle's last instant: the day after it is the next one.
                    new Date(new Date(a.periodEnd).getTime() + 1000),
                    zone,
                    "d MMMM",
                  )}`;
            return (
              <LinkRow
                key={a.id}
                href={href}
                title={a.name}
                detail={`${kinds.charAt(0).toUpperCase()}${kinds.slice(1)}${again}`}
              >
                <UsageMeter {...allowanceMeter(a)} />
              </LinkRow>
            );
          })}
        </PanelRows>
      )}
    </Panel>
  );
}

export function MemberOverview({
  orgId,
  orgName,
  viewerId,
  viewer,
  kind,
  data,
}: Readonly<{
  orgId: string;
  orgName: string;
  viewerId: string;
  viewer: OrgViewer;
  kind: MemberKind;
  data: OrgMemberOverview;
}>) {
  const viewerZone = useViewerZone();
  const now = useNowTick();
  const base = `/dashboard/organization/${orgId}`;
  const evidence = useQuery({
    queryKey: ["org-overview-evidence", orgId],
    queryFn: () => fetchEvidence(orgId),
  });
  const earnings = useQuery({
    queryKey: ["org-overview-own-earnings", orgId],
    queryFn: () => fetchOwnEarnings(orgId),
    enabled: kind === "expert" && viewer.expertProfileId !== null,
  });

  const [next, ...later] = toSessions(
    data.sessions as unknown as MyAppointmentItem[],
    viewerId,
    now,
  );
  const needs = [
    ...(data.owed ? owedItems(data.owed) : []),
    ...(canOpenOrgPage(viewer, `${base}/requests`)
      ? requestItems(data.requestCount, orgId)
      : []),
    ...evidenceItems(evidence.data ?? [], orgId, viewerZone.zone),
  ];

  const figures: FigureRow[] = [];
  if (kind === "expert") {
    const href = `${base}/compensation`;
    if (earnings.data) {
      figures.push(
        {
          label: "Ready for your payout",
          value: rupees(earnings.data.available),
          hint: `Earned with ${orgName}`,
          href,
        },
        {
          label: "Still in the refund window",
          value: rupees(earnings.data.pending),
          hint: "Ready once it closes",
          href,
        },
      );
    }
    if (data.expertShareBps !== null) {
      figures.push({
        label: "Your share",
        value: `${data.expertShareBps / 100}%`,
        hint: "of each session",
        href,
      });
    }
  }

  const rows = later
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
    .slice(0, COMING_SHOWN)
    .map((s) => ({
      key: s.item.id,
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      title: s.title,
      href: `${base}/appointments/${s.item.id}`,
      person: { name: s.withName ?? s.title, image: null },
      detail: [humanizeEnum(s.item.appointmentType), s.withName]
        .filter(Boolean)
        .join(" · "),
    }));

  const descriptions: Record<MemberKind, string> = {
    learner: `What ${orgName} covers for you.`,
    expert: `Your sessions and pay with ${orgName}.`,
    member: `Your sessions with ${orgName}.`,
  };
  const emptyComing: ReactNode = next ? (
    <EmptyState className="px-5" title="Nothing else booked" />
  ) : (
    <EmptyState
      className="px-5"
      title="No sessions yet"
      description={
        kind === "expert"
          ? `Sessions people book with you through ${orgName} show here.`
          : `Sessions you book through ${orgName} show here.`
      }
    />
  );

  const main = (
    <>
      {next && (
        <NextBlock
          session={next}
          orgId={orgId}
          viewerId={viewerId}
          viewerZone={viewerZone}
          now={now}
        />
      )}
      <Needs items={needs} incomplete={evidence.isError || earnings.isError} />
      {kind === "learner" && (
        <AllowancePanel
          allowances={data.allowances}
          orgName={orgName}
          href={`${base}/my-program`}
          zone={viewerZone.zone}
        />
      )}
      <ComingDays
        rows={rows}
        viewerZone={viewerZone}
        now={now}
        allHref={`${base}/appointments`}
        empty={emptyComing}
      />
    </>
  );

  return (
    <OverviewPage description={descriptions[kind]}>
      {kind === "expert" ? (
        <Columns side={<FiguresPanel title="Your pay" rows={figures} />}>
          {main}
        </Columns>
      ) : (
        <div className="space-y-6">{main}</div>
      )}
    </OverviewPage>
  );
}
