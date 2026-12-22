"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { z } from "zod";

import { Section } from "@/components/dashboard/Section";
import { Stat, StatRow, StatSkeleton } from "@/components/dashboard/Stat";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toCsv } from "@/lib/backoffice/csv-export";
import { operatorYearMonth } from "@/lib/time/operator-zone";

const reportResponse = z.object({
  data: z.object({
    year: z.number(),
    month: z.number(),
    received: z.number(),
    acknowledgedWithin24h: z.number(),
    resolvedWithinDeadline: z.number(),
    appealed: z.number(),
    legacyGrievances: z.number(),
    cases: z.array(
      z.object({
        referenceNumber: z.string().nullable(),
        category: z.string().nullable(),
        status: z.string(),
        createdAt: z.string(),
        acknowledgedAt: z.string().nullable(),
        resolvedAt: z.string().nullable(),
      }),
    ),
  }),
});
type Report = z.infer<typeof reportResponse>["data"];

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function downloadCsv(report: Report) {
  const csv = toCsv(report.cases, [
    { header: "Reference", cell: (c) => c.referenceNumber },
    { header: "Category", cell: (c) => c.category },
    { header: "Status", cell: (c) => c.status },
    { header: "Created (UTC)", cell: (c) => c.createdAt },
    { header: "Acknowledged (UTC)", cell: (c) => c.acknowledgedAt },
    { header: "Resolved (UTC)", cell: (c) => c.resolvedAt },
  ]);
  const url = URL.createObjectURL(
    new Blob([csv], { type: "text/csv;charset=utf-8;" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = `familiarise-grievance-report-${report.year}-${String(report.month).padStart(2, "0")}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** One India-time month of support cases: how many came in and how many were answered and resolved in time, with the case list as a CSV. */
export function GrievanceSummary() {
  const [{ year: thisYear, month: thisMonth }] = useState(() =>
    operatorYearMonth(new Date()),
  );
  const [year, setYear] = useState(thisYear);
  const [month, setMonth] = useState(thisMonth);

  const report = useQuery({
    queryKey: ["admin-support-compliance", year, month],
    queryFn: async () => {
      const res = await fetch(
        `/api/admin/support/compliance-report?year=${year}&month=${month}`,
      );
      if (!res.ok) throw new Error("Failed to fetch the grievance summary");
      return reportResponse.parse(await res.json()).data;
    },
  });
  const data = report.data;

  return (
    <Section
      title="Grievance summary"
      description="IT Rules 2021, rule 3(2); Consumer Protection (E-Commerce) Rules 2020."
      actions={
        <>
          <Select
            value={String(month)}
            onValueChange={(value) => setMonth(Number(value))}
          >
            <SelectTrigger className="h-9 w-auto text-sm" aria-label="Month">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MONTHS.map((name, at) => (
                <SelectItem key={name} value={String(at + 1)}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={String(year)}
            onValueChange={(value) => setYear(Number(value))}
          >
            <SelectTrigger className="h-9 w-auto text-sm" aria-label="Year">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {[thisYear - 1, thisYear].map((option) => (
                <SelectItem key={option} value={String(option)}>
                  {option}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9"
            disabled={!data?.cases.length}
            onClick={() => {
              if (data) downloadCsv(data);
            }}
          >
            <Download className="mr-1.5 h-4 w-4" aria-hidden /> Download CSV
          </Button>
        </>
      }
    >
      {report.isError ? (
        <p className="text-sm text-muted-foreground">
          The grievance summary could not be loaded.
        </p>
      ) : (
        <StatRow>
          {!data ? (
            [1, 2, 3, 4].map((i) => <StatSkeleton key={i} />)
          ) : (
            <>
              <Stat label="Received" value={data.received} />
              <Stat
                label="Acknowledged within 24 hours"
                value={data.acknowledgedWithin24h}
              />
              <Stat
                label="Resolved by the deadline"
                value={data.resolvedWithinDeadline}
              />
              <Stat label="Appeals" value={data.appealed} />
            </>
          )}
        </StatRow>
      )}
      {data && data.legacyGrievances > 0 && (
        <p className="mt-3 text-sm text-destructive">
          {`${data.legacyGrievances} ${data.legacyGrievances === 1 ? "complaint" : "complaints"} from the old form, not in the queue.`}
        </p>
      )}
    </Section>
  );
}
