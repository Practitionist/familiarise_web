/** Who opened a move, from the request's stored role; anyone but the expert reads as the requester. */
export const moveSide = (initiatorRole: string): "EXPERT" | "REQUESTER" =>
  initiatorRole === "EXPERT" ? "EXPERT" : "REQUESTER";

/** How a person reads a move platform staff opened. */
export const SUPPORT_NAME = "Familiarise support";
