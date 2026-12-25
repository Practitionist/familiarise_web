import type { AchievementType } from "@prisma/client";

export const ACHIEVEMENT_TYPE_LABELS: Record<AchievementType, string> = {
  AWARD: "Award",
  PUBLICATION: "Publication",
  PROJECT: "Project",
  TALK: "Talk / Conference",
  OPEN_SOURCE: "Open Source",
  OTHER: "Other",
};
