import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";

/**
 * A membership's profile link is Restrict: a profile that any membership
 * holds as its persona is not hard-deleted until that persona is removed.
 */
export function profileInMembershipResponse(): NextResponse {
  return NextResponse.json(
    {
      error:
        "This profile is the persona of an organisation membership. Remove the membership persona first.",
      code: "PROFILE_IN_MEMBERSHIP",
    },
    { status: 409 },
  );
}

const restrictMetaSchema = z.object({
  driverAdapterError: z.object({
    cause: z.object({ constraint: z.object({ index: z.string() }) }),
  }),
});

/**
 * A delete that lost a race to a new membership hits the Restrict FK. Any
 * other foreign key (a booking) is also P2003, so the refusing key must be an
 * OrgMembership one.
 */
export function isMembershipRestrictError(error: unknown): boolean {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== "P2003"
  ) {
    return false;
  }
  const meta = restrictMetaSchema.safeParse(error.meta);
  return (
    meta.success &&
    meta.data.driverAdapterError.cause.constraint.index.startsWith(
      "OrgMembership_",
    )
  );
}
