import { z } from "zod";
import { RequestStatusEnum } from "./enums";

export const UpdateMentorshipStatusSchema = z.object({
  id: z.string().min(1, "Mentorship ID is required"),
  status: RequestStatusEnum,
});

export const PatchMentorshipStatusSchema = z.object({
  status: RequestStatusEnum,
});
