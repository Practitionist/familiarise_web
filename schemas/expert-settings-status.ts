import { z } from "zod";

/** What the expert's Settings front page is told about its sections: states only, never values. */
const stateSchema = z.object({
  label: z.string(),
  tone: z.enum([
    "neutral",
    "info",
    "success",
    "caution",
    "warning",
    "critical",
  ]),
});

const needSchema = z.object({
  section: z.enum(["verification", "get-paid"]),
  title: z.string(),
  action: z.string(),
  /** The card on the section's page to scroll to. */
  anchor: z.string().nullable(),
});

export const expertSettingsStatusSchema = z.object({
  sections: z.object({
    verification: stateSchema,
    booking: stateSchema,
    "get-paid": stateSchema,
  }),
  needs: z.array(needSchema),
});

export type ExpertSettingsStatus = z.infer<typeof expertSettingsStatusSchema>;
