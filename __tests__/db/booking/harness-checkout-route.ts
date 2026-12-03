/** The signed-in buyer's checkout route request for the database tier; imports no route, so a suite passes its handler in. */
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import type { SeededConsultee, SeededHost } from "./harness";
import { consultationCheckout } from "./harness-host";
import { sessionUser } from "./harness-session";

/** Signs `buyer` in and returns the route body for a consultation at `startsAt` in the host's published window. */
export async function signedInConsultationBody(
  host: SeededHost,
  buyer: SeededConsultee,
  planId: string,
  startsAt: Date,
  key: string,
) {
  sessionUser.current = {
    id: buyer.userId,
    role: "CONSULTEE",
    consulteeProfileId: buyer.consulteeProfileId,
    consultantProfileId: null,
    name: "Buyer",
  };
  const published = await prisma.availabilityWindowCustom.findFirstOrThrow({
    where: { consultantProfileId: host.consultantProfileId },
    select: { id: true },
  });
  return {
    ...consultationCheckout(planId, startsAt, key),
    availabilityWindowCustomId: published.id,
  };
}

/** POSTs `body` to the checkout route `handler` as the page sends it. */
export function postCheckout(
  handler: (request: NextRequest) => Promise<Response>,
  body: object,
): Promise<Response> {
  return handler(
    new NextRequest("http://localhost/api/checkout", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    }),
  );
}
