import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import { logPaymentView, paymentViewOf } from "@/lib/backoffice/payment-views";
import { readUser360Section } from "@/lib/backoffice/user-360";
import {
  USER_360_SECTIONS,
  type User360Section,
} from "@/lib/backoffice/user-360-schemas";
import { reportSentryError } from "@/lib/observability/report";
import { searchId } from "@/schemas/common/id";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const sectionSchema = z.enum(USER_360_SECTIONS);

/** Whoever opens User 360 reads its tabs; the error lookup is an admin's. */
const SECTION_SURFACE: Record<User360Section, BackofficeSurface> = {
  bookings: "users.read",
  payments: "users.read",
  cases: "users.read",
  reports: "users.read",
  expert: "users.read",
  errors: "users.moderate",
};

const notFound = () =>
  NextResponse.json({ error: "Not found", code: "NOT_FOUND" }, { status: 404 });

/** GET /api/admin/users/[userId]/sections/[section] — one User 360 tab, read when it is opened. */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ userId: string; section: string }> },
) {
  const raw = await params;
  // The section names the surface, so it is read before the gate.
  const section = sectionSchema.safeParse(raw.section);
  if (!section.success) return notFound();

  const auth = await requireBackofficeSurface(SECTION_SURFACE[section.data]);
  if (auth.error) return auth.error;
  const userId = searchId(raw.userId);
  if (!userId) return notFound();

  try {
    const body = await readUser360Section(userId, section.data);
    if (!body) return notFound();
    if (section.data === "payments" && "rows" in body && body.rows.length > 0) {
      logPaymentView({
        ...paymentViewOf(req.headers),
        actorUserId: auth.session.user.id,
        screen: "person",
        customerUserIds: [userId],
      });
    }
    return NextResponse.json(withAmountCurrency(body), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "admin",
      op: "user-360.section",
      extra: { userId, section: section.data },
    });
    return NextResponse.json(
      { error: "This section could not load." },
      { status: 500 },
    );
  }
}
