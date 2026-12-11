import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { bookingHref } from "@/lib/backoffice/booking-href";
import { can, type BackofficeCapability } from "@/lib/backoffice/capability";
import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import {
  TRACE_SURFACE,
  type TraceKind,
} from "@/lib/backoffice/entity-trace-types";
import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import {
  detectLookupKind,
  LOOKUP_MAX_RESULTS,
  type LookupQueryKind,
  type LookupResult,
} from "@/lib/backoffice/lookup-query";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import { caseKeyOf } from "@/lib/support/case-key";
import { humanizeEnum } from "@/lib/ui/tone";
import { callbackPhoneSchema } from "@/lib/validation/phone";
import { searchId, searchUserId } from "@/schemas/common/id";
import { formatCurrencyAmount } from "@/utils/formatting";

/**
 * The console's record lookup: one pasted id, email, phone or name resolves to
 * the records it names. Every read is an exact match on a unique column or a
 * prefix on a name, and a kind the viewer cannot open is never read.
 */

const NAME_MATCHES = 5;

type Cap = Pick<BackofficeCapability, "role" | "audience" | "basePath">;

/** The client returns BigInt paise as `number` (lib/prisma.ts); Prisma's payload type still says bigint. */
type WithPaise<T> = Omit<T, "amountPaise"> & { amountPaise: number };

const PERSON_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
} satisfies Prisma.UserSelect;
type PersonRow = Prisma.UserGetPayload<{ select: typeof PERSON_SELECT }>;

const PAYMENT_SELECT = {
  id: true,
  amountPaise: true,
  currency: true,
  paymentStatus: true,
  user: { select: { name: true, email: true } },
} satisfies Prisma.PaymentSelect;
type PaymentRow = WithPaise<
  Prisma.PaymentGetPayload<{ select: typeof PAYMENT_SELECT }>
>;

const REFUND_SELECT = {
  id: true,
  refundId: true,
  amountPaise: true,
  currency: true,
  status: true,
  paymentId: true,
} satisfies Prisma.RefundSelect;
type RefundRow = WithPaise<
  Prisma.RefundGetPayload<{ select: typeof REFUND_SELECT }>
>;

const DISPUTE_SELECT = {
  id: true,
  disputeId: true,
  paymentId: true,
  amountPaise: true,
  currency: true,
  status: true,
} satisfies Prisma.DisputeSelect;
type DisputeRow = WithPaise<
  Prisma.DisputeGetPayload<{ select: typeof DISPUTE_SELECT }>
>;

const CASE_SELECT = {
  id: true,
  appointmentId: true,
  referenceNumber: true,
  title: true,
  status: true,
} satisfies Prisma.SupportCaseSelect;
type CaseRow = Prisma.SupportCaseGetPayload<{ select: typeof CASE_SELECT }>;

const ORG_SELECT = {
  id: true,
  name: true,
  slug: true,
  status: true,
} satisfies Prisma.OrganizationSelect;
type OrgRow = Prisma.OrganizationGetPayload<{ select: typeof ORG_SELECT }>;

const money = (paise: number, currency: string) =>
  formatCurrencyAmount(paise, currency);

/** What Trace follows for a record: its payment, its booking, or the person; nothing for a viewer who may not open Trace. */
const traceOf = (
  cap: Cap,
  kind: TraceKind,
  id: string | null,
): Pick<LookupResult, "trace"> =>
  id && can(cap, TRACE_SURFACE) ? { trace: { kind, id } } : {};

const person = (cap: Cap, u: PersonRow): LookupResult => ({
  kind: "person",
  id: u.id,
  title: u.name || u.email,
  detail: `${u.email} · ${userRoleLabel(u.role)}`,
  href: `${cap.basePath}/users/${u.id}`,
  ...traceOf(cap, "user", u.id),
});

const payment = (cap: Cap, p: PaymentRow): LookupResult => ({
  kind: "payment",
  id: p.id,
  title: `Payment of ${money(p.amountPaise, p.currency)}`,
  detail: `${humanizeEnum(p.paymentStatus)} · ${p.user.name || p.user.email}`,
  href: `${cap.basePath}/payments/${p.id}`,
  ...traceOf(cap, "payment", p.id),
});

// A refund has no page of its own: it opens on the payment it came from.
const refund = (cap: Cap, r: RefundRow): LookupResult => ({
  kind: "refund",
  id: r.id,
  title: `Refund of ${money(r.amountPaise, r.currency)}`,
  detail: `${humanizeEnum(r.status)} · ${r.refundId}`,
  href: `${cap.basePath}/payments/${r.paymentId}`,
  ...traceOf(cap, "payment", r.paymentId),
});

const dispute = (cap: Cap, d: DisputeRow): LookupResult => ({
  kind: "dispute",
  id: d.id,
  title: `Dispute of ${money(d.amountPaise, d.currency)}`,
  detail: `${humanizeEnum(d.status)} · ${d.disputeId}`,
  href: `${cap.basePath}/disputes/${d.id}`,
  ...traceOf(cap, "payment", d.paymentId),
});

const supportCase = (cap: Cap, c: CaseRow): LookupResult => ({
  kind: "case",
  id: c.id,
  title: c.title,
  detail: `${c.referenceNumber} · ${humanizeEnum(c.status)}`,
  href: `${cap.basePath}/support/${caseKeyOf({ kind: "case", id: c.id })}`,
  ...traceOf(cap, "appointment", c.appointmentId),
});

const organization = (cap: Cap, o: OrgRow): LookupResult => ({
  kind: "organization",
  id: o.id,
  title: o.name,
  detail: `${o.slug} · ${humanizeEnum(o.status)}`,
  href: `${cap.basePath}/organizations/${o.id}`,
});

const insensitive = (value: string) => ({
  equals: value,
  mode: "insensitive" as const,
});
const prefix = (value: string) => ({
  startsWith: value,
  mode: "insensitive" as const,
});

type Read = () => Promise<LookupResult[]>;

const one = <T>(
  row: T | null,
  map: (row: T) => LookupResult,
): LookupResult[] => (row ? [map(row)] : []);

/** The reads a query runs, each gated on the surface that opens its result. */
function readsFor(
  cap: Cap,
  kind: LookupQueryKind,
  q: string,
): Array<[BackofficeSurface, Read]> {
  const people = (where: Prisma.UserWhereInput, take = 1): Read => {
    return async () =>
      (
        await prisma.user.findMany({
          where,
          select: PERSON_SELECT,
          orderBy: [{ name: "asc" }, { id: "asc" }],
          take,
        })
      ).map((u) => person(cap, u));
  };
  const paymentBy = (where: Prisma.PaymentWhereUniqueInput): Read => {
    return async () =>
      one(
        await prisma.payment.findUnique({ where, select: PAYMENT_SELECT }),
        (p) => payment(cap, p),
      );
  };
  const refundBy = (where: Prisma.RefundWhereUniqueInput): Read => {
    return async () =>
      one(
        await prisma.refund.findUnique({ where, select: REFUND_SELECT }),
        (r) => refund(cap, r),
      );
  };
  const disputeBy = (where: Prisma.DisputeWhereUniqueInput): Read => {
    return async () =>
      one(
        await prisma.dispute.findUnique({ where, select: DISPUTE_SELECT }),
        (d) => dispute(cap, d),
      );
  };
  const caseBy = (where: Prisma.SupportCaseWhereUniqueInput): Read => {
    return async () =>
      one(
        await prisma.supportCase.findUnique({ where, select: CASE_SELECT }),
        (c) => supportCase(cap, c),
      );
  };

  switch (kind) {
    case "payment":
      return [["payments.read", paymentBy({ gatewayPaymentId: q })]];
    case "order":
      return [["payments.read", paymentBy({ paymentIntent: q })]];
    case "refund":
      return [["refunds.read", refundBy({ refundId: q })]];
    case "dispute":
      return [["disputes.read", disputeBy({ disputeId: q })]];
    case "case":
      return [["tickets.manage", caseBy({ referenceNumber: q.toUpperCase() })]];
    case "email":
      return [["users.read", people({ email: insensitive(q) })]];
    case "phone": {
      const phone = callbackPhoneSchema.safeParse(q);
      return phone.success
        ? [["users.read", people({ phone: phone.data })]]
        : [];
    }
    case "id": {
      // A user id may be a shape no other table holds; only a row-shaped id
      // is compared against the other id columns.
      const userId = searchUserId(q);
      const id = searchId(q);
      const userRead: Array<[BackofficeSurface, Read]> = userId
        ? [["users.read", people({ id: userId })]]
        : [];
      if (!id) return userRead;
      return [
        ...userRead,
        ["payments.read", paymentBy({ id })],
        ["refunds.read", refundBy({ id })],
        ["disputes.read", disputeBy({ id })],
        ["tickets.manage", caseBy({ id })],
        [
          "appointments.manage",
          async () => {
            const booking = bookingRefOf(
              await prisma.appointment.findUnique({
                relationLoadStrategy: "join",
                where: { id },
                select: BOOKING_TITLE_SELECT,
              }),
            );
            return booking
              ? [
                  {
                    kind: "booking",
                    id: booking.id,
                    title: booking.title,
                    detail: humanizeEnum(booking.type),
                    href: bookingHref(cap.basePath, booking.id),
                    ...traceOf(cap, "appointment", booking.id),
                  },
                ]
              : [];
          },
        ],
        [
          "organizations.manage",
          async () =>
            one(
              await prisma.organization.findUnique({
                where: { id },
                select: ORG_SELECT,
              }),
              (o) => organization(cap, o),
            ),
        ],
      ];
    }
    case "text":
      return [
        [
          "users.read",
          people(
            { OR: [{ name: prefix(q) }, { email: prefix(q) }] },
            NAME_MATCHES,
          ),
        ],
        [
          "organizations.manage",
          async () =>
            (
              await prisma.organization.findMany({
                where: { OR: [{ name: prefix(q) }, { slug: prefix(q) }] },
                select: ORG_SELECT,
                orderBy: [{ name: "asc" }, { id: "asc" }],
                take: NAME_MATCHES,
              })
            ).map((o) => organization(cap, o)),
        ],
      ];
  }
}

/** The records a query names that this viewer may open, at most `LOOKUP_MAX_RESULTS`. */
export async function lookupRecords(
  cap: Cap,
  raw: string,
): Promise<LookupResult[]> {
  const q = raw.trim();
  const kind = detectLookupKind(q);
  if (!kind) return [];
  const reads = readsFor(cap, kind, q).filter(([surface]) => can(cap, surface));
  const found = await Promise.all(reads.map(([, read]) => read()));
  return found.flat().slice(0, LOOKUP_MAX_RESULTS);
}
