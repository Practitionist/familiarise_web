import type {
  TConsultationWithPlan,
  TSubscriptionWithPlan,
  TWebinarWithPlan,
  TClassWithPlan,
  TTrialWithPlan,
} from "@/hooks/useEvents";

/**
 * Types for the learner events API response
 * Matches the Prisma queries in /api/dashboard/consultee/[learnerId]/events/route.ts
 *
 * Extends base types from hooks/useEvents with collaborator data
 * that the events API returns but the base types don't include.
 */

// Collaborator shape returned by the events API
interface LearnerCollaborator {
  expertProfile: {
    user: { id: string; name: string; image: string | null };
  } | null;
  role: string;
}

// Extended webinar type with collaborators from the events API
export type TLearnerWebinar = TWebinarWithPlan & {
  webinarPlan: {
    collaborators?: LearnerCollaborator[];
  };
};

// Extended class type with collaborators from the events API
export type TLearnerClass = TClassWithPlan & {
  classPlan: {
    collaborators?: LearnerCollaborator[];
  };
};

// Full API response type
export interface TLearnerEventsResponse {
  consultations: TConsultationWithPlan[];
  subscriptions: TSubscriptionWithPlan[];
  webinars: TLearnerWebinar[];
  classes: TLearnerClass[];
  trials: TTrialWithPlan[];
}
