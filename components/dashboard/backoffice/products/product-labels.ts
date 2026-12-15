import type {
  DigitalProductAssetStatus,
  DigitalProductStatus,
} from "@prisma/client";

import type { Tone } from "@/lib/ui/tone";

export const PRODUCT_STATUS: Record<
  DigitalProductStatus,
  { label: string; tone: Tone }
> = {
  DRAFT: { label: "Draft", tone: "neutral" },
  PUBLISHED: { label: "On sale", tone: "success" },
  ARCHIVED: { label: "Archived", tone: "neutral" },
};

export const TAKEN_DOWN = { label: "Taken down", tone: "critical" } as const;

export const FILE_STATUS: Record<
  DigitalProductAssetStatus,
  { label: string; tone: Tone }
> = {
  PENDING: { label: "Checking", tone: "info" },
  VERIFIED: { label: "Current", tone: "success" },
  REJECTED: { label: "Rejected", tone: "critical" },
  SUPERSEDED: { label: "Replaced or removed", tone: "neutral" },
};
