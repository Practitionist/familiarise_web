/**
 * The expert a plan payload may carry.
 *
 * The plan list and detail routes used to `include: { expertProfile: … }`
 * bare, which serialised the whole ExpertProfile row — PAN, bank account,
 * SWIFT, TDS certificate, MSME — into responses that `/api/plans/classes` and
 * `/api/plans/webinars` serve to anyone on the internet and the rest serve to
 * any signed-in user. #946 moved the detail pages to `expertPublicScalars`;
 * these are the routes it missed. Every plan read goes through one of these two.
 */
import { Prisma } from "@prisma/client";
import { expertPublicScalars } from "@/lib/data/expert-public";

/** The card's user fields: a name, a face, and up to three employers. No email. */
export const planExpertUserSelect = {
  select: {
    id: true,
    name: true,
    image: true,
    workExperiences: {
      select: { company: true, companyDomain: true, isCurrent: true },
      orderBy: [{ isCurrent: "desc" as const }, { startDate: "desc" as const }],
      take: 3,
    },
  },
} satisfies Prisma.ExpertProfileSelect["user"];

/** The plan owner: public scalars, the user fields, and the taxonomy as names. */
export const planExpertSelect = {
  ...expertPublicScalars,
  user: planExpertUserSelect,
  domain: { select: { id: true, name: true } },
  subDomains: { select: { id: true, name: true } },
  tags: { select: { id: true, name: true } },
} satisfies Prisma.ExpertProfileSelect;

/** An accepted collaborator on a list card: no user ids, and no taxonomy relations. */
export const planCollaboratorExpertSelect = {
  ...expertPublicScalars,
  userId: false,
  user: {
    select: {
      name: true,
      image: true,
      workExperiences: planExpertUserSelect.select.workExperiences,
    },
  },
} satisfies Prisma.ExpertProfileSelect;

/**
 * The collaborator row a plan payload may carry: its key and its role. The
 * share, the inviter and the response time are between the experts, so the
 * relation is always a `select` built on this, never an `include`.
 */
export const planCollaboratorScalars = {
  id: true,
  role: true,
} satisfies Prisma.CollaboratorSelect;
