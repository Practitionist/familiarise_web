import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth-helpers";
import { resolveCallerScope } from "@/lib/api/scope/caller-scope";
import { openConsulteeRead } from "@/lib/api/scope/consultee-access";
import {
  PAYMENT_HISTORY_FILTERS,
  PAYMENT_HISTORY_RANGES,
  readConsulteeMoneySummary,
  readConsulteePayments,
} from "@/lib/data/consultee-payments";
import * as z from "zod";

const HistoryFiltersSchema = z.object({
  status: z.enum(PAYMENT_HISTORY_FILTERS).optional(),
  range: z.enum(PAYMENT_HISTORY_RANGES).optional(),
});

/**
 * The consultee's own payment history. Auth and `?orgScope=` resolution live
 * here; the rows come from `readConsulteePayments`, the same read the RSC
 * page seeds with (#1675 X1). `?page=&status=&range=` page and filter the
 * history (#1527); `?view=summary` answers Home's two "This month" facts.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ consulteeId: string }> },
) {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const { session } = authResult;

  try {
    const { consulteeId } = await params;
    const { searchParams } = new URL(request.url);

    const access = await openConsulteeRead({
      consulteeId,
      user: session.user,
      deniedMessage: "You can only access your own payment history",
    });
    if (!access.ok) return access.response;

    if (searchParams.get("view") === "summary") {
      const summary = await readConsulteeMoneySummary({
        consulteeId,
        userId: access.userId,
      });
      return NextResponse.json(
        { data: summary, success: true },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }

    // #674 org-scope filter: an Acme + Zeta consultee's history splits per org
    // context; personal scope = the untagged rows.
    const scopeResolution = await resolveCallerScope({
      rawOrgScope: searchParams.get("orgScope"),
      user: session.user,
    });
    if (!scopeResolution.ok) return scopeResolution.response;

    const filters = HistoryFiltersSchema.safeParse({
      status: searchParams.get("status") ?? undefined,
      range: searchParams.get("range") ?? undefined,
    });
    if (!filters.success) {
      return NextResponse.json(
        { error: "Unknown payment filter", code: "INVALID_QUERY" },
        { status: 400 },
      );
    }

    const data = await readConsulteePayments({
      consulteeId,
      userId: access.userId,
      orgScope: scopeResolution.scope,
      // Paging is clamped inside the read; the filters were parsed above.
      query: {
        page: Number(searchParams.get("page") ?? 1),
        pageSize: Number(searchParams.get("pageSize") ?? Number.NaN),
        status: filters.data.status ?? null,
        range: filters.data.range ?? null,
      },
    });

    // Money truth is never cached (finance doctrine); PR #1755 swaps this
    // inline header for the shared constant.
    return NextResponse.json(
      { data, success: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "dashboard" } },
    );
    console.error("Error fetching consultee payments:", error);
    return NextResponse.json(
      { error: "Failed to fetch payments" },
      { status: 500 },
    );
  }
}
