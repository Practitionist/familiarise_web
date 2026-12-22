import type {
  ExpertVerificationStatus,
  Prisma,
  ScheduleType,
} from "@prisma/client";

import {
  eventPlanDiscoverableWhere,
  oneOnOnePlanDiscoverableWhere,
} from "@/lib/api/plans/visibility";
import {
  deriveConsultantChecklist,
  type ConsultantChecklistSnapshot,
} from "@/lib/dashboard/consultant-checklist";
import type { ActivationStep } from "@/lib/enterprise/org-activation";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import {
  payoutRequirements,
  type DefaultAccountState,
} from "@/lib/payments/payouts/payout-requirements";
import { liveCustomWindowWhere } from "@/lib/scheduling/past-windows";

/**
 * The Home checklist's inputs ride the loader's own profile read, so a fully
 * set-up expert pays no extra round trip. The payout inputs go straight into
 * the pure `payoutRequirements`; no earnings count is needed because the
 * checklist treats due-now and due-later requirements alike.
 */

/** `now` is the request's clock: a custom date that has ended is not counted as availability. */
export function firstRunProfileSelect(now: Date) {
  return {
    description: true,
    headline: true,
    experience: true,
    verificationStatus: true,
    scheduleType: true,
    taxInfo: {
      select: {
        panLast4: true,
        panHolderName: true,
        gstin: true,
        taxEntityType: true,
        isIndianResident: true,
      },
    },
    payoutAccounts: {
      where: { isDefault: true },
      select: { isVerified: true, nameCheck: true },
      orderBy: { id: "asc" },
      take: 1,
    },
    _count: {
      select: {
        subDomains: true,
        tags: true,
        availabilityWindowsWeekly: true,
        availabilityWindowsCustom: { where: liveCustomWindowWhere(now) },
        consultationPlans: { where: oneOnOnePlanDiscoverableWhere() },
        mentorshipPlans: { where: oneOnOnePlanDiscoverableWhere() },
        webinarPlans: { where: eventPlanDiscoverableWhere() },
        classPlans: { where: eventPlanDiscoverableWhere() },
        digitalProducts: { where: { status: "PUBLISHED" } },
      },
    },
  } satisfies Prisma.ExpertProfileSelect;
}

export const FIRST_RUN_USER_SELECT = {
  image: true,
  profileDisplayImage: true,
  _count: { select: { workExperiences: true } },
} satisfies Prisma.UserSelect;

export interface FirstRunRow {
  description: string | null;
  headline: string | null;
  experience: number | null;
  verificationStatus: ExpertVerificationStatus;
  scheduleType: ScheduleType;
  taxInfo: {
    panLast4: string | null;
    panHolderName: string | null;
    gstin: string | null;
    taxEntityType: string | null;
    isIndianResident: boolean;
  } | null;
  payoutAccounts: DefaultAccountState[];
  _count: {
    subDomains: number;
    tags: number;
    availabilityWindowsWeekly: number;
    availabilityWindowsCustom: number;
    consultationPlans: number;
    mentorshipPlans: number;
    webinarPlans: number;
    classPlans: number;
    digitalProducts: number;
  };
  user: {
    image: string | null;
    profileDisplayImage: string | null;
    _count: { workExperiences: number };
  };
}

/** The open checklist, or null once every step is done. */
export function readFirstRunSteps(
  row: FirstRunRow,
  consultantProfileId: string,
): ActivationStep[] | null {
  const c = row._count;
  const snapshot: ConsultantChecklistSnapshot = {
    verificationStatus: row.verificationStatus,
    profile: {
      description: row.description,
      headline: row.headline,
      experience: row.experience,
      hasDomainDetail: c.subDomains + c.tags > 0,
      hasWorkExperience: row.user._count.workExperiences > 0,
      hasImage: Boolean(row.user.image || row.user.profileDisplayImage),
    },
    hasAvailability:
      row.scheduleType === "WEEKLY"
        ? c.availabilityWindowsWeekly > 0
        : c.availabilityWindowsCustom > 0,
    hasPublishedOffering:
      c.consultationPlans +
        c.mentorshipPlans +
        c.webinarPlans +
        c.classPlans +
        c.digitalProducts >
      0,
    payout: payoutRequirements({
      expertProfileId: consultantProfileId,
      taxInfo: row.taxInfo,
      defaultAccount: row.payoutAccounts[0] ?? null,
      earningsCount: 0,
      isIndianResident: row.taxInfo?.isIndianResident ?? true,
      livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
    }),
  };
  const steps = deriveConsultantChecklist(snapshot, consultantProfileId);
  return steps.every((step) => step.done) ? null : steps;
}
