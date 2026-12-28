"use client";

import { memo } from "react";
import { RegistrationBadge } from "@/components/ui/registration-badge";
import { ArrowRight, Flame, Sparkles, Star } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import Image from "next/image";
import Link from "next/link";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { CompanyLogo } from "@/components/ui/company-logo";
import {
  isClassProgram,
  Program,
  PROGRAM_COVER_PLACEHOLDER,
  programScore,
} from "@/lib/explore/programs";
import { LEVEL_LABEL, programFacts } from "@/lib/explore/program-facts";
import type { UpcomingProgram } from "@/lib/data/upcoming-programs";
import { reviewerCountLabel } from "@/lib/reviews-display";
import { cn } from "@/utils/tailwind";
import { z } from "zod";

import { FOCUS } from "./styles";

type ProgramCardVariant = "grid" | "list" | "carousel" | "active" | "added";
export type ProgramBadge = "trending" | "new";

interface ProgramCardProps {
  program: Program;
  variant?: ProgramCardVariant;
  badge?: ProgramBadge;
  viewerOrgs?: Record<string, string>;
  /** The plan's soonest run that has not started, when one is known. */
  next?: UpcomingProgram;
}

const badgeConfig: Record<
  ProgramBadge,
  { label: string; icon: React.ReactNode; className: string }
> = {
  trending: {
    label: "Most active",
    icon: <Flame className="w-3 h-3" />,
    className: "bg-background/90 text-foreground border border-border",
  },
  new: {
    label: "New",
    icon: <Sparkles className="w-3 h-3" />,
    className: "bg-background/90 text-foreground border border-border",
  },
};

function TypeBadge({ type }: { type: "class" | "webinar" }) {
  return (
    <span
      className={`px-3 py-1 rounded-full text-xs font-medium ${
        type === "class"
          ? "bg-primary text-primary-foreground"
          : "bg-card text-foreground"
      }`}
    >
      {type === "class" ? "Class" : "Webinar"}
    </span>
  );
}

function ExtraBadge({ badge }: { badge: ProgramBadge }) {
  const config = badgeConfig[badge];
  return (
    <span
      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium ${config.className}`}
    >
      {config.icon}
      {config.label}
    </span>
  );
}

/** The plan's score, or below the gate the host's score labelled "Instructor". */
function ProgramScoreLine({
  program,
  className,
}: Readonly<{ program: Program; className: string }>) {
  const star = programScore(program);
  if (!star) return null;
  return (
    <div className={className}>
      {star.instructor && (
        <span className="mr-1 text-xs text-muted-foreground">Instructor</span>
      )}
      <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
      <span className="text-xs font-medium text-muted-foreground">
        {star.score.toFixed(1)} ({reviewerCountLabel(star.reviewers)})
      </span>
    </div>
  );
}

/** Extract instructor work experiences (for company logo stickers), including collaborator experiences (deduplicated). */
function getInstructorWorkExperiences(program: Program): Array<{
  company: string;
  companyDomain: string | null;
  isCurrent: boolean;
}> {
  const primaryExps = program.expertProfile?.user?.workExperiences ?? [];

  // Merge collaborator work experiences
  const collaborators = program.collaborators;
  if (!collaborators?.length) return primaryExps;

  const seen = new Set(primaryExps.map((e) => e.company.toLowerCase()));
  const merged = [...primaryExps];
  for (const collab of collaborators) {
    for (const exp of collab.expertProfile?.user?.workExperiences ?? []) {
      const key = exp.company.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(exp);
      }
    }
  }
  return merged;
}

/**
 * Detail URL for a program card. Single source so every variant links the
 * same destination — and, as a plain `href`, every card is hover-prefetched
 * by Next instead of cold-loading on click (was: div[role=button] +
 * router.push, which defeats prefetch entirely).
 */
function planHref(program: Program): string {
  return isClassProgram(program)
    ? `/explore/programs/plans/classes/${program.id}`
    : `/explore/programs/plans/webinars/${program.id}`;
}

const CHIP =
  "inline-flex items-center rounded-full border-[1.5px] border-page-deep px-2.5 py-0.5 text-[0.8125rem] font-bold text-page-deep";

/** The list reads carry topic names, which the shared plan type does not declare. */
const topicNames = z.array(z.object({ name: z.string() })).catch([]);
const topicsOf = (program: Program) =>
  topicNames.parse("topics" in program ? program.topics : []);

const DATE = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  timeZone: "Asia/Kolkata",
});
const CLOCK = new Intl.DateTimeFormat("en-IN", {
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "Asia/Kolkata",
});

const kindLabel = (program: Program) =>
  isClassProgram(program) ? "Class" : "Webinar";

const hasPicture = (program: Program) =>
  program.imageUrl !== PROGRAM_COVER_PLACEHOLDER;

function Picture({
  program,
  sizes,
  className,
  kind = true,
}: Readonly<{
  program: Program;
  sizes: string;
  className: string;
  kind?: boolean;
}>) {
  return (
    <div className={cn("relative overflow-hidden bg-page-deep", className)}>
      {hasPicture(program) ? (
        <Image
          src={program.imageUrl}
          alt=""
          fill
          className="object-cover"
          sizes={sizes}
        />
      ) : (
        kind && (
          <span
            aria-hidden="true"
            className="absolute inset-x-4 bottom-3 line-clamp-2 font-headline text-[clamp(1.5rem,2vw,2.5rem)] font-extrabold leading-[1.05] tracking-[-0.04em] text-page-soft"
          >
            {topicsOf(program)[0]?.name}
          </span>
        )
      )}
      {kind && (
        <span className="absolute left-3 top-3 rounded-full bg-white px-3 py-0.5 text-[0.8125rem] font-bold text-page-deep">
          {kindLabel(program)}
        </span>
      )}
    </div>
  );
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0].toUpperCase())
    .join("");
}

function Teacher({
  program,
  role = false,
}: Readonly<{ program: Program; role?: boolean }>) {
  const name = program.expertProfile?.user?.name;
  const headline = role ? program.expertProfile?.headline : null;
  const image = program.expertProfile?.user?.image;
  if (!name && !headline) return null;
  return (
    <div className="flex items-center gap-2.5 text-sm">
      {name && (
        <Avatar className="h-10 w-10 flex-none">
          {image && <AvatarImage src={image} alt="" className="object-cover" />}
          <AvatarFallback className="bg-page-deep text-sm font-bold text-white">
            {initials(name)}
          </AvatarFallback>
        </Avatar>
      )}
      <p className="min-w-0">
        {name && <span className="block font-bold">{name}</span>}
        {headline && (
          <span className="line-clamp-2 text-zinc-600">{headline}</span>
        )}
      </p>
    </div>
  );
}

function Logos({ program }: Readonly<{ program: Program }>) {
  const experiences = getInstructorWorkExperiences(program);
  if (experiences.length === 0) return null;
  return (
    <ul className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 text-sm font-semibold">
      {experiences.slice(0, 3).map((exp, i) => (
        <li key={`${exp.company}-${i}`} className="flex items-center gap-1.5">
          <CompanyLogo
            companyName={exp.company}
            companyDomain={exp.companyDomain ?? undefined}
            size={22}
          />
          {exp.company}
        </li>
      ))}
      {experiences.length > 3 && (
        <li className="text-zinc-600">+{experiences.length - 3}</li>
      )}
    </ul>
  );
}

function ViewDetails({ program }: Readonly<{ program: Program }>) {
  // Its overlay makes the whole card the link, and keeps prefetch.
  return (
    <Link
      href={planHref(program)}
      aria-label={`View details for ${program.title}`}
      className={cn(
        "inline-flex min-h-11 items-center whitespace-nowrap text-[0.9375rem] font-bold underline underline-offset-[5px] after:absolute after:inset-0",
        FOCUS,
      )}
    >
      View details
    </Link>
  );
}

function Price({
  program,
  className,
}: Readonly<{ program: Program; className?: string }>) {
  return (
    <p
      className={cn(
        "whitespace-nowrap font-headline text-3xl font-extrabold",
        className,
      )}
    >
      {program.pricePaise === 0 ? (
        "Free"
      ) : (
        <BuyerPrice paise={program.pricePaise} />
      )}
    </p>
  );
}

function classStartLine(program: Program, next?: UpcomingProgram) {
  if (next) {
    const starts = new Date(next.startsAt);
    return `Starts ${DATE.format(starts)}, ${CLOCK.format(starts)} IST`;
  }
  return programFacts(program, new Date()).facts.find((fact) =>
    fact.startsWith("Starts "),
  );
}

function lengthLine(program: Program): string {
  return programFacts(program, new Date()).facts[0];
}

function Seats({ next }: Readonly<{ next: UpcomingProgram }>) {
  const taken = next.seats - next.seatsLeft;
  return (
    <div>
      <span
        aria-hidden="true"
        className="mb-1.5 block h-2 overflow-hidden rounded-full bg-zinc-200"
      >
        <span
          className="block h-full bg-page-deep"
          style={{ width: `${(taken / Math.max(1, next.seats)) * 100}%` }}
        />
      </span>
      {next.seatsLeft === 0
        ? "Full"
        : `${next.seatsLeft} of ${next.seats} seats left`}
    </div>
  );
}

function MoreAbout({ program }: Readonly<{ program: Program }>) {
  const lines = isClassProgram(program)
    ? [
        `Each session runs ${program.sessionDurationInHours} ${program.sessionDurationInHours === 1 ? "hour" : "hours"}.`,
        program.lateJoinUntilSession
          ? `You can join late, until session ${program.lateJoinUntilSession} starts.`
          : null,
        "If your teacher cancels a session, it’s made up within 14 days or refunded.",
      ]
    : ["Free to cancel until at least 24 hours before it starts."];
  return (
    <details className="group/more relative z-10">
      <summary
        className={cn(
          "flex min-h-11 cursor-pointer list-none items-center gap-3 text-[0.9375rem] font-bold [&::-webkit-details-marker]:hidden",
          FOCUS,
        )}
      >
        More about this {kindLabel(program).toLowerCase()}
        <span aria-hidden="true" className="text-xl">
          <span className="group-open/more:hidden">+</span>
          <span className="hidden group-open/more:inline">−</span>
        </span>
      </summary>
      <p className="pb-2 text-sm">{lines.filter(Boolean).join(" ")}</p>
    </details>
  );
}

/** The list row and the grid card of the programs listing: one markup, two layouts. */
function ResultCard({
  program,
  badge,
  orgName,
  next,
  grid = false,
}: Readonly<{
  program: Program;
  badge?: ProgramBadge;
  orgName?: string;
  next?: UpcomingProgram;
  grid?: boolean;
}>) {
  const picture = hasPicture(program);
  const collaborators = (program.collaborators ?? [])
    .map((c) => c.expertProfile?.user?.name)
    .filter(Boolean)
    .join(" and ");
  const { includes } = programFacts(program, new Date());
  const level = [LEVEL_LABEL[program.level], program.language]
    .filter(Boolean)
    .join(" · ");
  const topics = topicsOf(program);
  const startLine = isClassProgram(program)
    ? classStartLine(program, next)
    : next && classStartLine(program, next);
  const line = program.subtitle || program.description;
  // Without a picture the text takes its column.
  const textColumn = picture
    ? "md:col-start-2"
    : "md:col-span-2 md:col-start-1";

  return (
    <article
      className={cn(
        "group relative",
        grid
          ? "flex h-full flex-col gap-3.5 rounded-[20px] border-[1.5px] border-page-line p-4"
          : "grid gap-3 border-b-[1.5px] border-page-line py-7 md:grid-cols-[clamp(13rem,20vw,26rem)_minmax(0,1fr)_10.5rem] md:content-start md:gap-x-6 xl:grid-cols-[clamp(16rem,20vw,26rem)_minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,1.1fr)_10rem]",
      )}
    >
      {picture && (
        <Picture
          program={program}
          sizes={
            grid
              ? "(min-width: 1280px) 33vw, (min-width: 768px) 50vw, 100vw"
              : "(min-width: 768px) 26rem, 100vw"
          }
          className={cn(
            "aspect-[16/9] rounded-2xl",
            !grid &&
              "md:col-start-1 md:row-span-3 md:row-start-1 md:aspect-[4/3] md:self-start xl:row-span-1",
          )}
        />
      )}
      <div
        className={cn(
          "flex min-w-0 flex-col gap-2",
          !grid && cn("md:row-start-1", textColumn),
        )}
      >
        <div className="flex flex-wrap gap-2">
          {!picture && <span className={CHIP}>{kindLabel(program)}</span>}
          {program.isRegistered && (
            <RegistrationBadge
              type={isClassProgram(program) ? "class" : "webinar"}
              compact
            />
          )}
          {badge && <ExtraBadge badge={badge} />}
          {orgName && <span className={CHIP}>Recommended by {orgName}</span>}
        </div>
        <h3
          className={cn(
            "font-headline font-extrabold leading-tight tracking-[-0.03em] group-hover:underline",
            grid ? "text-2xl" : "text-2xl md:text-[1.75rem]",
          )}
        >
          {program.title}
        </h3>
        {line && <p className="line-clamp-3 text-[0.9375rem]">{line}</p>}
        {topics.length > 0 && (
          <p className="text-sm text-zinc-600">
            {topics.map((topic) => topic.name).join(", ")}
          </p>
        )}
      </div>
      <div
        className={cn(
          "flex min-w-0 flex-col gap-2",
          !grid &&
            cn(
              "md:row-start-2 xl:col-span-1 xl:col-start-3 xl:row-start-1",
              textColumn,
            ),
        )}
      >
        <Teacher program={program} role />
        {collaborators && <p className="text-sm">With {collaborators}</p>}
        <Logos program={program} />
        {level && <p className="text-sm text-zinc-600">{level}</p>}
      </div>
      <div
        className={cn(
          "flex min-w-0 flex-col gap-2 text-sm",
          !grid &&
            cn(
              "md:row-start-3 xl:col-span-1 xl:col-start-4 xl:row-start-1",
              textColumn,
            ),
        )}
      >
        <p>
          {startLine && <span className="block font-bold">{startLine}</span>}
          {lengthLine(program)}
        </p>
        {next && <Seats next={next} />}
        {includes.length > 0 && (
          <p className="font-bold">{includes.join(" · ")}</p>
        )}
        <MoreAbout program={program} />
      </div>
      <div
        className={cn(
          "flex flex-col items-start gap-1",
          grid
            ? "mt-auto"
            : "md:col-start-3 md:row-span-3 md:row-start-1 md:items-end md:text-right xl:col-start-5 xl:row-span-1",
        )}
      >
        <Price program={program} />
        <ProgramScoreLine
          program={program}
          className={cn(
            "flex flex-wrap items-center gap-1",
            !grid && "md:justify-end",
          )}
        />
        <ViewDetails program={program} />
      </div>
    </article>
  );
}

/** The dark card of the "Most active this month" shelf. */
function ActiveCard({
  program,
  badge,
  orgName,
}: Readonly<{ program: Program; badge?: ProgramBadge; orgName?: string }>) {
  return (
    <article className="group relative flex h-full flex-col overflow-hidden rounded-[22px] border border-zinc-700 bg-zinc-900 text-white [&_.text-zinc-600]:text-zinc-400">
      <Picture
        program={program}
        sizes="(min-width: 768px) 25vw, 84vw"
        className="aspect-[16/10]"
      />
      <div className="flex flex-1 flex-col gap-2 p-4 text-sm">
        <div className="flex flex-wrap gap-2">
          {badge && <ExtraBadge badge={badge} />}
          {program.isRegistered && (
            <RegistrationBadge
              type={isClassProgram(program) ? "class" : "webinar"}
              compact
            />
          )}
          {orgName && (
            <span className="rounded-full bg-zinc-800 px-2.5 py-0.5 text-xs font-medium">
              Recommended by {orgName}
            </span>
          )}
        </div>
        <h3 className="font-headline text-2xl font-extrabold leading-tight tracking-[-0.03em] group-hover:underline">
          {program.title}
        </h3>
        {program.description && (
          <p className="line-clamp-2 text-zinc-400">{program.description}</p>
        )}
        <Teacher program={program} />
        <Logos program={program} />
        <div className="mt-auto flex flex-wrap items-center justify-between gap-x-3 pt-2 [&_a]:focus-visible:outline-white">
          <Price program={program} className="text-[1.75rem]" />
          <ViewDetails program={program} />
        </div>
      </div>
    </article>
  );
}

/** The compact card of the "Newly added" shelf. */
function AddedCard({
  program,
  badge,
  orgName,
}: Readonly<{ program: Program; badge?: ProgramBadge; orgName?: string }>) {
  const picture = hasPicture(program);
  const name = program.expertProfile?.user?.name;
  return (
    <article
      className={cn(
        "group relative grid h-full content-start gap-4 border-t-4 border-page-deep pt-3.5",
        picture &&
          "grid-cols-[6rem_minmax(0,1fr)] md:grid-cols-[42%_minmax(0,1fr)]",
      )}
    >
      {picture && (
        <Picture
          program={program}
          sizes="(min-width: 768px) 12vw, 96px"
          className="aspect-square self-start rounded-[14px]"
          kind={false}
        />
      )}
      <div className="flex min-w-0 flex-col items-start gap-1 text-sm">
        <div className="flex flex-wrap gap-2">
          {badge && <ExtraBadge badge={badge} />}
          <span className={CHIP}>{kindLabel(program)}</span>
          {program.isRegistered && (
            <RegistrationBadge
              type={isClassProgram(program) ? "class" : "webinar"}
              compact
            />
          )}
          {orgName && <span className={CHIP}>Recommended by {orgName}</span>}
        </div>
        <h3 className="font-headline text-xl font-extrabold leading-tight group-hover:underline">
          {program.title}
        </h3>
        {program.description && (
          <p className="line-clamp-2 text-zinc-600">{program.description}</p>
        )}
        {name && <p>{name}</p>}
        <Price program={program} className="text-lg" />
        <ViewDetails program={program} />
      </div>
    </article>
  );
}

function CarouselCard({
  program,
  badge,
}: {
  program: Program;
  badge?: ProgramBadge;
}) {
  const workExperiences = getInstructorWorkExperiences(program);

  return (
    <Link
      href={planHref(program)}
      className="group bg-card rounded-2xl overflow-hidden border border-border hover:border-border hover:shadow-xl transition-all duration-300 cursor-pointer flex-shrink-0 snap-start w-[clamp(15rem,calc((100%_-_2.5rem)/3.3),20rem)]"
      aria-label={`View details for ${program.title}`}
    >
      <div className="relative aspect-[16/10] overflow-hidden">
        <Image
          src={program.imageUrl}
          alt={program.title}
          fill
          className="object-cover group-hover:scale-105 transition-transform duration-500"
          sizes="360px"
        />
        <div className="absolute top-3 left-3 flex gap-2">
          <TypeBadge type={program.type} />
          {program.isRegistered && (
            <RegistrationBadge
              type={isClassProgram(program) ? "class" : "webinar"}
              compact
            />
          )}
        </div>
        {badge && (
          <div className="absolute top-3 right-3">
            <ExtraBadge badge={badge} />
          </div>
        )}
      </div>

      <div className="p-4">
        <h3 className="text-base font-semibold text-foreground mb-1 line-clamp-1 group-hover:text-muted-foreground transition-colors">
          {program.title}
        </h3>
        <p className="text-sm text-muted-foreground line-clamp-1 mb-3">
          {program.description}
        </p>
        {/* Wraps at the card's 15rem minimum, where a long price, two logos and
            "View" no longer fit one row inside the overflow-hidden card. */}
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <div className="whitespace-nowrap text-lg font-bold text-foreground">
              <BuyerPrice paise={program.pricePaise} />
            </div>
            {workExperiences.length > 0 && (
              <div className="flex items-center gap-1">
                {workExperiences.slice(0, 2).map((exp, i) => (
                  <CompanyLogo
                    key={`carousel-company-${program.id}-${i}`}
                    companyName={exp.company}
                    companyDomain={exp.companyDomain ?? undefined}
                    size={18}
                    className="border-border"
                  />
                ))}
              </div>
            )}
          </div>
          <div className="flex items-center gap-1 text-sm font-medium text-muted-foreground group-hover:text-foreground transition-colors">
            <span>View</span>
            <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-1 transition-transform" />
          </div>
        </div>
      </div>
    </Link>
  );
}

function ProgramCardImpl({
  program,
  variant = "grid",
  badge,
  viewerOrgs,
  next,
}: ProgramCardProps) {
  // Badge a plan the viewer's organisation sponsors.
  const orgName = program.organizationId
    ? viewerOrgs?.[program.organizationId]
    : undefined;
  const shared = { program, badge, orgName };

  switch (variant) {
    case "carousel":
      return <CarouselCard program={program} badge={badge} />;
    case "active":
      return <ActiveCard {...shared} />;
    case "added":
      return <AddedCard {...shared} />;
    default:
      return <ResultCard {...shared} next={next} grid={variant === "grid"} />;
  }
}

const ProgramCard = memo(ProgramCardImpl);
export default ProgramCard;
