import type { NextRequest } from "next/server";
import { z } from "zod";
import { STEP_ORDER } from "@/lib/onboarding/field-map";
import { getSession } from "@/lib/auth-server";
import type { Session } from "@/lib/auth";
import { mobileUser } from "@/lib/mobile/v1/auth-answer";
import { mobileJson, parseMobileInput } from "@/lib/mobile/v1/door";
import { spend } from "@/lib/mobile/v1/limits";
import { onceByKey } from "@/lib/mobile/v1/idempotency";
import {
  MobileRefusal,
  sessionLookupFailed,
  unauthenticated,
} from "@/lib/mobile/v1/refusal";
import {
  consentProvenance,
  type ConsentProvenance,
} from "@/lib/newsletter/consent-link";
import { unusableAnswers } from "@/lib/onboarding/check-answers";
import { clearOnboardingDraft } from "@/lib/onboarding/draft-store";
import prisma from "@/lib/prisma";
import { onboardingSubmitLimiter } from "@/lib/rate-limit";
import {
  ANSWER_FIELDS,
  OnboardedResponse,
  SubmitRequest,
} from "@/schemas/mobile/v1/onboarding";
import {
  OnboardingFormDataSchema,
  onboardingSubmitBody,
} from "@/utils/onboarding";

type DraftPath = "LEARNER" | "EXPERT" | "ORGANISATION" | null;
type DraftStep = (typeof STEP_ORDER)["EXPERT"][number];

/** The stored draft counts steps; the app names them, so a new step moves nobody. */
export function stepKeyAt(path: DraftPath, index: number): DraftStep {
  const steps: readonly DraftStep[] =
    STEP_ORDER[path === "EXPERT" ? "EXPERT" : "LEARNER"];
  return steps[Math.min(index, steps.length - 1)];
}

export function stepIndexOf(path: DraftPath, step: DraftStep): number {
  const steps: readonly DraftStep[] =
    STEP_ORDER[path === "EXPERT" ? "EXPERT" : "LEARNER"];
  return Math.max(0, steps.indexOf(step));
}

const Outcome = OnboardedResponse.pick({ verification: true, notice: true });
type Outcome = z.infer<typeof Outcome>;

type Refused = { error?: string; code?: string; field?: string };

const STATUS: Record<string, number> = {
  GATE_NOT_ELIGIBLE: 403,
  EXPERT_NOT_AVAILABLE: 409,
  PHONE_TAKEN: 409,
  ALREADY_ONBOARDED: 409,
  IDENTITY_ALREADY_ADDED: 409,
};

/** An onboarding refusal by the website's own code; one without a code is a fault it has reported. */
function onboardingRefusal({ error, code, field }: Refused): Error {
  if (!code || !error) return new Error(`Onboarding failed: ${error}`);
  if (code === "USER_NOT_FOUND") return unauthenticated();
  return new MobileRefusal({
    code: code === "VALIDATION" ? "VALIDATION_FAILED" : code,
    httpStatus: STATUS[code] ?? 422,
    userMessage: error,
    ...(field ? { fields: { [field]: [error] } } : {}),
  });
}

/** Read back, because a submit that lost a race to another device filed nothing itself. */
async function verificationOf(
  expertProfileId: string,
): Promise<Outcome["verification"]> {
  const filed = await prisma.expertProfileVerification.count({
    where: { expertProfileId },
  });
  return filed > 0 ? "SUBMITTED" : "DEFERRED";
}

/** The three writes that finish onboarding: once by key, then the person as they are now. */
export async function finishOnboarding(
  req: NextRequest,
  session: Session,
  scope: string,
  run: (
    body: unknown,
    provenance: ConsentProvenance,
  ) => Promise<
    Refused & {
      success: boolean;
      /** Set when the submit made an expert profile. */
      user?: { expertProfileId: string | null };
      verificationWarning?: string;
    }
  >,
) {
  const userId = session.user.id;
  await spend(onboardingSubmitLimiter, userId);
  const outcome: Outcome = await onceByKey(
    req,
    { scope, userId, result: Outcome },
    async (body) => {
      const result = await run(body, consentProvenance(req.headers));
      if (!result.success) throw onboardingRefusal(result);
      await clearOnboardingDraft(userId);
      const expertProfileId = result.user?.expertProfileId;
      return {
        verification: expertProfileId
          ? await verificationOf(expertProfileId)
          : "NOT_NEEDED",
        notice: result.verificationWarning ?? null,
      };
    },
  );
  const now = await getSession();
  if (!now) throw sessionLookupFailed();
  return mobileJson(OnboardedResponse, {
    user: mobileUser(now.user),
    ...outcome,
  });
}

/**
 * The app's answers as the body both submits read. The email is the account's:
 * onboarding never changes it, so one that is sent is ignored.
 */
export function submitBody(input: unknown, email: string) {
  const { path, ...sent } = parseMobileInput(SubmitRequest, input);
  const answers: Record<string, unknown> = { path, email };
  for (const field of [
    ...ANSWER_FIELDS,
    "termsAccepted",
    "privacyAccepted",
    "marketingConsent",
  ]) {
    answers[field] = sent[field];
  }
  const problems = unusableAnswers(answers, path);
  if (problems.length > 0) {
    throw new MobileRefusal({
      code: "VALIDATION_FAILED",
      httpStatus: 422,
      userMessage: "Check the marked fields.",
      fields: Object.fromEntries(
        problems.map(({ field, message }) => [field, [message]]),
      ),
    });
  }
  return {
    path,
    body: onboardingSubmitBody(
      parseMobileInput(OnboardingFormDataSchema, answers),
    ),
  };
}
