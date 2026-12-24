import { Prisma } from "@prisma/client";

/**
 * Represents a LearnerProfile with specific included relations.
 * This type uses Prisma's generated types to ensure type safety and consistency with the database schema.
 *
 * @typedef {Object} TConsulteeProfile
 * @property {Object} user - The user associated with this learner profile.
 * @property {Object[]} consultationRequests - Consultation requests made by the learner.
 * @property {Object[]} mentorshipRequests - Mentorship requests made by the learner.
 * @property {Object[]} occurrences - Appointment slots booked by the learner.
 * @property {Object[]} consultantReviews - Reviews given by the learner to experts.
 */
export type TConsulteeProfile = Prisma.LearnerProfileGetPayload<{
  include: {
    user: true;
    consultationRequests: true;
    mentorshipRequests: true;
    occurrences: true;
    expertReviews: true;
  };
}>;

// By using Prisma.LearnerProfileGetPayload, we ensure that the type
// exactly matches what Prisma will return when querying a LearnerProfile
// with these specific relations included. This helps prevent type mismatches
// and provides better autocomplete and type checking in our application.

/**
 * Extended learner profile returned by the GET /api/user/consultees/[id] endpoint.
 * Includes the user's education and work experience relations that the base
 * TConsulteeProfile omits.
 */
export type TConsulteeProfileWithBackground = Prisma.LearnerProfileGetPayload<{
  include: {
    user: {
      include: {
        workExperiences: true;
        educations: true;
      };
    };
    consultationRequests: true;
    mentorshipRequests: true;
    occurrences: true;
    expertReviews: true;
  };
}>;
