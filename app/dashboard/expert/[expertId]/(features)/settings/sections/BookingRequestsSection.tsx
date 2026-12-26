"use client";

import { BookingMode } from "@prisma/client";
import type { Dispatch, SetStateAction } from "react";

import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  limitDraftFromInput,
  MAX_ACTIVE_PLAN_CLIENTS_RANGE,
} from "@/schemas/plan-clients";
import type { BookingRequestSettings } from "../settings";

/** The cap's accepted range; blank means no limit (#1703 D4). */
export const MAX_OPEN_REQUESTS_RANGE = { min: 1, max: 50 } as const;

/**
 * Blank clears the cap; a number is truncated and clamped into the range;
 * anything unparseable keeps the current cap (only blank may clear it).
 */
export function parseMaxOpenRequests(
  raw: string,
  current: number | null,
): number | null {
  if (raw.trim() === "") return null;
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return current;
  return Math.min(
    MAX_OPEN_REQUESTS_RANGE.max,
    Math.max(MAX_OPEN_REQUESTS_RANGE.min, n),
  );
}

/** "3 of 5 active plan clients", or "3 active plan clients" with no limit. */
export function planClientsLine(active: number, limit: number | null): string {
  const noun = (n: number) =>
    n === 1 ? "active plan client" : "active plan clients";
  return limit === null
    ? `${active} ${noun(active)}`
    : `${active} of ${limit} ${noun(limit)}`;
}

/** "6 open requests now", or "6 of 10 open requests now" against a limit. */
export function openRequestsLine(open: number, limit: number | null): string {
  const noun = open === 1 && limit === null ? "open request" : "open requests";
  return limit === null
    ? `${open} ${noun} now`
    : `${open} of ${limit} open requests now`;
}

/** The two switches of "How people book you"; each saves as it is turned. */
export function BookingSwitches({
  value,
  saving,
  onChange,
}: Readonly<{
  value: Pick<BookingRequestSettings, "bookingMode" | "isAcceptingRequests">;
  saving: boolean;
  onChange: (change: Partial<BookingRequestSettings>) => void;
}>) {
  return (
    <Panel title="How people book you">
      <PanelRows>
        <PanelRow
          className="flex-nowrap py-3"
          title={
            <Label htmlFor="accepting-requests">
              Taking new 1:1 bookings and trials
            </Label>
          }
          detail={
            <span id="accepting-requests-hint">
              Turn this off to pause new 1:1 bookings and trials (webinars and
              classes keep selling). Requests already open are not affected, and
              your profile stays visible.
            </span>
          }
          status={
            <Switch
              id="accepting-requests"
              aria-describedby="accepting-requests-hint"
              checked={value.isAcceptingRequests}
              disabled={saving}
              onCheckedChange={(isAcceptingRequests) =>
                onChange({ isAcceptingRequests })
              }
            />
          }
        />
        <PanelRow
          className="flex-nowrap py-3"
          title={
            <Label htmlFor="review-requests">Review each request first</Label>
          }
          detail={
            <span id="review-requests-hint">
              On: every time comes to you as a request. Nobody pays until you
              approve, and the pay link stays open for 24 hours. Off: learners
              pay for a free time and it is confirmed on the spot. A time
              someone else holds shows as taken, with &quot;Notify me&quot; for
              the learner.
            </span>
          }
          status={
            <Switch
              id="review-requests"
              aria-describedby="review-requests-hint"
              checked={value.bookingMode === BookingMode.REQUEST}
              disabled={saving}
              onCheckedChange={(on) =>
                onChange({
                  bookingMode: on ? BookingMode.REQUEST : BookingMode.INSTANT,
                })
              }
            />
          }
        />
      </PanelRows>
    </Panel>
  );
}

export type BookingLimits = Pick<
  BookingRequestSettings,
  "maxOpenRequests" | "maxActivePlanClients"
>;

interface BookingLimitsSectionProps {
  value: BookingLimits;
  onChange: Dispatch<SetStateAction<BookingLimits>>;
  /** Distinct buyers holding one of your plans now; null while it loads. */
  activePlanClients: number | null;
  /** Requests waiting on you now; null while it loads. */
  openRequests: number | null;
  /** Set when the count could not be read: retries the read. */
  onRetryOpenRequests?: () => void;
  /** The plan-client limit exactly as typed, and why it is refused (null when valid). */
  limitDraft: string | null;
  limitError: string | null;
  /** The limit the count line names: a valid typed value, else the saved one. */
  countLimit: number | null;
  onLimitDraftChange: (raw: string | null) => void;
}

/** The two limits with their current counts. Presentational: the form saves them. */
export function BookingLimitsSection({
  value,
  onChange,
  activePlanClients,
  openRequests,
  onRetryOpenRequests,
  limitDraft,
  limitError,
  countLimit,
  onLimitDraftChange,
}: Readonly<BookingLimitsSectionProps>) {
  return (
    <Panel title="Limits" padded>
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="max-open-requests">Limit open requests to</Label>
          <Input
            id="max-open-requests"
            type="number"
            inputMode="numeric"
            min={MAX_OPEN_REQUESTS_RANGE.min}
            max={MAX_OPEN_REQUESTS_RANGE.max}
            placeholder="No limit"
            className="max-w-[10rem]"
            value={value.maxOpenRequests ?? ""}
            onChange={(e) =>
              onChange((prev) => ({
                ...prev,
                maxOpenRequests: parseMaxOpenRequests(
                  e.target.value,
                  prev.maxOpenRequests,
                ),
              }))
            }
          />
          <p className="text-sm text-muted-foreground">
            Once this many requests are waiting on you, new ones are refused
            until you answer some. Leave blank for no limit.
          </p>
          {openRequests !== null && (
            <p className="text-sm font-medium" aria-live="polite">
              {openRequestsLine(openRequests, value.maxOpenRequests)}
            </p>
          )}
          {onRetryOpenRequests && (
            <p className="text-sm text-muted-foreground" role="status">
              Couldn&apos;t count your open requests.{" "}
              <button
                type="button"
                className="min-h-10 font-medium text-foreground underline underline-offset-4"
                onClick={onRetryOpenRequests}
              >
                Try again
              </button>
            </p>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="max-active-plan-clients">
            Limit mentorship plan clients to
          </Label>
          <Input
            id="max-active-plan-clients"
            type="number"
            inputMode="numeric"
            min={MAX_ACTIVE_PLAN_CLIENTS_RANGE.min}
            max={MAX_ACTIVE_PLAN_CLIENTS_RANGE.max}
            step={1}
            placeholder="No limit"
            className="max-w-[10rem]"
            value={limitDraft ?? ""}
            aria-invalid={limitError !== null}
            aria-describedby={
              limitError ? "max-active-plan-clients-error" : undefined
            }
            onChange={(e) => onLimitDraftChange(limitDraftFromInput(e.target))}
          />
          {limitError && (
            <p
              id="max-active-plan-clients-error"
              role="alert"
              className="text-sm text-destructive"
            >
              {limitError}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            Once this many people hold one of your plans, your plans show as
            fully booked and new buyers are refused before they pay. Current
            clients keep their plans. Leave blank for no limit.
          </p>
          {activePlanClients !== null && (
            <p className="text-sm font-medium" aria-live="polite">
              {planClientsLine(activePlanClients, countLimit)}
            </p>
          )}
        </div>
      </div>
    </Panel>
  );
}
