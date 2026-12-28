/** A case's status in the words the organisation's pages use. */
import { humanizeEnum, type Tone } from "@/lib/ui/tone";

const STATES: Record<string, { label: string; tone: Tone }> = {
  OPEN: { label: "Open", tone: "caution" },
  IN_PROGRESS: { label: "Being looked at", tone: "info" },
  ESCALATED: { label: "With Familiarise", tone: "caution" },
  RESOLVED: { label: "Solved", tone: "success" },
  CLOSED: { label: "Closed", tone: "neutral" },
};

export const caseState = (status: string) =>
  STATES[status] ?? { label: humanizeEnum(status), tone: "neutral" as const };
