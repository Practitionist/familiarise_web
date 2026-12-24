/**
 * Shared types for Participant API responses.
 * Used by expert participant pages (consultation, mentorship, webinar, class).
 */

/** User info in participant lists — shared by consultation + mentorship participant pages. */
export interface ParticipantUser {
  id: string;
  name?: string | null;
  email?: string | null;
  image?: string | null;
}
