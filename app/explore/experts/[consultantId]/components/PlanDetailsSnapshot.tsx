"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import type { PlanLevel } from "@prisma/client";
import {
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  FileText,
  Layers,
  Users,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { planLevelLabel } from "@/lib/labels/plan-labels";
import { planTotalHours } from "@/lib/booking/entitlement";
import { planDurationText } from "@/lib/offerings/plan-length-copy";
import { cn } from "@/utils/tailwind";
import type { ServiceTab } from "@/lib/explore/plan-selection";

interface SnapshotPlanBase {
  id: string;
  title: string;
  subtitle?: string | null;
  description?: string | null;
  pricePaise: number;
  language?: string | null;
  level?: PlanLevel | null;
  prerequisites?: string | null;
  materialProvided?: string | null;
  learningOutcomes?: readonly string[] | null;
  targetAudience?: readonly string[] | null;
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
  activeServiceTab: ServiceTab;
  onServiceTabChange: (tab: ServiceTab) => void;
  selectedConsultationPlanId: string;
  onSelectConsultationPlanId: (planId: string) => void;
  selectedMentorshipPlanId: string;
  onSelectMentorshipPlanId: (planId: string) => void;
}

interface Fact {
  label: string;
  value: string;
}

interface ActivePlan {
  plan: SnapshotPlanBase;
  kind: ServiceTab;
  facts: Fact[];
  priceUnit: string;
  detailHref: string;
  trialEnabled: boolean;
  contents: readonly SnapshotMentorshipContent[];
}

const ROADMAP_PREVIEW_COUNT = 4;
const LIST_PREVIEW_COUNT = 6;

const TAB_LABEL: Record<ServiceTab, string> = {
  consultation: "Consultation",
  mentorship: "Mentorship",
};

const hoursText = (hours: number) => `${hours} hour${hours === 1 ? "" : "s"}`;

const consultationChip = (plan: SnapshotConsultationPlan) =>
  `${hoursText(plan.durationInHours)} · ${plan.title}`;

const mentorshipChip = (plan: SnapshotMentorshipPlan) =>
  `${planDurationText(plan)} · ${plan.title}`;

const filled = (items?: readonly string[] | null) =>
  (items ?? []).map((item) => item.trim()).filter(Boolean);

function sharedFacts(plan: SnapshotPlanBase): Fact[] {
  const facts: Fact[] = [];
  if (plan.level)
    facts.push({ label: "Level", value: planLevelLabel(plan.level) });
  if (plan.language) facts.push({ label: "Language", value: plan.language });
  return facts;
}

function consultationActive(plan: SnapshotConsultationPlan): ActivePlan {
  return {
    plan,
    kind: "consultation",
    facts: [
      { label: "Duration", value: hoursText(plan.durationInHours) },
      { label: "Format", value: "One-to-one" },
      ...sharedFacts(plan),
    ],
    priceUnit: "per session",
    detailHref: `/explore/programs/plans/consultations/${plan.id}`,
    trialEnabled: false,
    contents: [],
  };
}

function mentorshipActive(plan: SnapshotMentorshipPlan): ActivePlan {
  const perWeek = `${plan.sessionsPerWeek} session${plan.sessionsPerWeek === 1 ? "" : "s"} a week`;
  return {
    plan,
    kind: "mentorship",
    facts: [
      { label: "Length", value: planDurationText(plan) },
      {
        label: "Sessions",
        value: `${plan.totalSessions} · ${planTotalHours(plan)}h total`,
      },
      {
        label: "Cadence",
        value: `${perWeek} · ${plan.sessionDurationInHours}h each`,
      },
      ...sharedFacts(plan),
    ],
    priceUnit: `for ${planDurationText(plan)}`,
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

/** The plan on show: the asked-for tab when the expert sells that kind, else the other. */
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

function ToggleChip({
  pressed,
  onClick,
  children,
  shape,
}: Readonly<{
  pressed: boolean;
  onClick: () => void;
  children: ReactNode;
  shape: "pill" | "chip";
}>) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        shape === "pill"
          ? "rounded-lg px-3 py-1.5"
          : "rounded-lg border px-2.5 py-1",
        pressed && shape === "pill" && "bg-card text-foreground shadow-sm",
        pressed &&
          shape === "chip" &&
          "border-primary bg-primary text-primary-foreground",
        !pressed && "text-muted-foreground hover:text-foreground",
        !pressed && shape === "chip" && "border-border bg-background",
      )}
    >
      {children}
    </button>
  );
}

function SnapshotSwitcherBar({
  active,
  props,
}: Readonly<{
  active: ActivePlan;
  props: Readonly<PlanDetailsSnapshotProps>;
}>) {
  const showTabs =
    props.consultationPlans.length > 0 && props.mentorshipPlans.length > 0;
  const chips =
    active.kind === "consultation"
      ? props.consultationPlans.map((plan) => ({
          id: plan.id,
          label: consultationChip(plan),
          onSelect: () => props.onSelectConsultationPlanId(plan.id),
        }))
      : props.mentorshipPlans.map((plan) => ({
          id: plan.id,
          label: mentorshipChip(plan),
          onSelect: () => props.onSelectMentorshipPlanId(plan.id),
        }));
  if (!showTabs && chips.length < 2) return null;

  return (
    <div className="flex flex-wrap items-center gap-3">
      {showTabs && (
        <fieldset className="m-0 inline-flex min-w-0 items-center rounded-xl border border-border bg-muted p-1">
          <legend className="sr-only">Plan type</legend>
          {(["consultation", "mentorship"] as const).map((tab) => (
            <ToggleChip
              key={tab}
              shape="pill"
              pressed={active.kind === tab}
              onClick={() => props.onServiceTabChange(tab)}
            >
              {TAB_LABEL[tab]}
            </ToggleChip>
          ))}
        </fieldset>
      )}
      {chips.length > 1 && (
        <fieldset className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0">
          <legend className="sr-only">{`${TAB_LABEL[active.kind]} plans`}</legend>
          {chips.map((chip) => (
            <ToggleChip
              key={chip.id}
              shape="chip"
              pressed={chip.id === active.plan.id}
              onClick={chip.onSelect}
            >
              {chip.label}
            </ToggleChip>
          ))}
        </fieldset>
      )}
    </div>
  );
}

function SnapshotFacts({ facts }: Readonly<{ facts: readonly Fact[] }>) {
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {facts.map((fact) => (
        <div
          key={fact.label}
          className="rounded-xl border border-border/70 bg-muted/30 p-3"
        >
          <dt className="text-xs text-muted-foreground">{fact.label}</dt>
          <dd className="mt-1 text-sm font-semibold text-foreground">
            {fact.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function BulletColumn({
  heading,
  items,
}: Readonly<{ heading: string; items: readonly string[] }>) {
  return (
    <div className="rounded-xl border border-border/70 bg-muted/30 p-4">
      <h4 className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {heading}
      </h4>
      <ul className="space-y-2">
        {items.slice(0, LIST_PREVIEW_COUNT).map((item) => (
          <li
            key={item}
            className="flex items-start gap-2 text-sm text-foreground"
          >
            <CheckCircle2
              aria-hidden="true"
              className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600"
            />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SnapshotBulletColumns({ plan }: Readonly<{ plan: SnapshotPlanBase }>) {
  const outcomes = filled(plan.learningOutcomes);
  const included = filled(plan.whatsIncluded);
  if (outcomes.length === 0 && included.length === 0) return null;
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      {outcomes.length > 0 && (
        <BulletColumn heading="What you'll get out of it" items={outcomes} />
      )}
      {included.length > 0 && (
        <BulletColumn heading="What's included" items={included} />
      )}
    </div>
  );
}

function MetadataCard({
  icon,
  heading,
  children,
}: Readonly<{ icon: ReactNode; heading: string; children: ReactNode }>) {
  return (
    <div className="rounded-xl border border-border/70 bg-background p-4">
      <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {icon}
        {heading}
      </h4>
      {children}
    </div>
  );
}

function SnapshotMetadataRow({ plan }: Readonly<{ plan: SnapshotPlanBase }>) {
  const audience = filled(plan.targetAudience);
  const prerequisites = plan.prerequisites?.trim();
  const materials = plan.materialProvided?.trim();
  if (audience.length === 0 && !prerequisites && !materials) return null;
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
      {audience.length > 0 && (
        <MetadataCard
          icon={<Users aria-hidden="true" className="h-3.5 w-3.5" />}
          heading="Who it's for"
        >
          <ul className="space-y-1 text-sm text-muted-foreground">
            {audience.slice(0, 4).map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </MetadataCard>
      )}
      {prerequisites && (
        <MetadataCard
          icon={<Layers aria-hidden="true" className="h-3.5 w-3.5" />}
          heading="Prerequisites"
        >
          <p className="text-sm leading-relaxed text-muted-foreground">
            {prerequisites}
          </p>
        </MetadataCard>
      )}
      {materials && (
        <MetadataCard
          icon={<FileText aria-hidden="true" className="h-3.5 w-3.5" />}
          heading="Materials"
        >
          <p className="text-sm leading-relaxed text-muted-foreground">
            {materials}
          </p>
        </MetadataCard>
      )}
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
  const preview = contents.slice(0, ROADMAP_PREVIEW_COUNT);
  const remaining = contents.length - preview.length;
  return (
    <div className="space-y-3 rounded-xl border border-border/70 bg-muted/20 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Roadmap ({contents.length} session{contents.length === 1 ? "" : "s"})
        </h4>
        {remaining > 0 && (
          <Link
            href={detailHref}
            className="text-xs font-medium text-foreground hover:underline"
          >
            +{remaining} more on the plan page
          </Link>
        )}
      </div>
      <ol className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {preview.map((item) => (
          <li
            key={item.id}
            className="rounded-lg border border-border/60 bg-background p-3"
          >
            <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
              <span>Session {item.order}</span>
              {item.hoursAllotted ? <span>{item.hoursAllotted}h</span> : null}
            </div>
            <p className="mt-1 line-clamp-1 text-sm font-semibold text-foreground">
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
    </div>
  );
}

function SnapshotHeader({ active }: Readonly<{ active: ActivePlan }>) {
  const { formatBuyerPrice } = useBuyerPrice();
  const { plan } = active;
  return (
    <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary" className="bg-muted text-muted-foreground">
            {TAB_LABEL[active.kind]}
          </Badge>
          {active.trialEnabled && (
            <Badge
              variant="secondary"
              className="bg-emerald-50 text-emerald-700"
            >
              Trial available
            </Badge>
          )}
        </div>
        <h4 className="text-xl font-bold text-foreground md:text-2xl">
          {plan.title}
        </h4>
        {plan.subtitle && (
          <p className="text-sm font-medium text-muted-foreground">
            {plan.subtitle}
          </p>
        )}
      </div>
      <div className="flex shrink-0 flex-col items-start gap-3 lg:items-end">
        <p className="lg:text-right">
          <span className="text-2xl font-bold text-foreground md:text-3xl">
            {formatBuyerPrice(plan.pricePaise)}
          </span>
          <span className="ml-1.5 text-xs text-muted-foreground">
            {active.priceUnit}
          </span>
        </p>
        <Button asChild size="sm" className="h-10 rounded-xl px-4">
          <Link href={active.detailHref}>
            View full details
            <ArrowUpRight aria-hidden="true" className="ml-1.5 h-4 w-4" />
          </Link>
        </Button>
      </div>
    </div>
  );
}

/**
 * The selected 1:1 plan, read from the plan's own fields only, beside the
 * pricing sidebar it stays in step with. Nothing when the expert sells no 1:1 plan.
 */
export function PlanDetailsSnapshot(props: Readonly<PlanDetailsSnapshotProps>) {
  const active = resolveActivePlan(props);
  if (!active) return null;
  const description = active.plan.description?.trim();

  return (
    <section
      aria-labelledby="plan-details-heading"
      className="space-y-4 rounded-2xl border border-border bg-card p-6 md:p-8"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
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
        <SnapshotSwitcherBar active={active} props={props} />
      </div>

      <div className="space-y-6 rounded-2xl border border-border/70 p-5 md:p-6">
        <SnapshotHeader active={active} />
        {description && (
          <p className="line-clamp-4 text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        )}
        <SnapshotFacts facts={active.facts} />
        <SnapshotBulletColumns plan={active.plan} />
        <SnapshotMetadataRow plan={active.plan} />
        <SnapshotRoadmapPreview
          contents={active.contents}
          detailHref={active.detailHref}
        />
      </div>
    </section>
  );
}
