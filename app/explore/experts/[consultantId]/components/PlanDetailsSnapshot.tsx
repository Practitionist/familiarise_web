"use client";

import Link from "next/link";
import type { PlanLevel } from "@prisma/client";
import { ArrowUpRight, BookOpen, CheckCircle2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
    detailHref: `/explore/programs/plans/subscriptions/${plan.id}`,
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
  return (
    <h5 className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
      {children}
    </h5>
  );
}

/** "+N more" (or "+N more sessions"), linking to the plan page that lists them all. */
function MoreLink({
  remaining,
  noun,
  href,
}: Readonly<{ remaining: number; noun?: string; href: string }>) {
  if (remaining <= 0) return null;
  return (
    <Link
      href={href}
      className="mt-3 inline-block text-sm font-medium text-foreground underline-offset-4 hover:underline"
    >
      +{remaining} more{noun ? ` ${noun}` : ""}
    </Link>
  );
}

function SnapshotFacts({ facts }: Readonly<{ facts: readonly PlanFact[] }>) {
  return (
    <dl className="flex flex-wrap gap-3">
      {facts.map((fact) => (
        <div
          key={fact.label}
          className="min-w-[7rem] flex-1 rounded-xl border border-border/70 bg-muted/30 px-3 py-2.5"
        >
          <dt className="text-xs text-muted-foreground">{fact.label}</dt>
          <dd className="mt-0.5 break-words text-sm font-semibold text-foreground">
            {fact.value}
          </dd>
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
      <ul className="space-y-2">
        {items.slice(0, PREVIEW_COUNT).map((item) => (
          <li
            key={item}
            className="flex min-w-0 items-start gap-2 text-sm text-foreground"
          >
            <CheckCircle2
              aria-hidden="true"
              className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600"
            />
            <span className="min-w-0 break-words">{item}</span>
          </li>
        ))}
      </ul>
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
    <div>
      <BlockHeading>
        {`Roadmap (${contents.length} session${contents.length === 1 ? "" : "s"})`}
      </BlockHeading>
      <ol className="space-y-2.5">
        {contents.slice(0, PREVIEW_COUNT).map((item) => (
          <li
            key={item.id}
            className="rounded-lg border border-border/60 bg-background p-3"
          >
            <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
              <span>Session {item.order}</span>
              {item.hoursAllotted ? <span>{item.hoursAllotted}h</span> : null}
            </div>
            <p className="mt-1 break-words text-sm font-semibold text-foreground">
              {item.title}
            </p>
            {item.description && (
              <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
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
    </div>
  );
}

function SnapshotHeader({ active }: Readonly<{ active: ActivePlan }>) {
  const { plan } = active;
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary" className="bg-muted text-muted-foreground">
          {KIND_LABEL[active.kind]}
        </Badge>
        {active.trialEnabled && (
          <Badge variant="secondary" className="bg-emerald-50 text-emerald-700">
            Trial available
          </Badge>
        )}
      </div>
      <h4 className="break-words text-xl font-bold text-foreground md:text-2xl">
        {plan.title}
      </h4>
      {plan.subtitle && (
        <p className="break-words text-sm font-medium text-muted-foreground">
          {plan.subtitle}
        </p>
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
    <section
      aria-labelledby="plan-details-heading"
      className="min-w-0 space-y-6 rounded-2xl border border-border bg-card p-5 md:p-8"
    >
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted">
          <BookOpen
            aria-hidden="true"
            className="h-5 w-5 text-muted-foreground"
          />
        </div>
        <h3
          id="plan-details-heading"
          className="text-lg font-semibold text-foreground"
        >
          Plans
        </h3>
      </div>

      <SnapshotHeader active={active} />
      <SnapshotFacts facts={active.facts} />
      {description && (
        <p className="line-clamp-4 break-words text-sm leading-relaxed text-muted-foreground">
          {description}
        </p>
      )}
      <BulletBlock
        heading="What you'll get out of it"
        items={filled(active.plan.learningOutcomes)}
        detailHref={active.detailHref}
      />
      <BulletBlock
        heading="What's included"
        items={filled(active.plan.whatsIncluded)}
        detailHref={active.detailHref}
      />
      <SnapshotRoadmapPreview
        contents={active.contents}
        detailHref={active.detailHref}
      />
      <Button asChild size="sm" className="h-10 rounded-xl px-4">
        <Link href={active.detailHref}>
          View full details
          <ArrowUpRight aria-hidden="true" className="ml-1.5 h-4 w-4" />
        </Link>
      </Button>
    </section>
  );
}
