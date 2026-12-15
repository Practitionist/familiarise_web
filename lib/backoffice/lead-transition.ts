import { LeadStatus } from "@prisma/client";
import { z } from "zod";

/**
 * The lead transition door's body: the status the operator saw (`from`) and
 * the one they chose; `withOpsAction` adds the reason, which the door requires
 * only for a move to lost.
 */
export const leadTransitionShape = {
  from: z.nativeEnum(LeadStatus),
  status: z.nativeEnum(LeadStatus),
};
