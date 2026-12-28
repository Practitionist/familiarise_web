"use client";

import { useCallback, useEffect, useState } from "react";
import { z } from "zod";

import { plural } from "@/components/dashboard/backoffice/money/money-parts";
import { TextField } from "@/components/dashboard/form/fields";
import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { OperatorTime } from "@/lib/time/operator-time";
import {
  fromOperatorWallTime,
  operatorEndKind,
} from "@/lib/time/operator-zone";
import { humanizeEnum } from "@/lib/ui/tone";

const previewSchema = z.object({
  token: z.string(),
  appointmentIds: z.array(z.string()),
  confirmation: z.string(),
  bookings: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      startsAt: z.string(),
      endsAt: z.string(),
      sessions: z.number(),
      participants: z.array(z.string()),
      participantCount: z.number(),
    }),
  ),
});
type Preview = z.infer<typeof previewSchema>;
const requestsSchema = z.object({
  requests: z.array(
    z.object({
      id: z.string(),
      reason: z.string(),
      createdAt: z.string(),
      completedAt: z.string().nullable(),
      items: z.array(
        z.object({
          appointmentId: z.string(),
          completedAt: z.string().nullable(),
          attempts: z.number(),
          lastError: z.string().nullable(),
        }),
      ),
    }),
  ),
});
type RemediationRequest = z.infer<typeof requestsSchema>["requests"][number];

/** The preview request for an IST From/Until pair typed into the two inputs. */
export function previewBody(
  windowId: string,
  startsAt: string,
  endsAt: string,
) {
  const from = fromOperatorWallTime(startsAt);
  const until = fromOperatorWallTime(endsAt);
  if (!from || !until) throw new Error("Enter both times in full.");
  return {
    windowId,
    startsAt: from.toISOString(),
    endsAt: until.toISOString(),
  };
}

const REMEDIATION_API = "/api/admin/maintenance/booking-remediation";
const FAILED = "That didn’t go through. Try again.";

/** Sends a preview or a confirmed cancellation; a refusal throws with the route's own words. */
async function postRemediation(
  body: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(REMEDIATION_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data: unknown = await response.json().catch(() => null);
  if (response.ok) return data;
  const refusal = z.object({ error: z.string() }).safeParse(data);
  throw new Error(refusal.success ? refusal.data.error : FAILED);
}

/** Cancels the bookings a closed site got in the way of, after showing them. */
export function MaintenanceBookingRemediation({
  windowId,
}: Readonly<{
  windowId: string;
}>) {
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [found, setFound] = useState<{
    asked: string;
    preview: Preview;
  } | null>(null);
  const asked = `${startsAt}|${endsAt}`;
  // A list answers only for the times it was asked with.
  const preview = found?.asked === asked ? found.preview : null;
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [requests, setRequests] = useState<RemediationRequest[]>([]);
  const [statusError, setStatusError] = useState("");
  const loadRequests = useCallback(async () => {
    try {
      const response = await fetch(
        `${REMEDIATION_API}?windowId=${encodeURIComponent(windowId)}`,
      );
      if (!response.ok) throw new Error("Not loaded");
      const data: unknown = await response.json();
      setRequests(requestsSchema.parse(data).requests);
      setStatusError("");
    } catch {
      setStatusError("We couldn’t load this. Try again.");
    }
  }, [windowId]);
  useEffect(() => {
    void loadRequests();
  }, [loadRequests]);
  /** The bookings in that time, which the cancel step below then names by its token. */
  const look = async () => {
    setBusy(true);
    setMessage("");
    try {
      setFound({
        asked,
        preview: previewSchema.parse(
          await postRemediation(previewBody(windowId, startsAt, endsAt)),
        ),
      });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : FAILED);
    } finally {
      setBusy(false);
    }
  };
  const cancelThem = async (reason: string, confirmation?: string) => {
    if (!preview) return;
    await postRemediation({ token: preview.token, confirmation, reason });
    setFound(null);
    setMessage("Noted. They are cancelled once the site is open again.");
    await loadRequests();
  };
  return (
    <Panel title="Bookings people couldn’t have">
      <div className="space-y-4 p-4 sm:p-5">
        <p className="text-sm text-muted-foreground">
          Closing the site cancels nothing. If people couldn’t have their
          session, you can cancel those bookings here, up to 20 at a time. The
          whole booking goes, with sessions on other days too, and people get a
          full refund.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            id="remediation-from"
            label="From (India time)"
            type="datetime-local"
            value={startsAt}
            onChange={setStartsAt}
          />
          <TextField
            id="remediation-until"
            label="Until"
            type="datetime-local"
            value={endsAt}
            onChange={setEndsAt}
          />
        </div>
        <Button
          variant="outline"
          className="min-h-10"
          disabled={busy || !startsAt || !endsAt}
          onClick={() => void look()}
        >
          Show the bookings
        </Button>
        {message && (
          <output className="block text-sm font-medium">{message}</output>
        )}
      </div>
      {preview && (
        <div className="border-t border-border">
          <PanelRows>
            {preview.bookings.map((booking) => (
              <ListRow
                roomy
                key={booking.id}
                title={
                  booking.participants.join(", ") || "Nobody is booked on it"
                }
                detail={
                  <>
                    <OperatorTime value={booking.startsAt} /> to{" "}
                    <OperatorTime
                      value={booking.endsAt}
                      kind={operatorEndKind(booking.startsAt, booking.endsAt)}
                    />{" "}
                    · {humanizeEnum(booking.type)} ·{" "}
                    {plural(booking.sessions, "session")}
                    {booking.participantCount > booking.participants.length &&
                      ` · ${booking.participantCount - booking.participants.length} more people`}
                  </>
                }
              />
            ))}
          </PanelRows>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border p-4 sm:p-5">
            <p className="text-sm text-muted-foreground">
              {preview.bookings.length > 0
                ? "This list is good for 5 minutes. After that, show it again."
                : "No booking falls in this time."}
            </p>
            {preview.appointmentIds.length > 0 && (
              <Button
                variant="destructive"
                className="min-h-10"
                disabled={busy}
                onClick={() => setAsking(true)}
              >
                Cancel {plural(preview.appointmentIds.length, "booking")}
              </Button>
            )}
          </div>
        </div>
      )}
      <div className="border-t border-border">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 sm:px-5">
          <h3 className="text-sm font-medium">Cancelled for this time</h3>
          <Button
            variant="ghost"
            className="min-h-10"
            onClick={() => void loadRequests()}
          >
            Load again
          </Button>
        </div>
        {statusError && (
          <p role="alert" className="px-4 pb-4 text-sm text-rose-700 sm:px-5">
            {statusError}
          </p>
        )}
        {requests.length > 0 ? (
          <PanelRows className="border-t border-border">
            {requests.map((request) => (
              <ListRow
                roomy
                key={request.id}
                title={request.reason}
                detail={
                  <>
                    <span className="block">
                      Asked <OperatorTime value={request.createdAt} /> ·{" "}
                      {request.items.filter((item) => item.completedAt).length}{" "}
                      of {plural(request.items.length, "booking")} cancelled
                    </span>
                    {request.items
                      .filter((item) => item.lastError)
                      .map((item) => (
                        <span key={item.appointmentId} className="block">
                          {item.appointmentId}: {item.lastError} (tried{" "}
                          {plural(item.attempts, "time")}, we try again)
                        </span>
                      ))}
                  </>
                }
                meta={
                  <StatusBadge
                    label={request.completedAt ? "Done" : "Waiting"}
                    tone={request.completedAt ? "success" : "info"}
                  />
                }
              />
            ))}
          </PanelRows>
        ) : (
          !statusError && (
            <p className="px-4 pb-4 text-sm text-muted-foreground sm:px-5">
              None.
            </p>
          )
        )}
      </div>
      {asking && preview && (
        <ConfirmDialog
          open
          wide
          tone="destructive"
          onOpenChange={setAsking}
          title={`Cancel ${plural(preview.appointmentIds.length, "booking")}?`}
          description="It starts once the site is open again, and everyone gets a notice."
          requireReason={{}}
          requireTyped={preview.confirmation}
          confirmFor={preview.token}
          confirmLabel="Cancel and refund"
          warning="The whole booking goes, and everyone on it gets a full refund. Opening the site doesn’t undo it."
          onConfirm={({ reason, typed }) => cancelThem(reason ?? "", typed)}
        />
      )}
    </Panel>
  );
}
