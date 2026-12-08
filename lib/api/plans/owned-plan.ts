import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-server";

type SignedIn = NonNullable<Awaited<ReturnType<typeof getSession>>>;

/** The 401 a plan edit answers when nobody is signed in. */
export async function requireSignedIn(): Promise<
  { ok: true; session: SignedIn } | { ok: false; response: NextResponse }
> {
  const session = await getSession();
  if (!session?.user?.id) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Authentication required" },
        { status: 401 },
      ),
    };
  }
  return { ok: true, session };
}

/**
 * The plan a signed-in user may change: 404 when it is gone, 403 when another
 * user owns it. `verb` is the word in the 403 sentence.
 */
export function planOwnedByUser<P>(
  plan: P | null,
  input: {
    noun: "consultation plan" | "subscription plan";
    verb: "update" | "delete";
    userId: string;
    ownerUserId: (plan: P) => string;
  },
): { ok: true; plan: P } | { ok: false; response: NextResponse } {
  if (!plan) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: `${input.noun[0].toUpperCase()}${input.noun.slice(1)} not found`,
        },
        { status: 404 },
      ),
    };
  }
  if (input.ownerUserId(plan) !== input.userId) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: `You do not have permission to ${input.verb} this ${input.noun}`,
        },
        { status: 403 },
      ),
    };
  }
  return { ok: true, plan };
}

/**
 * Opens a plan edit that has no body to check first: signed in, the plan
 * found, owned by the caller. `planId` resolves from the route's params.
 */
export async function openPlanEdit<P>(input: {
  noun: "consultation plan" | "subscription plan";
  verb: "update" | "delete";
  planId: Promise<string>;
  load: (planId: string) => Promise<P | null>;
  ownerUserId: (plan: P) => string;
}): Promise<
  | { ok: true; session: SignedIn; planId: string; plan: P }
  | { ok: false; response: NextResponse }
> {
  const signedIn = await requireSignedIn();
  if (!signedIn.ok) return signedIn;
  const planId = await input.planId;
  const owned = planOwnedByUser(await input.load(planId), {
    noun: input.noun,
    verb: input.verb,
    userId: signedIn.session.user.id,
    ownerUserId: input.ownerUserId,
  });
  if (!owned.ok) return owned;
  return { ok: true, session: signedIn.session, planId, plan: owned.plan };
}
