import type { z } from "zod";
import { mobileDoor, mobileJson } from "@/lib/mobile/v1/door";
import { ConfigResponse } from "@/schemas/mobile/v1/config";

export const dynamic = "force-dynamic";

/** What an installed app may offer. A feature the app does not find here is off. */
const CONFIG: z.input<typeof ConfigResponse> = {
  minimumVersion: { android: "1.0.0", ios: "1.0.0" },
  signInMethods: { android: ["email", "google"], ios: ["email"] },
  features: { auth: "available", onboarding: "unavailable" },
};

export const GET = mobileDoor("config", async () =>
  mobileJson(ConfigResponse, CONFIG),
);
