/**
 * GET /api/backoffice/lookup?tree=admin|staff&q=…
 *
 * The console's record lookup behind Find: a pasted id, email, phone or name
 * answers with the records it names. Read-only; a kind the tree's capability
 * cannot open is not read, so it is never returned.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import {
  BACKOFFICE_FORBIDDEN_MESSAGE,
  requireApiAuth,
} from "@/lib/auth-helpers";
import {
  isBackofficeTree,
  resolveBackofficeCapability,
} from "@/lib/backoffice/capability";
import { lookupRecords } from "@/lib/backoffice/lookup";
import { reportSentryError } from "@/lib/observability/report";
import { applyRateLimit, searchLimiter } from "@/lib/rate-limit";

const NO_STORE = { "Cache-Control": "private, no-store" };

const querySchema = z.object({ q: z.string().trim().min(1).max(200) });

export async function GET(req: NextRequest) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const searchParams = new URL(req.url).searchParams;
  const tree = searchParams.get("tree") ?? "";
  const cap = isBackofficeTree(tree)
    ? resolveBackofficeCapability(auth.session.user.role, tree)
    : null;
  if (!cap) {
    return NextResponse.json(
      { error: BACKOFFICE_FORBIDDEN_MESSAGE, code: "FORBIDDEN" },
      { status: 403 },
    );
  }

  const limited = await applyRateLimit(searchLimiter, auth.session.user.id);
  if (limited) return limited;

  const query = querySchema.safeParse({ q: searchParams.get("q") ?? "" });
  if (!query.success) {
    return NextResponse.json({ results: [] }, { headers: NO_STORE });
  }

  try {
    const results = await lookupRecords(cap, query.data.q);
    return NextResponse.json({ results }, { headers: NO_STORE });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "admin",
      op: "backoffice.lookup",
      expected: false,
    });
    return NextResponse.json(
      { error: "Lookup failed", code: "FAILED" },
      { status: 500 },
    );
  }
}
