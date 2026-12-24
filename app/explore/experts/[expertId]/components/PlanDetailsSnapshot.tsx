"use client";

import Link from "next/link";
import type { PlanLevel } from "@prisma/client";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { Fold, RuledList } from "@/components/explore/details/lists";
import {
  PRIMARY,
  SUBTITLE,
  TEXT_LINK,
} from "@/components/explore/details/styles";
import {
  consultationFacts,
  mentorshipFacts,
  type PlanFact,
} from "@/lib/explore/plan-facts";
import type { ServiceTab } from "@/lib/explore/plan-selection";

interface SnapshotPlanBase {
  id: string;
  title: string;
  subtitle?: string | null;
  description?: string | null;
  language?: string | null;
  level?: PlanLevel | null;
  learningOutcomes?: readonly string[] | null;
  whatsIncluded?: readonly string[] | null;
}

export interface SnapshotConsultationPlan extends SnapshotPlanBase {
  durationInHours: number;
}

interface SnapshotMentorshipContent {
  id: string;
  title: string;
  description?: string | null;
  order: number;
  hoursAllotted?: number | null;
}

export interface SnapshotMentorshipPlan extends SnapshotPlanBase {
  durationInMonths: number;
  durationInWeeks?: number | null;
  sessionsPerWeek: number;
  sessionDurationInHours: number;
  totalSessions: number;
  trialEnabled?: boolean | null;
  mentorshipContents?: readonly SnapshotMentorshipContent[] | null;
}

export interface PlanDetailsSnapshotProps {
  consultationPlans: readonly SnapshotConsultationPlan[];
  mentorshipPlans: readonly SnapshotMentorshipPlan[];
  /** The kind and plans chosen in the booking panel. */
  activeServiceTab: ServiceTab;
  selectedConsultationPlanId: string;
  selectedMentorshipPlanId: string;
}

interface ActivePlan {
  plan: SnapshotPlanBase;
  kind: ServiceTab;
  facts: PlanFact[];
  detailHref: string;
  trialEnabled: boolean;
  contents: readonly SnapshotMentorshipContent[];
}

/** Each list shows this many items, then a count of the rest. */
const PREVIEW_COUNT = 4;

const KIND_LABEL: Record<ServiceTab, string> = {
  consultation: "Consultation",
  mentorship: "Mentorship",
};

const filled = (items?: readonly string[] | null) =>
  (items ?? []).map((item) => item.trim()).filter(Boolean);

function consultationActive(plan: SnapshotConsultationPlan): ActivePlan {
  return {
    plan,
    kind: "consultation",
    facts: consultationFacts(plan),
    detailHref: `/explore/programs/plans/consultations/${plan.id}`,
    trialEnabled: false,
    contents: [],
  };
}

function mentorshipActive(plan: SnapshotMentorshipPlan): ActivePlan {
  return {
    plan,
    kind: "mentorship",
    facts: mentorshipFacts(plan),
    detailHref: `/explore/programs/plans/mentorships/${plan.id}`,
    trialEnabled: plan.trialEnabled === true,
    contents: plan.mentorshipContents ?? [],
  };
}

function byIdOrFirst<T extends { id: string }>(
  plans: readonly T[],
  id: string,
): T | undefined {
  return plans.find((plan) => plan.id === id) ?? plans[0];
}

/** The plan on show: the asked-for kind when the expert sells it, else the other. */
function resolveActivePlan(
  props: Readonly<PlanDetailsSnapshotProps>,
): ActivePlan | null {
  const consultation = byIdOrFirst(
    props.consultationPlans,
    props.selectedConsultationPlanId,
  );
  const mentorship = byIdOrFirst(
    props.mentorshipPlans,
    props.selectedMentorshipPlanId,
  );
  const wantsMentorship = props.activeServiceTab === "mentorship";
  if (mentorship && (wantsMentorship || !consultation)) {
    return mentorshipActive(mentorship);
  }
  return consultation ? consultationActive(consultation) : null;
}

function BlockHeading({ children }: Readonly<{ children: string }>) {
  return <h4 className="mb-2 font-bold">{children}</h4>;
}

/** "+N more" (or "+N more sessions"), linking to the plan page that lists them all. */
function MoreLink({
  remaining,
  noun,
  href,
}: Readonly<{ remaining: number; noun?: string; href: string }>) {
  if (remaining <= 0) return null;
  return (
    <Link href={href} className={TEXT_LINK}>
      +{remaining} more{noun ? ` ${noun}` : ""}
    </Link>
  );
}

function SnapshotFacts({ facts }: Readonly<{ facts: readonly PlanFact[] }>) {
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
      {facts.map((fact) => (
        <div key={fact.label} className="min-w-0">
          <dt className="text-sm text-zinc-600">{fact.label}</dt>
          <dd className="break-words font-bold">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function BulletBlock({
  heading,
  items,
  detailHref,
}: Readonly<{
  heading: string;
  items: readonly string[];
  detailHref: string;
}>) {
  if (items.length === 0) return null;
  return (
    <div>
      <BlockHeading>{heading}</BlockHeading>
      <RuledList items={items.slice(0, PREVIEW_COUNT)} />
      <MoreLink remaining={items.length - PREVIEW_COUNT} href={detailHref} />
    </div>
  );
}

function SnapshotRoadmapPreview({
  contents,
  detailHref,
}: Readonly<{
  contents: readonly SnapshotMentorshipContent[];
  detailHref: string;
}>) {
  if (contents.length === 0) return null;
  return (
    <Fold
      title={`Roadmap (${contents.length} session${contents.length === 1 ? "" : "s"})`}
    >
      <ol>
        {contents.slice(0, PREVIEW_COUNT).map((item) => (
          <li
            key={item.id}
            className="border-t-[1.5px] border-page-line py-3 first:border-t-0"
          >
            <p className="text-sm text-zinc-600">
              <span>Session {item.order}</span>
              {item.hoursAllotted ? (
                <span> · {item.hoursAllotted}h</span>
              ) : null}
            </p>
            <p className="break-words font-bold">{item.title}</p>
            {item.description && (
              <p className="line-clamp-2 text-sm text-zinc-600">
                {item.description}
              </p>
            )}
          </li>
        ))}
      </ol>
      <MoreLink
        remaining={contents.length - PREVIEW_COUNT}
        noun="sessions"
        href={detailHref}
      />
    </Fold>
  );
}

function SnapshotHeader({ active }: Readonly<{ active: ActivePlan }>) {
  const { plan } = active;
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2 text-sm font-bold">
        <span className="rounded-full bg-page-deep px-3 py-1 text-white">
          {KIND_LABEL[active.kind]}
        </span>
        {active.trialEnabled && (
          <span className="rounded-full bg-page-soft px-3 py-1 text-page-deep">
            Trial available
          </span>
        )}
      </div>
      <h3 className={`${SUBTITLE} mt-3.5 break-words`}>{plan.title}</h3>
      {plan.subtitle && (
        <p className="mt-1 break-words text-fluid-lg">{plan.subtitle}</p>
      )}
    </div>
  );
}

/**
 * The plan chosen in the booking panel, read from the plan's own fields only,
 * in one column. Nothing when the expert sells no 1:1 plan.
 */
export function PlanDetailsSnapshot(props: Readonly<PlanDetailsSnapshotProps>) {
  const active = resolveActivePlan(props);
  if (!active) return null;
  const description = active.plan.description?.trim();

  return (
    <DetailsSection
      id="plans"
      title="Plans"
      intro={
        <>
          This follows the plan you choose in the booking panel.{" "}
          <a href="#booking-card" className={TEXT_LINK}>
            Change plan
          </a>
        </>
      }
    >
      <div aria-live="polite" className="space-y-6">
        <SnapshotHeader active={active} />
        <SnapshotFacts facts={active.facts} />
        {description && (
          <p className="line-clamp-4 max-w-[34em] break-words">{description}</p>
        )}
        <BulletBlock
          heading="What you’ll get out of it"
          items={filled(active.plan.learningOutcomes)}
          detailHref={active.detailHref}
        />
        <BulletBlock
          heading="What’s included"
          items={filled(active.plan.whatsIncluded)}
          detailHref={active.detailHref}
        />
        <SnapshotRoadmapPreview
          contents={active.contents}
          detailHref={active.detailHref}
        />
        <Link href={active.detailHref} className={PRIMARY}>
          View full details
        </Link>
      </div>
    </DetailsSection>
  );
}
