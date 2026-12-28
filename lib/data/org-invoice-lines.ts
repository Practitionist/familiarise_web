/**
 * What an organisation's invoice is for: its bookings added up by program, and
 * every other line as written. Money and counts only, never who booked what.
 */
import type { Tx } from "@/lib/prisma";

export interface InvoiceLineGroup {
  /** The program, `bookings` for those outside one, or the line itself. */
  key: string;
  /** Null for bookings whose program is not known or not the reader's to see. */
  title: string | null;
  /** Set for a program the reader may open. */
  programId: string | null;
  /** How many bookings; null for a line that is not a booking. */
  sessions: number | null;
  /** Before tax. */
  amountPaise: number;
}

export async function readInvoiceLineGroups(
  db: Pick<Tx, "invoiceLineItem" | "bookingUtilization">,
  invoiceId: string,
  reader: { namesPrograms: boolean },
): Promise<InvoiceLineGroup[]> {
  const lines = await db.invoiceLineItem.findMany({
    where: { invoiceId },
    orderBy: { position: "asc" },
    select: {
      id: true,
      description: true,
      quantity: true,
      unitPricePaise: true,
      paymentId: true,
    },
  });
  const paymentIds = lines.flatMap((l) => (l.paymentId ? [l.paymentId] : []));
  const uses =
    reader.namesPrograms && paymentIds.length > 0
      ? await db.bookingUtilization.findMany({
          where: { paymentId: { in: paymentIds } },
          select: {
            paymentId: true,
            programAssignment: {
              select: { program: { select: { id: true, name: true } } },
            },
          },
        })
      : [];
  const programOf = new Map(
    uses.map((u) => [u.paymentId, u.programAssignment.program]),
  );

  const groups = new Map<string, InvoiceLineGroup>();
  for (const line of lines) {
    const program = line.paymentId ? programOf.get(line.paymentId) : undefined;
    const key = line.paymentId ? (program?.id ?? "bookings") : line.id;
    const group = groups.get(key) ?? {
      key,
      title: line.paymentId ? (program?.name ?? null) : line.description,
      programId: program?.id ?? null,
      sessions: line.paymentId ? 0 : null,
      amountPaise: 0,
    };
    group.amountPaise += line.unitPricePaise * line.quantity;
    if (group.sessions !== null) group.sessions += 1;
    groups.set(key, group);
  }
  return [...groups.values()];
}
