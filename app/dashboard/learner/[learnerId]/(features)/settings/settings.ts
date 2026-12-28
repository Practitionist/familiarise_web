/**
 * The learner Settings hub's sections: one URL each under
 * `/settings/<slug>`, grouped the way the shared SettingsLayout shows them.
 * Directive-free so the server redirect page and the client layout share it.
 */

import type { TLearnerProfileWithBackground } from "@/types/learner";

export type LearnerSettingsKey = "account" | "notifications" | "profile";

export interface LearnerSettingsSection {
  group: string;
  key: LearnerSettingsKey;
  label: string;
  slug: string;
  description: string;
}

export const LEARNER_SETTINGS_SECTIONS: readonly LearnerSettingsSection[] = [
  {
    group: "Account",
    key: "account",
    label: "Account",
    slug: "account",
    description:
      "Your details, password, sessions, connected accounts and data rights",
  },
  {
    group: "Account",
    key: "notifications",
    label: "Notifications",
    slug: "notifications",
    description: "Which updates reach you, and on which channel",
  },
  {
    group: "Learning",
    key: "profile",
    label: "Learning profile",
    slug: "profile",
    description: "Your goals, background and what you want to learn",
  },
];

export function learnerSettingsHref(
  learnerId: string,
  section: Pick<LearnerSettingsSection, "slug">,
): string {
  return `/dashboard/learner/${learnerId}/settings/${section.slug}`;
}

/** Sections only the owner sees: they read the signed-in viewer's own account. */
const SELF_ONLY: ReadonlySet<LearnerSettingsKey> = new Set([
  "account",
  "notifications",
]);

/** The sections in nav order, grouped under their titles; "Your …" copy and self-only sections for the owner only. */
export function learnerSettingsGroups(
  learnerId: string,
  viewerOwnsProfile = true,
) {
  const groups: {
    title: string;
    sections: {
      key: string;
      label: string;
      description?: string;
      href: string;
      show?: boolean;
    }[];
  }[] = [];
  for (const section of LEARNER_SETTINGS_SECTIONS) {
    const entry = {
      key: section.key,
      label: section.label,
      description: viewerOwnsProfile ? section.description : undefined,
      href: learnerSettingsHref(learnerId, section),
      show: viewerOwnsProfile || !SELF_ONLY.has(section.key),
    };
    const last = groups.at(-1);
    if (last?.title === section.group) last.sections.push(entry);
    else groups.push({ title: section.group, sections: [entry] });
  }
  return groups;
}

/** Nothing has been written yet. The profile is optional, so it is never scored. */
export function isLearningProfileEmpty(
  profile: TLearnerProfileWithBackground,
): boolean {
  return (
    !profile.aboutMe &&
    !profile.preferredLanguage &&
    !profile.goals &&
    !profile.careerStage &&
    !profile.budgetPreference &&
    !profile.skillsToDevelop?.length &&
    !profile.user?.educations?.length &&
    !profile.user?.workExperiences?.length
  );
}
