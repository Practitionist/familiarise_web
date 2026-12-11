import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { OrgInvoiceStatus, type Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { searchId, searchUserId } from "@/schemas/common/id";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import { outstandingPaiseByInvoice } from "@/lib/payments/billing/org-invoice-settlement";
import { reportSentryError } from "@/lib/observability/report";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

/** A tab's status filter: one of its own statuses, or none (empty or `ALL`). */
const noFilter = z
  .union([z.literal(""), z.literal("ALL")])
  .transform(() => undefined);
const B2C_STATUS = z.union([noFilter, z.enum(["ISSUED", "CREDIT_NOTED"])]);
const B2B_STATUS = z.union([noFilter, z.nativeEnum(OrgInvoiceStatus)]);

function parsePagination(sp: URLSearchParams) {
  const rawPage = Number.parseInt(sp.get("page") ?? "1", 10);
  const rawLimit = Number.parseInt(sp.get("limit") ?? "25", 10);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 100) : 25;
  return { page, limit, skip: (page - 1) * limit };
}

export async function GET(request: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("invoices.read");
    if (auth.error) return auth.error;

    const sp = request.nextUrl.searchParams;
    const scope = sp.get("scope") ?? sp.get("tab") ?? "b2b";
    const q = sp.get("q")?.trim() ?? sp.get("search")?.trim() ?? "";
    const qId = searchId(q);
    const qUserId = searchUserId(q);
    const rawStatus = sp.get("status")?.trim() ?? "";
    // An unknown status is a 400, as on the other money lists.
    const b2cStatus = B2C_STATUS.safeParse(rawStatus);
    const b2bStatus = B2B_STATUS.safeParse(rawStatus);
    if (!(scope === "b2c" ? b2cStatus.success : b2bStatus.success)) {
      return NextResponse.json(
        { error: "Invalid query parameters", code: "INVALID_QUERY" },
        { status: 400 },
      );
    }
    const showPii = auth.session.user.role === "ADMIN";
    const { page, limit, skip } = parsePagination(sp);

    if (scope === "b2c") {
      const andConditions: Prisma.ConsumerInvoiceWhereInput[] = [];

      if (q) {
        andConditions.push({
          OR: [
            { invoiceNumber: { contains: q, mode: "insensitive" } },
            { buyerName: { contains: q, mode: "insensitive" } },
            { buyerEmail: { contains: q, mode: "insensitive" } },
            ...(qId ? [{ paymentId: qId }] : []),
            ...(qUserId ? [{ userId: qUserId }] : []),
          ],
        });
      }

      const status = b2cStatus.data;
      if (status === "CREDIT_NOTED") {
        andConditions.push({ creditNotes: { some: {} } });
      } else if (status === "ISSUED") {
        andConditions.push({ creditNotes: { none: {} } });
      }

      const where: Prisma.ConsumerInvoiceWhereInput =
        andConditions.length > 0 ? { AND: andConditions } : {};

      const [rows, total, agg, creditNotedCount] = await Promise.all([
        prisma.consumerInvoice.findMany({
          relationLoadStrategy: "join",
          where,
          include: {
            creditNotes: {
              select: {
                id: true,
                creditNoteNumber: true,
                totalPaise: true,
              },
            },
            // The booking the invoice bills, named in the same read.
            payment: {
              select: { appointment: { select: BOOKING_TITLE_SELECT } },
            },
          },
          orderBy: [{ issuedAt: "desc" }, { id: "desc" }],
          skip,
          take: limit,
        }),
        prisma.consumerInvoice.count({ where }),
        prisma.consumerInvoice.aggregate({
          where,
          _sum: {
            taxableValuePaise: true,
            cgstPaise: true,
            sgstPaise: true,
            igstPaise: true,
            totalPaise: true,
          },
        }),
        prisma.consumerInvoice.count({
          where: { ...where, creditNotes: { some: {} } },
        }),
      ]);

      const invoices = rows.map((inv) => ({
        id: inv.id,
        paymentId: inv.paymentId,
        userId: inv.userId,
        invoiceNumber: inv.invoiceNumber,
        buyerName: inv.buyerName,
        buyerEmail: showPii ? inv.buyerEmail : null,
        placeOfSupply: inv.placeOfSupply,
        taxableValuePaise: Number(inv.taxableValuePaise),
        cgstPaise: Number(inv.cgstPaise),
        sgstPaise: Number(inv.sgstPaise),
        igstPaise: Number(inv.igstPaise),
        totalPaise: Number(inv.totalPaise),
        currency: SETTLEMENT_CURRENCY,
        issuedAt: inv.issuedAt,
        status: inv.creditNotes.length > 0 ? "CREDIT_NOTED" : "ISSUED",
        creditNoteNumber: inv.creditNotes[0]?.creditNoteNumber ?? null,
        booking: bookingRefOf(inv.payment.appointment),
        pdfUrl: `/api/payments/${inv.paymentId}/invoice/pdf`,
      }));

      return NextResponse.json({
        scope: "b2c",
        invoices,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
        summary: {
          totalInvoices: total,
          issuedCount: Math.max(0, total - creditNotedCount),
          creditNotedCount,
          totalValuePaise: Number(agg._sum.totalPaise ?? 0),
          taxableValuePaise: Number(agg._sum.taxableValuePaise ?? 0),
        },
      });
    }

    const andConditions: Prisma.OrganizationInvoiceWhereInput[] = [];
    if (q) {
      andConditions.push({
        OR: [
          { invoiceNumber: { contains: q, mode: "insensitive" } },
          ...(qId ? [{ id: qId }] : []),
          { buyerGstin: { contains: q, mode: "insensitive" } },
          { organization: { name: { contains: q, mode: "insensitive" } } },
          {
            organization: {
              taxInfo: { legalName: { contains: q, mode: "insensitive" } },
            },
          },
        ],
      });
    }

    const status = b2bStatus.data;
    if (status) andConditions.push({ status });

    const where: Prisma.OrganizationInvoiceWhereInput =
      andConditions.length > 0 ? { AND: andConditions } : {};

    const [rawInvoices, total, statusAggs] = await Promise.all([
      prisma.organizationInvoice.findMany({
        where,
        include: {
          organization: {
            select: {
              id: true,
              name: true,
              slug: true,
              paymentTermsDays: true,
              taxInfo: {
                select: {
                  legalName: true,
                },
              },
            },
          },
          billingAccount: {
            select: {
              id: true,
              fundingSource: true,
              billingEmail: true,
            },
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip,
        take: limit,
      }),
      prisma.organizationInvoice.count({ where }),
      prisma.organizationInvoice.groupBy({
        by: ["status"],
        where,
        _sum: { totalPaise: true },
        _count: true,
      }),
    ]);

    const outstanding = await outstandingPaiseByInvoice(prisma, rawInvoices);
    const invoices = rawInvoices.map((inv) => ({
      ...inv,
      currency: SETTLEMENT_CURRENCY,
      outstandingPaise: outstanding.get(inv.id) ?? 0,
      organization: {
        id: inv.organization.id,
        name: inv.organization.name,
        slug: inv.organization.slug,
        legalName: showPii
          ? (inv.organization.taxInfo?.legalName ?? null)
          : undefined,
      },
      billingAccount: {
        id: inv.billingAccount.id,
        billingType: inv.billingAccount.fundingSource,
        paymentTermDays: inv.organization.paymentTermsDays ?? null,
      },
    }));

    const summary = {
      totalPaidPaise: 0,
      totalIssuedPaise: 0,
      totalOverduePaise: 0,
      counts: {} as Record<string, number>,
    };
    for (const row of statusAggs) {
      summary.counts[row.status] = row._count;
      const sum = Number(row._sum.totalPaise ?? 0);
      if (row.status === "PAID") summary.totalPaidPaise = sum;
      if (row.status === "ISSUED") summary.totalIssuedPaise = sum;
      if (row.status === "OVERDUE") summary.totalOverduePaise = sum;
    }

    return NextResponse.json({
      scope: "b2b",
      invoices,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      summary,
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "payments",
      op: "admin.invoices.list",
      expected: false,
    });
    return NextResponse.json(
      { error: "Failed to fetch invoices" },
      { status: 500 },
    );
  }
}
