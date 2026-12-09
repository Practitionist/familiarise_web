import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";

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

/** A delete that lost a race to a new membership hits the Restrict FK. */
export function isMembershipRestrictError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2003"
  );
}
