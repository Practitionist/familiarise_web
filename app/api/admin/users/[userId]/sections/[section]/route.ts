import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import {
  logPaymentView,
  paymentViewOf,
  type PaymentViewScreen,
} from "@/lib/backoffice/payment-views";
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

/** The money screen this section makes, when it shows the person any money. */
function moneyShown(
  section: User360Section,
  body: NonNullable<Awaited<ReturnType<typeof readUser360Section>>>,
): PaymentViewScreen | null {
  if (section === "payments" && "rows" in body && body.rows.length > 0) {
    return "person";
  }
  if (section !== "expert" || !("earnings" in body)) return null;
  const { earnings, payouts } = body;
  const earned = earnings && earnings.pendingPaise + earnings.paidPaise > 0;
  return earned || payouts?.length ? "expert" : null;
}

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
    const screen = moneyShown(section.data, body);
    if (screen) {
      logPaymentView({
        ...paymentViewOf(req.headers),
        actorUserId: auth.session.user.id,
        screen,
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
