"use server";

import { getSession } from "@/lib/auth-server";
import {
  clearOnboardingDraft,
  loadOnboardingDraft,
  mayKeepDraft,
  saveOnboardingDraft,
} from "@/lib/onboarding/draft-store";
import { applyRateLimit, onboardingDraftLimiter } from "@/lib/rate-limit";
import type {
  DraftActionResult,
  LoadDraftActionResult,
  SaveDraftActionResult,
} from "@/utils/onboarding-draft";

/** The wizard's resumable draft, keyed by the session user only. */

function unauthorized(): { success: false; error: string } {
  return { success: false, error: "Unauthorized" };
}

export async function saveOnboardingDraftAction(
  input: unknown,
): Promise<SaveDraftActionResult> {
  const session = await getSession();
  if (!session?.user?.id) return unauthorized();
  const user = session.user;

  if (!mayKeepDraft(user)) {
    return {
      success: false,
      code: "ONBOARDED",
      error: "Onboarding is already complete.",
    };
  }

  const limited = await applyRateLimit(onboardingDraftLimiter, user.id);
  if (limited) {
    return {
      success: false,
      error: "Too many requests. Please try again later.",
    };
  }
  const saved = await saveOnboardingDraft(user.id, input);
  return !saved.success && saved.code === "ERASED" ? unauthorized() : saved;
}

export async function loadOnboardingDraftAction(): Promise<LoadDraftActionResult> {
  // A failure is reported, not thrown: the wizard keeps autosave off until a
  // load succeeds, so a blip cannot overwrite the stored draft with less data.
  try {
    const session = await getSession();
    if (!session?.user?.id) return unauthorized();
    return { success: true, draft: await loadOnboardingDraft(session.user.id) };
  } catch {
    return { success: false, error: "Draft unavailable" };
  }
}

export async function clearOnboardingDraftAction(): Promise<DraftActionResult> {
  const session = await getSession();
  if (!session?.user?.id) return unauthorized();
  await clearOnboardingDraft(session.user.id);
  return { success: true };
}
