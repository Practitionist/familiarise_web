/**
 * Shared operator invoice listing.
 *
 * Used by `app/api/admin/invoices/route.ts` (`invoices.read`), which both
 * back-office trees call.
 *
 * "Invoices" are surfaced as Payment rows whose status is SUCCEEDED (or any
 * status the caller passes via `status`). The shared util takes the parsed
 * filter values from the route handler — auth, query parsing and error
 * shaping remain in the route file.
 */

import prisma from "@/lib/prisma";
import { PaymentStatus, Prisma } from "@prisma/client";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export type OperatorInvoiceFilters = {
  status?: PaymentStatus | null;
  search?: string | null;
  limit?: number;
  offset?: number;
  /**
   * Optional org scope: restricts the list to Payments tagged with
   * `Payment.organizationId = orgId`. The route's surface gate covers it.
   */
  orgId?: string | null;
};

export type OperatorInvoice = {
  id: string;
  invoiceNumber: string;
  paymentIntent: string | null;
  amountPaise: number;
  currency: string;
  status: PaymentStatus;
  gateway: string;
  userName: string;
  userEmail: string;
  appointmentType: string | undefined;
  consultantName: string | undefined;
  createdAt: Date;
};

export type OperatorInvoiceResult = {
  invoices: OperatorInvoice[];
  pagination: {
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  };
};

/**
 * Fetch the operator invoice list for admin/staff dashboards.
 *
 * Single source of truth — call after the route's surface gate. Do not
 * re-implement these queries inside route files.
 */
/**
 * Clamp and finite-check a pagination value. Guards against `NaN` from
 * `parseInt("abc")` propagating into Prisma `take` / `skip`.
 */
function sanitizePagination(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

export async function getOperatorInvoices(
  filters: OperatorInvoiceFilters = {},
): Promise<OperatorInvoiceResult> {
  const status = filters.status ?? null;
  const search = filters.search ?? null;
  const orgId = filters.orgId ?? null;
  const limit = sanitizePagination(filters.limit, 20, 1, 200);
  const offset = sanitizePagination(
    filters.offset,
    0,
    0,
    Number.MAX_SAFE_INTEGER,
  );

  // Build where clause
  const where: Prisma.PaymentWhereInput = {};
  if (status) {
    where.paymentStatus = status;
  }
  if (search) {
    where.OR = [
      { paymentIntent: { contains: search, mode: "insensitive" } },
      {
        user: {
          OR: [
            { name: { contains: search, mode: "insensitive" } },
            { email: { contains: search, mode: "insensitive" } },
          ],
        },
      },
    ];
  }
  if (orgId) {
    where.organizationId = orgId;
  }

  // Get invoices (payments with succeeded status are considered invoices)
  const [payments, total] = await Promise.all([
    prisma.payment.findMany({
      where: {
        ...where,
        paymentStatus: status || PaymentStatus.SUCCEEDED,
      },
      include: {
        consumerInvoice: {
          select: { invoiceNumber: true },
        },
        billableToOrgInvoice: {
          select: { invoiceNumber: true },
        },
        organizationInvoiceSettled: {
          select: { invoiceNumber: true },
        },
        user: {
          select: { name: true, email: true },
        },
        appointment: {
          include: {
            consultation: {
              include: {
                consultationPlan: {
                  include: {
                    expertProfile: {
                      select: {
                        id: true,
                        userId: true,
                        user: { select: { name: true } },
                      },
                    },
                  },
                },
              },
            },
            mentorship: {
              include: {
                mentorshipPlan: {
                  include: {
                    expertProfile: {
                      select: {
                        id: true,
                        userId: true,
                        user: { select: { name: true } },
                      },
                    },
                  },
                },
              },
            },
            webinar: {
              include: {
                webinarPlan: {
                  include: {
                    expertProfile: {
                      select: {
                        id: true,
                        userId: true,
                        user: { select: { name: true } },
                      },
                    },
                  },
                },
              },
            },
            class: {
              include: {
                classPlan: {
                  include: {
                    expertProfile: {
                      select: {
                        id: true,
                        userId: true,
                        user: { select: { name: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    }),
    prisma.payment.count({
      where: {
        ...where,
        paymentStatus: status || PaymentStatus.SUCCEEDED,
      },
    }),
  ]);

  // Helper to extract consultant name from different appointment types
  const getConsultantName = (
    appointment: (typeof payments)[0]["appointment"],
  ) => {
    if (!appointment) return undefined;
    return (
      appointment.consultation?.consultationPlan?.expertProfile?.user?.name ||
      appointment.mentorship?.mentorshipPlan?.expertProfile?.user?.name ||
      appointment.webinar?.webinarPlan?.expertProfile?.user?.name ||
      appointment.class?.classPlan?.expertProfile?.user?.name ||
      undefined
    );
  };

  const invoices: OperatorInvoice[] = payments.map((p) => ({
    id: p.id,
    invoiceNumber:
      p.consumerInvoice?.invoiceNumber ??
      p.billableToOrgInvoice?.invoiceNumber ??
      p.organizationInvoiceSettled?.invoiceNumber ??
      `INV-${p.id.slice(-8).toUpperCase()}`,
    paymentIntent: p.paymentIntent,
    amountPaise: p.amountPaise,
    currency: SETTLEMENT_CURRENCY,
    status: p.paymentStatus,
    gateway: p.paymentGateway,
    userName: p.user?.name || "Unknown",
    userEmail: p.user?.email || "",
    appointmentType: p.appointment?.appointmentType,
    consultantName: getConsultantName(p.appointment),
    createdAt: p.createdAt,
  }));

  return {
    invoices,
    pagination: {
      total,
      limit,
      offset,
      hasMore: offset + limit < total,
    },
  };
}
