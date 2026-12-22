// schemas/stream-channels.ts
import { z } from "zod";

/** POST /api/stream/channels/create — a staff custom channel. Managed channels
 *  (events, team chats, direct messages) are created only by the chat reconciler;
 *  privilege and custom-channel rules stay in the route. */
export const channelCreateSchema = z.object({
  channelType: z.string().min(1).max(64),
  channelName: z.string().max(140).optional(),
  members: z.array(z.string().min(1).max(128)).max(100).optional(),
  createdById: z.string().min(1).max(128),
});

export type ChannelCreateInput = z.infer<typeof channelCreateSchema>;

/** POST /api/stream/channels/open — who or what the caller wants to talk to, never a channel id. */
export const openChannelBodySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("dm"),
    counterpartyUserId: z.string().min(1),
    /** Funding context. Absent or null = personal. */
    organizationId: z.string().min(1).nullable().optional(),
  }),
  z.object({
    kind: z.literal("event"),
    eventType: z.enum(["webinar", "class"]),
    eventId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("collab"),
    webinarPlanId: z.string().min(1).optional(),
    classPlanId: z.string().min(1).optional(),
  }),
]);

export type OpenChannelBody = z.infer<typeof openChannelBodySchema>;
