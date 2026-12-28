/** GET /api/expert/settings-status — the signed-in expert's own Settings front page states. */

import { NextResponse } from "next/server";
import { requireOwnExpertProfile } from "@/lib/api/expert-profile";
import { readExpertSettingsStatus } from "@/lib/data/expert-settings-status";
import { apiError } from "@/lib/errors/api-error";

export async function GET() {
  try {
    const { profileId, error } = await requireOwnExpertProfile();
    if (error) return error;
    return NextResponse.json(await readExpertSettingsStatus(profileId), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiError({
      tag: "[Expert.SettingsStatus.GET]",
      error,
      fallbackMessage: "Failed to load your settings status",
    });
  }
}
