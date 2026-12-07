/**
 * GET/POST /api/admin/system-jobs/fleet-switch — read and set the fleet switch
 * `ops:active_cron_platform`, which decides whether the Netlify ticker runs the
 * job fleet. A set needs a reason, runs only on the production deploy (the key
 * is shared), and leaves one `OpsActionLog` row, SUCCEEDED or FAILED.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import prisma from "@/lib/prisma";
import redis from "@/lib/redis";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { opsActorOf, recordOpsAction } from "@/lib/backoffice/ops-action-log";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import {
  ACTIVE_PLATFORM_KEY,
  FLEET_SWITCH_VALUES,
} from "@/lib/cron/fleet-switch";
import { reportSentryError } from "@/lib/observability/report";
import { mayWriteProductionState } from "@/lib/production-state";

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store" };

const changeSchema = z.object({
  platform: z.enum(FLEET_SWITCH_VALUES),
  reason: opsReasonSchema,
});

const storedValueSchema = z.string().nullable();

async function readValue(): Promise<string | null> {
  return storedValueSchema.parse(await redis.get<string>(ACTIVE_PLATFORM_KEY));
}

function view(value: string | null) {
  return { value, netlifyTickerRuns: value === null || value === "netlify" };
}

export async function GET(): Promise<NextResponse> {
  const auth = await requireBackofficeSurface("systemJobs.manage");
  if (auth.error) return auth.error;
  try {
    return NextResponse.json(view(await readValue()), { headers: HEADERS });
  } catch {
    return NextResponse.json(
      {
        error: "The fleet switch could not be read.",
        code: "FLEET_SWITCH_UNREADABLE",
      },
      { status: 503, headers: HEADERS },
    );
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireBackofficeSurface("systemJobs.manage");
  if (auth.error) return auth.error;

  const parsed = changeSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: parsed.error.issues[0]?.message ?? "Invalid request",
        code: "INVALID_BODY",
      },
      { status: 400, headers: HEADERS },
    );
  }
  // Another deploy would flip production's fleet: the key is shared.
  if (!mayWriteProductionState(ACTIVE_PLATFORM_KEY)) {
    return NextResponse.json(
      {
        error: "The fleet switch is set only on the production deploy.",
        code: "FLEET_SWITCH_PRODUCTION_ONLY",
      },
      { status: 409, headers: HEADERS },
    );
  }

  const { platform, reason } = parsed.data;
  const actor = opsActorOf(auth.session);
  let before: string | null = null;
  let succeeded = false;
  try {
    before = await readValue();
    await redis.set(ACTIVE_PLATFORM_KEY, platform);
    succeeded = true;
  } catch {
    // The row below records the attempt; the operator re-reads the key before retrying.
  }

  // A lost audit row is reported, never turned into a failure of a write that already happened.
  await recordOpsAction(prisma, {
    actorUserId: actor.userId,
    actorRole: actor.role,
    surface: "systemJobs.manage",
    action: "fleet-switch.set",
    targetKind: "FleetSwitch",
    targetId: ACTIVE_PLATFORM_KEY,
    reason,
    before: { value: before },
    after: { value: platform, status: succeeded ? "SUCCEEDED" : "FAILED" },
  }).catch((logErr: unknown) =>
    reportSentryError(logErr, { subsystem: "admin", op: "ops-log" }),
  );

  if (!succeeded) {
    return NextResponse.json(
      {
        error:
          "The fleet switch could not be set. Read it again before retrying.",
        code: "FLEET_SWITCH_UNAVAILABLE",
      },
      { status: 503, headers: HEADERS },
    );
  }
  return NextResponse.json(view(platform), { headers: HEADERS });
}
