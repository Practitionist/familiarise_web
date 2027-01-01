import prisma from "@/lib/prisma";

/** The newest rows each list holds; `<list>Truncated` says when there are more. */
const LISTED = 200;

const newest = { orderBy: { createdAt: "desc" }, take: LISTED + 1 } as const;

const PLAN = {
  title: true,
  subtitle: true,
  description: true,
  pricePaise: true,
  language: true,
  organizationId: true,
  archivedAt: true,
  createdAt: true,
} as const;

/** Paise as numbers, because JSON has no big integers. */
function plain<T extends object>(row: T) {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]: [string, unknown]) => [
      key,
      typeof value === "bigint" ? Number(value) : value,
    ]),
  );
}

function list<K extends string>(name: K, rows: object[]) {
  return {
    [name]: rows.slice(0, LISTED).map(plain),
    [`${name}Truncated`]: rows.length > LISTED,
  };
}

/**
 * What the platform holds about a person as an expert: how they present themselves, what they offer,
 * when they are free, what they earned and were paid, their tax details and how their applications
 * went. Bank and PAN numbers show their last four characters, as the settings do. Nothing names a
 * learner, a reviewer or a member of staff.
 */
export async function readExpertExport(expertProfileId: string) {
  const own = { where: { expertProfileId }, ...newest };
  const profile = await prisma.expertProfile.findUnique({
    relationLoadStrategy: "join",
    where: { id: expertProfileId },
    select: {
      websiteUrl: true,
      twitterUrl: true,
      githubUrl: true,
      publishedRating: true,
      ratedReviewerCount: true,
      learnersHelpedCount: true,
      bookingMode: true,
      isAcceptingRequests: true,
      maxOpenRequests: true,
      maxActivePlanClients: true,
      msmeStatus: true,
      udyamNumber: true,
      payoutsPausedAt: true,
      domain: { select: { name: true } },
      subDomains: { select: { name: true } },
      tags: { select: { name: true } },
      taxInfo: {
        select: {
          panLast4: true,
          panHolderName: true,
          isPanVerified: true,
          gstin: true,
          country: true,
          isIndianResident: true,
          taxEntityType: true,
        },
      },
    },
  });
  if (!profile) return null;
  const { domain, subDomains, tags, taxInfo, ...presented } = profile;

  const [consultations, mentorships, webinars, classes, products] =
    await Promise.all([
      prisma.consultationPlan.findMany({
        ...own,
        select: { ...PLAN, status: true, durationInHours: true },
      }),
      prisma.mentorshipPlan.findMany({
        ...own,
        select: { ...PLAN, status: true, totalSessions: true },
      }),
      prisma.webinarPlan.findMany({
        ...own,
        select: { ...PLAN, durationInHours: true },
      }),
      prisma.classPlan.findMany({
        ...own,
        select: { ...PLAN, totalSessions: true },
      }),
      prisma.digitalProduct.findMany({
        ...own,
        select: {
          title: true,
          subtitle: true,
          description: true,
          category: true,
          pricePaise: true,
          status: true,
          publishedAt: true,
          createdAt: true,
        },
      }),
    ]);
  const [weekly, custom, earnings, payouts, accounts, tds] = await Promise.all([
    prisma.availabilityWindowWeekly.findMany({
      ...own,
      select: {
        localStartDay: true,
        localStartMinutes: true,
        localEndDay: true,
        localEndMinutes: true,
        timezone: true,
      },
    }),
    prisma.availabilityWindowCustom.findMany({
      ...own,
      select: { startsAt: true, endsAt: true },
    }),
    prisma.expertEarnings.findMany({
      ...own,
      select: {
        grossAmountPaise: true,
        platformFeePaise: true,
        expertSharePaise: true,
        refundedSharePaise: true,
        status: true,
        paidAt: true,
        createdAt: true,
      },
    }),
    prisma.expertPayout.findMany({
      ...own,
      select: {
        amountPaise: true,
        tdsAmountPaise: true,
        netAmountPaise: true,
        status: true,
        processedAt: true,
        createdAt: true,
      },
    }),
    prisma.payoutAccount.findMany({
      ...own,
      select: {
        accountType: true,
        accountHolderName: true,
        bankName: true,
        accountNumberLast4: true,
        ifscCode: true,
        upiId: true,
        isVerified: true,
        isDefault: true,
        createdAt: true,
      },
    }),
    prisma.tDSRecord.findMany({
      ...own,
      select: {
        financialYear: true,
        quarter: true,
        cumulativeAmountCreditedPaise: true,
        tdsAmountPaise: true,
        tdsRateBps: true,
        tdsSection: true,
        certificateNumber: true,
        isReversal: true,
        createdAt: true,
      },
    }),
  ]);
  const [achievements, applications] = await Promise.all([
    prisma.achievement.findMany({
      ...own,
      select: { title: true, description: true, url: true, createdAt: true },
    }),
    prisma.expertProfileVerification.findMany({
      ...own,
      select: {
        status: true,
        submittedAt: true,
        notes: true,
        reviewedAt: true,
        rejectionReason: true,
        feedbackDetails: true,
      },
    }),
  ]);

  return {
    profile: {
      ...presented,
      domain: domain.name,
      subDomains: subDomains.map((s) => s.name),
      tags: tags.map((t) => t.name),
    },
    ...list("consultationPlans", consultations),
    ...list("mentorshipPlans", mentorships),
    ...list("webinarPlans", webinars),
    ...list("classPlans", classes),
    ...list("digitalProducts", products),
    ...list("weeklyAvailability", weekly),
    ...list("customAvailability", custom),
    ...list("earnings", earnings),
    ...list("payouts", payouts),
    ...list("payoutAccounts", accounts),
    taxDetails: taxInfo,
    ...list("taxDeducted", tds),
    ...list("achievements", achievements),
    ...list("verificationApplications", applications),
  };
}
