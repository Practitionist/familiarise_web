/** A `prisma.dispute.groupBy` double over fixture rows: the urgent banner's status, gateway and due-date filters. */
type DisputeRow = { status: string; paymentGateway: string; dueAt: Date };
type GroupArgs = {
  where: {
    status?: { in: string[] };
    dueAt: { lt?: Date; gte?: Date; lte?: Date };
  };
};

export function disputeGroupBy(rows: DisputeRow[]) {
  return async ({ where }: GroupArgs) => {
    const { lt, gte, lte } = where.dueAt;
    const counts = new Map<string, number>();
    for (const row of rows) {
      const t = row.dueAt.getTime();
      if (where.status && !where.status.in.includes(row.status)) continue;
      if (lt && t >= lt.getTime()) continue;
      if (gte && t < gte.getTime()) continue;
      if (lte && t > lte.getTime()) continue;
      const key = `${row.status}|${row.paymentGateway}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts].map(([key, all]) => {
      const [status, paymentGateway] = key.split("|");
      return { status, paymentGateway, _count: { _all: all } };
    });
  };
}
