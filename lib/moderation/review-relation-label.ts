/** How a review report's reporter stands to the reviewed expert, as staff see it; safe for client components. */
export type ReporterRelation =
  "REVIEWED_EXPERT" | "CO_PRESENTER" | "ORG_MEMBER" | "OTHER";

export const REPORTER_RELATION_LABEL: Record<ReporterRelation, string> = {
  REVIEWED_EXPERT: "reviewed expert",
  CO_PRESENTER: "co-presenter of this expert",
  ORG_MEMBER: "member of this expert's organisation",
  OTHER: "other user",
};
