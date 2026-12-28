import { NextRequest } from "next/server";

/** What the Compliance page sends the erasure door: a reason and the typed word. */
export const ERASE_BODY = {
  reason: "Asked for by the account holder",
  confirm: "ERASE",
};

export const eraseRequest = (
  id: string,
  body: Record<string, unknown> = ERASE_BODY,
) =>
  new NextRequest(`http://localhost/api/admin/erasure-requests/${id}/process`, {
    method: "POST",
    body: JSON.stringify(body),
  });
