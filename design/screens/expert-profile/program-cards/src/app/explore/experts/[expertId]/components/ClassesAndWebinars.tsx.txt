"use client";

import { ClassPlan, WebinarPlan } from "@prisma/client";
import React, { useId, useMemo, useState } from "react";

import ProgramCard from "@/app/explore/programs/components/ProgramCard";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { FOCUS } from "@/components/explore/details/styles";
import {
  generateProgramImageUrl,
  type ClassInstance,
  type ClassPlanProgram,
  type Program,
  type WebinarPlanProgram,
} from "@/lib/explore/programs";
import { cn } from "@/utils/tailwind";

// pricePaise is number at runtime via the extended client
type ClassPlanRow = Omit<ClassPlan, "pricePaise"> & {
  pricePaise: number;
  /** The next scheduled batch, which the card names as the start date. */
  classes: ClassInstance[];
};
type WebinarPlanRow = Omit<WebinarPlan, "pricePaise"> & { pricePaise: number };

interface ClassesAndWebinarsProps {
  classPlans: ClassPlanRow[];
  webinarPlans: WebinarPlanRow[];
  /** This profile's person score, shown as the instructor's on a plan below the gate. */
  host: { publishedRating: number | null; ratedReviewerCount: number };
  enrolledClassPlanIds?: Set<string>;
  registeredWebinarPlanIds?: Set<string>;
}

export const ClassesAndWebinars: React.FC<ClassesAndWebinarsProps> = ({
  classPlans,
  webinarPlans,
  host,
  enrolledClassPlanIds = new Set(),
  registeredWebinarPlanIds = new Set(),
}) => {
  const [activeTab, setActiveTab] = useState<"classes" | "webinars">("classes");
  const idBase = useId();

  const hasClasses = classPlans.length > 0;
  const hasWebinars = webinarPlans.length > 0;
  const hasContent = hasClasses || hasWebinars;
  // Tabs exist only when there are two kinds to switch between.
  const hasTabs = hasClasses && hasWebinars;
  const tabId = (key: "classes" | "webinars") => `${idBase}-tab-${key}`;
  const panelId = (key: "classes" | "webinars") => `${idBase}-panel-${key}`;

  // Adapt the profile page's plan rows to the `Program` shape ProgramCard
  // consumes, so the card, its badges, price formatting and deep links stay
  // identical to /explore/programs instead of being re-implemented here.
  const classPrograms = useMemo<ClassPlanProgram[]>(
    () =>
      classPlans.map((plan) => ({
        ...plan,
        type: "class" as const,
        classes: plan.classes,
        imageUrl: generateProgramImageUrl(plan.imageUrl),
        isRegistered: enrolledClassPlanIds.has(plan.id),
        expertProfile: host,
      })),
    [classPlans, enrolledClassPlanIds, host],
  );

  const webinarPrograms = useMemo<WebinarPlanProgram[]>(
    () =>
      webinarPlans.map((plan) => ({
        ...plan,
        type: "webinar" as const,
        webinars: [],
        imageUrl: generateProgramImageUrl(plan.imageUrl),
        isRegistered: registeredWebinarPlanIds.has(plan.id),
        expertProfile: host,
      })),
    [webinarPlans, registeredWebinarPlanIds, host],
  );

  // Auto-select webinars if no classes
  React.useEffect(() => {
    if (!hasClasses && hasWebinars) {
      setActiveTab("webinars");
    }
  }, [hasClasses, hasWebinars]);

  if (!hasContent) {
    return null;
  }

  const tabs = [
    { key: "classes" as const, label: "Classes", count: classPlans.length },
    { key: "webinars" as const, label: "Webinars", count: webinarPlans.length },
  ];

  // Arrow keys, Home and End move between tabs and select as they go, the
  // pattern for tabs whose panels are already rendered or cheap to switch to.
  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const keys = tabs.map((t) => t.key);
    const current = keys.indexOf(activeTab);
    let next: number | null = null;
    if (event.key === "ArrowRight") next = (current + 1) % keys.length;
    else if (event.key === "ArrowLeft")
      next = (current - 1 + keys.length) % keys.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = keys.length - 1;
    if (next === null) return;
    event.preventDefault();
    setActiveTab(keys[next]);
    document.getElementById(tabId(keys[next]))?.focus();
  };

  // One ternary, not a nested pair: the subtitle for a profile with a single kind.
  const single = hasClasses
    ? { count: classPlans.length, one: "class", many: "classes" }
    : { count: webinarPlans.length, one: "webinar", many: "webinars" };
  const subtitle = `${single.count} ${single.count === 1 ? single.one : single.many}`;

  const shown: Program[] =
    activeTab === "classes" ? classPrograms : webinarPrograms;

  return (
    <DetailsSection
      id="programs"
      title="Programs by this expert"
      // The tabs already carry both counts; the line only earns its place
      // when there are no tabs to read them from.
      intro={hasTabs ? undefined : subtitle}
    >
      {hasTabs && (
        // Switches between two panels on this page, so it is a tablist.
        // Only the selected tab is in the tab order; arrows move within.
        // The key handler sits on the focusable tabs, not on the list.
        <div
          role="tablist"
          aria-label="Program type"
          className="mb-5 flex flex-wrap gap-2"
        >
          {tabs.map(({ key, label, count }) => (
            <button
              key={key}
              id={tabId(key)}
              type="button"
              role="tab"
              aria-selected={activeTab === key}
              aria-controls={panelId(key)}
              tabIndex={activeTab === key ? 0 : -1}
              onKeyDown={onTabKeyDown}
              onClick={() => setActiveTab(key)}
              className={cn(
                "min-h-[2.875rem] rounded-full border-2 border-page-deep px-4 font-semibold",
                FOCUS,
                activeTab === key
                  ? "bg-page-deep text-white"
                  : "text-page-deep hover:bg-page-soft",
              )}
            >
              {label} ({count})
            </button>
          ))}
        </div>
      )}
      <div
        key={activeTab}
        {...(hasTabs && {
          role: "tabpanel",
          id: panelId(activeTab),
          "aria-labelledby": tabId(activeTab),
        })}
        className="duration-300 animate-in fade-in slide-in-from-right-4 motion-reduce:animate-none"
      >
        <ul className="grid gap-5 [grid-template-columns:repeat(auto-fill,minmax(min(100%,15rem),1fr))]">
          {shown.map((program) => (
            <li key={program.id} className="min-w-0">
              <ProgramCard program={program} variant="grid" />
            </li>
          ))}
        </ul>
      </div>
    </DetailsSection>
  );
};
