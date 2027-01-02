"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Plus, Trash2 } from "lucide-react";

import { Choice } from "@/components/dashboard/form/fields";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import {
  SingleTimePicker,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";
import { useToast } from "@/hooks/use-toast";
import { createSubmissionKeys } from "@/lib/api/submission-key";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { byCodeUnit } from "@/lib/scheduling/code-unit-order";
import { formatDateTimeLabel } from "@/lib/time/display";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { zoneLabel } from "@/lib/time/viewer-zone";

const ATOM_MS = 30 * 60_000;

export interface AllocateOrgBookingDialogProps {
  orgId: string;
  appointmentId: string;
  planTitle: string;
  expertName?: string | null;
  learnerName?: string | null;
  /** The learner, so their own busy times read as taken. */
  learnerUserId?: string | null;
  /** The delivering expert, whose open hours the times come from. */
  expertProfileId: string;
  sessionMinutes: number;
  trigger?: React.ReactNode;
  onAllocated?: () => void;
}

export function AllocateOrgBookingDialog({
  orgId,
  appointmentId,
  planTitle,
  expertName,
  learnerName,
  learnerUserId,
  expertProfileId,
  sessionMinutes,
  trigger,
  onAllocated,
}: Readonly<AllocateOrgBookingDialogProps>) {
  const router = useRouter();
  const { toast } = useToast();
  const { zone } = useViewerZone();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"auto" | "manual">("auto");
  const [picked, setPicked] = useState<SingleTimeValue | null>(null);
  const [starts, setStarts] = useState<string[]>([]);
  const [overrideReason, setOverrideReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keyFor, setKeyFor] = useState(createSubmissionKeys);

  const reset = () => {
    setMode("auto");
    setPicked(null);
    setStarts([]);
    setOverrideReason("");
    setError(null);
  };

  const handleSubmit = async () => {
    setError(null);
    const trimmedReason = overrideReason.trim();
    if (trimmedReason.length < 5) {
      setError("Please enter an audit justification of at least 5 characters.");
      return;
    }

    let isoSlots: string[] | undefined;
    if (mode === "manual") {
      if (starts.length === 0) {
        setError("Add at least one time for manual allocation.");
        return;
      }
      // Manual allocation takes every 30-minute atom of each session.
      isoSlots = starts
        .flatMap((start) =>
          Array.from({ length: Math.ceil(sessionMinutes / 30) }, (_, i) =>
            new Date(Date.parse(start) + i * ATOM_MS).toISOString(),
          ),
        )
        .sort(byCodeUnit);
    }

    const payload = {
      isAuto: mode === "auto",
      slots: isoSlots,
      overrideReason: trimmedReason,
    };
    setSubmitting(true);
    try {
      const res = await fetch(
        `/api/organizations/${orgId}/appointments/${appointmentId}/allocate`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": keyFor(payload),
          },
          body: JSON.stringify(payload),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setError(
          errorMessageFromBody(
            body,
            "The time wasn’t set. Choose another one and try again.",
          ),
        );
        return;
      }
      toast({
        title: "Time set",
        description: `${planTitle} is scheduled.`,
      });
      setKeyFor(createSubmissionKeys);
      reset();
      setOpen(false);
      onAllocated?.();
      router.refresh();
    } catch {
      setError("The time wasn’t set. Check your connection and try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      {trigger ? (
        <button
          type="button"
          className="inline-flex appearance-none bg-transparent p-0 text-left"
          onClick={(e) => {
            e.stopPropagation();
            setOpen(true);
          }}
        >
          {trigger}
        </button>
      ) : (
        <Button
          variant="outline"
          className="min-h-10"
          onClick={(e) => {
            e.stopPropagation();
            setOpen(true);
          }}
        >
          Set a time
        </Button>
      )}

      <ResponsiveModal
        open={open}
        onOpenChange={(next) => {
          if (!next) reset();
          setOpen(next);
        }}
      >
        <ResponsiveModalContent
          className={mode === "manual" ? "sm:max-w-3xl" : "sm:max-w-md"}
        >
          <ResponsiveModalHeader>
            <ResponsiveModalTitle>
              Set a time{learnerName ? ` for ${learnerName}` : ""}
            </ResponsiveModalTitle>
          </ResponsiveModalHeader>

          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              {planTitle}
              {expertName ? ` with ${expertName}` : ""}, {sessionMinutes}{" "}
              minutes. The time is checked against the expert&apos;s
              availability.
            </p>

            <Choice
              legend="How to choose"
              hideLegend
              value={mode}
              onChange={setMode}
              options={[
                {
                  value: "auto",
                  title: "The expert’s next free time",
                  detail: "Picked from their calendar for you.",
                },
                { value: "manual", title: "Choose a time" },
              ]}
            />

            {mode === "manual" && (
              <div className="space-y-3">
                <Label>Session times</Label>
                <SingleTimePicker
                  expertId={expertProfileId}
                  learnerUserId={learnerUserId ?? undefined}
                  sessionMinutes={sessionMinutes}
                  zone={zone}
                  theme="light"
                  audience="buyer"
                  purpose="allocate"
                  value={picked}
                  onChange={setPicked}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!picked || starts.includes(picked.startsAt)}
                  onClick={() => {
                    if (!picked) return;
                    setStarts((prev) => [...prev, picked.startsAt]);
                    setPicked(null);
                  }}
                >
                  <Plus className="mr-1 h-3.5 w-3.5" /> Add this time
                </Button>
                {starts.length > 0 && (
                  <ul className="space-y-1">
                    {starts.map((start) => (
                      <li
                        key={start}
                        className="flex items-center justify-between gap-2 rounded-md border px-3 py-1.5 text-sm"
                      >
                        {formatDateTimeLabel(new Date(start), { zone })}{" "}
                        {zoneLabel(start, zone)}
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          aria-label={`Remove ${formatDateTimeLabel(new Date(start), { zone })}`}
                          onClick={() =>
                            setStarts((prev) => prev.filter((s) => s !== start))
                          }
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="allocate-override-reason">
                Why are you setting it?
              </Label>
              <Input
                id="allocate-override-reason"
                className="min-h-10"
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
              />
              <p className="text-[13px] text-muted-foreground">
                {expertName ?? "The expert"} sees this, and it&apos;s kept in
                the activity log.
              </p>
            </div>

            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>

          <ResponsiveModalFooter>
            <Button
              variant="outline"
              onClick={() => {
                reset();
                setOpen(false);
              }}
            >
              Cancel
            </Button>
            <Button onClick={handleSubmit} disabled={submitting}>
              {submitting ? (
                <>
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                  Setting…
                </>
              ) : (
                "Set this time"
              )}
            </Button>
          </ResponsiveModalFooter>
        </ResponsiveModalContent>
      </ResponsiveModal>
    </>
  );
}
