import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-server";
import { getExpertDashboard } from "@/lib/data/expert-dashboard";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

// =============================================================================
// Route Handler
// =============================================================================

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ expertId: string }> },
) {
  // Note: request parameter kept for Next.js API route signature compatibility
  void request;

  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const resolvedParams = await params;
    const { expertId: expertProfileId } = resolvedParams;

    if (!expertProfileId) {
      return NextResponse.json(
        { error: "Expert ID is required" },
        { status: 400 },
      );
    }

    const isPrivileged =
      session.user.role === "ADMIN" || session.user.role === "STAFF";
    // Capability, not PlatformRole (#org-appts): the id match IS the ownership
    // proof; the `role === "EXPERT"` conjunct wrongly excluded an org EXPERT
    // who owns this profile.
    const ownsProfile = session.user.expertProfileId === expertProfileId;

    if (!isPrivileged && !ownsProfile) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // #890 — shared read; same fn the expert home server page calls so
    // SSR hydration matches.
    const data = await getExpertDashboard(expertProfileId);

    // Return consolidated response
    return NextResponse.json(
      withAmountCurrency({
        success: true,
        data,
      }),
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "dashboard" } },
    );
    console.error("Error fetching dashboard data:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to fetch dashboard data",
        message: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 },
    );
  }
}
