"use client";

import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { Section } from "@/components/dashboard/Section";
import { Stat, StatRow, StatSkeleton } from "@/components/dashboard/Stat";

const DAYS = 30;

const healthResponse = z.object({
  data: z.object({
    resolved: z.number(),
    escalated: z.number(),
    deflectionRate: z.number().nullable(),
    recontactRate7d: z.number().nullable(),
  }),
});

const percent = (rate: number | null) => (rate === null ? "—" : `${rate}%`);

/** How often the self-serve help flows settle a question without staff, over the last 30 days. */
export function SelfServeHealth() {
  const health = useQuery({
    queryKey: ["admin-support-health", DAYS],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const res = await fetch(`/api/admin/support/health?days=${DAYS}`);
      if (!res.ok) throw new Error("Failed to fetch self-serve figures");
      return healthResponse.parse(await res.json()).data;
    },
  });
  const data = health.data;
  return (
    <Section title={`Self-serve help, last ${DAYS} days`}>
      {health.isError ? (
        <p className="text-sm text-muted-foreground">
          The self-serve figures could not be loaded.
        </p>
      ) : (
        <StatRow columns={3}>
          {!data ? (
            [1, 2, 3].map((i) => <StatSkeleton key={i} />)
          ) : (
            <>
              <Stat
                label="Solved without staff"
                value={percent(data.deflectionRate)}
                hint={`${data.resolved} of ${data.resolved + data.escalated} help flows`}
              />
              <Stat
                label="Passed to staff"
                value={data.escalated}
                hint="Help flows that ended in a case"
              />
              <Stat
                label="Came back within 7 days"
                value={percent(data.recontactRate7d)}
                hint="People who finished a help flow and then contacted support again"
              />
            </>
          )}
        </StatRow>
      )}
    </Section>
  );
}
