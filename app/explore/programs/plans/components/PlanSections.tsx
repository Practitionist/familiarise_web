import type { ReactNode } from "react";

import { DetailsSection } from "@/components/explore/details/DetailsSection";
import {
  Fold,
  MarkedList,
  NumberedList,
} from "@/components/explore/details/lists";
import type { MenuItem } from "@/components/explore/details/SectionMenu";
import { SUBTITLE } from "@/components/explore/details/styles";
import { fileTypeLabel } from "@/lib/documents/file-policy";
import { groupCurriculumBySection } from "@/lib/labels/plan-labels";

/**
 * The sections every plan page shares. Each page puts them in its own order,
 * and each one renders nothing when the plan has nothing to say.
 */
export interface PlanContent {
  description?: string | null;
  learningOutcomes?: string[];
  targetAudience?: string[];
  whatsIncluded?: string[];
  prerequisites?: string | null;
  materialProvided?: string | null;
  /** The plan's real files, names and types only; buyers open them from their booking. */
  materials?: { id: string; originalName: string; mimeType: string }[];
  topics?: { id: string; name: string }[];
  faqs?: { id: string; question: string; answer: string }[];
}

export interface CurriculumItem {
  id: string;
  title: string;
  description: string;
  order: number;
  hoursAllotted?: number;
  contentType?: string | null;
  sectionLabel?: string | null;
  outcomes?: string[];
}

const has = (list: readonly unknown[] | undefined) => (list?.length ?? 0) > 0;

/** What the plan has, by section id, so a page's menu lists only the sections it shows. */
export function planSectionsPresent(plan: PlanContent) {
  return {
    about: Boolean(plan.description),
    learn: has(plan.learningOutcomes),
    audience: has(plan.targetAudience),
    included: has(plan.whatsIncluded),
    before:
      Boolean(plan.prerequisites) ||
      Boolean(plan.materialProvided) ||
      has(plan.materials) ||
      has(plan.topics),
    questions: has(plan.faqs),
  };
}

/** The menu's entries, without the sections this page leaves out. */
export function menuOf(
  entries: readonly (MenuItem & { present: boolean })[],
): MenuItem[] {
  return entries
    .filter((entry) => entry.present)
    .map(({ id, label }) => ({ id, label }));
}

export function PlanAbout({
  title,
  description,
  children,
}: Readonly<{
  title: string;
  description?: string | null;
  children?: ReactNode;
}>) {
  if (!description) return null;
  return (
    <DetailsSection id="about" title={title}>
      <p className="max-w-[34em] whitespace-pre-line break-words text-fluid-lg [@media(min-width:1700px)]:text-2xl/relaxed">
        {description}
      </p>
      {children}
    </DetailsSection>
  );
}

export function PlanOutcomes({
  items,
}: Readonly<{ items: string[] | undefined }>) {
  if (!items?.length) return null;
  return (
    <DetailsSection id="learn" title="What you’ll learn">
      <NumberedList items={items.map((title) => ({ key: title, title }))} />
    </DetailsSection>
  );
}

export function PlanAudience({
  items,
}: Readonly<{ items: string[] | undefined }>) {
  if (!items?.length) return null;
  return (
    <DetailsSection id="audience" title="Who it’s for">
      <MarkedList items={items} />
    </DetailsSection>
  );
}

export function PlanIncluded({
  items,
}: Readonly<{ items: string[] | undefined }>) {
  if (!items?.length) return null;
  return (
    <DetailsSection id="included" title="What’s included">
      <MarkedList items={items} mark="tick" />
    </DetailsSection>
  );
}

/** What a session covers: its text and what a learner leaves with. */
export function CurriculumBody({ item }: Readonly<{ item: CurriculumItem }>) {
  return (
    <>
      <p className="mt-1 max-w-[34em]">{item.description}</p>
      {item.outcomes && item.outcomes.length > 0 && (
        <ul className="mt-2 list-disc space-y-1 pl-5">
          {item.outcomes.map((outcome) => (
            <li key={outcome}>{outcome}</li>
          ))}
        </ul>
      )}
    </>
  );
}

/** A plan's steps in order, under their own labels ("Week 1") when the expert gave some. */
export function PlanRoadmap({
  title,
  items,
}: Readonly<{ title: string; items: CurriculumItem[] | undefined }>) {
  if (!items?.length) return null;
  const groups = groupCurriculumBySection(items);
  return (
    <DetailsSection id="roadmap" title={title}>
      <div className="space-y-8">
        {groups.map((group, index) => (
          <div key={group.items[0].id}>
            {group.label && (
              <h3 className={`${SUBTITLE} mb-3`}>{group.label}</h3>
            )}
            <NumberedList
              start={
                1 +
                groups
                  .slice(0, index)
                  .reduce((sum, earlier) => sum + earlier.items.length, 0)
              }
              items={group.items.map((item) => ({
                key: item.id,
                title: item.title,
                body: (
                  <>
                    {item.hoursAllotted ? (
                      <p className="text-sm text-zinc-600">
                        {item.hoursAllotted}{" "}
                        {item.hoursAllotted === 1 ? "hour" : "hours"}
                      </p>
                    ) : null}
                    <CurriculumBody item={item} />
                  </>
                ),
              }))}
            />
          </div>
        ))}
      </div>
    </DetailsSection>
  );
}

export function PlanBefore({
  title,
  plan,
}: Readonly<{ title: string; plan: PlanContent }>) {
  if (!planSectionsPresent(plan).before) return null;
  const { prerequisites, materialProvided, materials = [], topics = [] } = plan;
  return (
    <DetailsSection id="before" title={title}>
      {prerequisites && (
        <Fold title="Prerequisites" open>
          {prerequisites}
        </Fold>
      )}
      {materialProvided && (
        <Fold title="Materials provided">{materialProvided}</Fold>
      )}
      {materials.length > 0 && (
        <Fold title={`Files included (${materials.length})`}>
          <p className="mb-2">
            {materials.length === 1 ? "A file" : "Files"} you can open from your
            booking.
          </p>
          <ul>
            {materials.map((file) => (
              <li
                key={file.id}
                className="flex items-baseline justify-between gap-4 border-t border-page-line py-2.5"
              >
                <span className="min-w-0 break-words font-semibold">
                  {file.originalName}
                </span>
                <span className="whitespace-nowrap text-sm text-zinc-600">
                  {fileTypeLabel(file)}
                </span>
              </li>
            ))}
          </ul>
        </Fold>
      )}
      {topics.length > 0 && (
        <div className="pt-7">
          <h3 className="mb-1 text-lg font-bold">Topics covered</h3>
          <ul className="flex flex-wrap gap-x-7 gap-y-1 font-headline text-[clamp(1.5rem,1.8vw,2.125rem)] font-extrabold leading-snug tracking-[-0.03em]">
            {topics.map((topic) => (
              <li key={topic.id}>{topic.name}</li>
            ))}
          </ul>
        </div>
      )}
    </DetailsSection>
  );
}

export function PlanQuestions({
  faqs,
}: Readonly<{ faqs: PlanContent["faqs"] }>) {
  if (!faqs?.length) return null;
  return (
    <DetailsSection id="questions" title="Questions">
      {faqs.map((faq) => (
        <Fold key={faq.id} title={faq.question}>
          {faq.answer}
        </Fold>
      ))}
    </DetailsSection>
  );
}
