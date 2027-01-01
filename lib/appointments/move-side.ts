/** Who opened a move, from the request's stored role; the payer's organisation counts as the requester. */
export function moveSide(
  initiatorRole: string,
): "EXPERT" | "REQUESTER" | "OPERATOR" {
  return initiatorRole === "EXPERT" || initiatorRole === "OPERATOR"
    ? initiatorRole
    : "REQUESTER";
}

/** How a person reads a move platform staff opened. */
export const SUPPORT_NAME = "Familiarise support";
