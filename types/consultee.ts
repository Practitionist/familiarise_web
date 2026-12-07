import { Prisma } from "@prisma/client";

/**
 * Represents a LearnerProfile with specific included relations.
 * This type uses Prisma's generated types to ensure type safety and consistency with the database schema.
 *
 * @typedef {Object} TConsulteeProfile
 * @property {Object} user - The user associated with this consultee profile.
 * @property {Object[]} consultationRequests - Consultation requests made by the consultee.
 * @property {Object[]} subscriptionRequests - Subscription requests made by the consultee.
 * @property {Object[]} occurrences - Appointment slots booked by the consultee.
 * @property {Object[]} consultantReviews - Reviews given by the consultee to consultants.
 */
export type TConsulteeProfile = Prisma.LearnerProfileGetPayload<{
  include: {
    user: true;
    consultationRequests: true;
    subscriptionRequests: true;
    occurrences: true;
    consultantReviews: true;
  };
}>;

// By using Prisma.LearnerProfileGetPayload, we ensure that the type
// exactly matches what Prisma will return when querying a LearnerProfile
// with these specific relations included. This helps prevent type mismatches
// and provides better autocomplete and type checking in our application.

/**
 * Extended consultee profile returned by the GET /api/user/consultees/[id] endpoint.
 * Includes the user's education and work experience relations that the base
 * TConsulteeProfile omits.
 */
export type TConsulteeProfileWithBackground = Prisma.LearnerProfileGetPayload<{
  include: {
    user: {
      include: {
        workExperiences: true;
        education: true;
      };
    };
    consultationRequests: true;
    subscriptionRequests: true;
    occurrences: true;
    consultantReviews: true;
  };
}>;
