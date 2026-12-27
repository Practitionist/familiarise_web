"use client";

import { useCallback, useEffect, useState } from "react";
import { z } from "zod";

import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { Tone } from "@/lib/ui/tone";
import { OperatorTime } from "@/lib/time/operator-time";

/** Polled only while a request is still REQUESTED or CLAIMED. */
const POLL_MS = 5_000;

const requestStatusSchema = z.enum(["REQUESTED", "CLAIMED", "DONE", "FAILED"]);
type RequestStatus = z.infer<typeof requestStatusSchema>;

const responseSchema = z.object({
  requests: z.array(
    z.object({
      id: z.string(),
      job: z.string(),
      status: requestStatusSchema,
      attempts: z.number(),
      lastError: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
});
type RunRequest = z.infer<typeof responseSchema>["requests"][number];

const REQUEST_STATUS: Record<RequestStatus, { label: string; tone: Tone }> = {
  REQUESTED: { label: "In line", tone: "caution" },
  CLAIMED: { label: "Running", tone: "info" },
  DONE: { label: "Worked", tone: "success" },
  FAILED: { label: "Failed", tone: "critical" },
};

/** A finished run keeps an error only when part of it failed. */
const requestState = ({ status, lastError }: RunRequest) =>
  status === "DONE" && lastError
    ? { label: "Partly failed", tone: "caution" as const }
    : REQUEST_STATUS[status];

/** Admin runs that answer before they finish; a lost one is retried within the hour. */
export function AdminRunRequests({
  refreshKey,
  jobTitles,
}: Readonly<{
  refreshKey: number;
  /** Each registry slug's title, so a request names its job in words. */
  jobTitles: Readonly<Record<string, string>>;
}>) {
  const [requests, setRequests] = useState<RunRequest[]>([]);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/staff/system-jobs/requests");
      if (!response.ok) return;
      const parsed = responseSchema.safeParse(await response.json());
      if (parsed.success) setRequests(parsed.data.requests);
    } catch (error) {
      console.error("Error fetching run requests:", error);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const open = requests.some(
    (r) => r.status === "REQUESTED" || r.status === "CLAIMED",
  );
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [open, load]);

  if (requests.length === 0) return null;
  return (
    <Panel title="Jobs we started by hand">
      <PanelRows>
        {requests.map((request) => (
          <ListRow
            roomy
            key={request.id}
            title={jobTitles[request.job] ?? request.job}
            detail={
              <>
                <span className="block">
                  Started <OperatorTime value={request.createdAt} />
                  {request.attempts > 1 && `, tried ${request.attempts} times`}
                </span>
                {request.lastError && (
                  <span className="block">“{request.lastError}”</span>
                )}
              </>
            }
            meta={<StatusBadge {...requestState(request)} />}
          />
        ))}
      </PanelRows>
    </Panel>
  );
}
