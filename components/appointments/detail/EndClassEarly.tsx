"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { invalidateAvailability } from "@/lib/scheduling/use-availability-window";
import { formatCurrencyAmount } from "@/utils/formatting";

import { postSessionAction } from "./ClassSessionControls";

const PreviewSchema = z.object({
  held: z.number(),
  sold: z.number(),
  refusal: z.string().nullable(),
  refundPaise: z.number().nullable(),
  seats: z.number(),
  supportSeats: z.number(),
  hasExtras: z.boolean(),
  strike: z.boolean(),
});

const learners = (count: number) =>
  count === 1 ? "1 learner" : `${count} learners`;

/** The host ends a running class before its last session, shown first what goes back and what it means. */
export function EndClassEarly({
  appointmentId,
  expertProfileId,
}: Readonly<{ appointmentId: string; expertProfileId: string | null }>) {
  const [open, setOpen] = useState(false);
  return (
    <section
      aria-label="End class early"
      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/80 bg-card p-5 sm:p-6"
    >
      <p className="text-sm text-muted-foreground">
        Can&apos;t teach the rest? End the class here. Your learners get back
        what they paid for the sessions that don&apos;t run.
      </p>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        End class early
      </Button>
      {open && (
        <EndClassDialog
          appointmentId={appointmentId}
          expertProfileId={expertProfileId}
          onClose={() => setOpen(false)}
        />
      )}
    </section>
  );
}

function EndClassDialog({
  appointmentId,
  expertProfileId,
  onClose,
}: Readonly<{
  appointmentId: string;
  expertProfileId: string | null;
  onClose: () => void;
}>) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const url = `/api/appointments/${appointmentId}/end-early`;
  const preview = useQuery({
    queryKey: ["class-end-early", appointmentId],
    queryFn: async () => {
      const response = await fetchWithIdentity(url);
      if (!response.ok) throw new Error("Couldn't work out what goes back.");
      return PreviewSchema.parse(await response.json());
    },
    // Money: never an older answer.
    gcTime: 0,
    staleTime: 0,
  });
  const end = useMutation({
    mutationFn: (expectedRefundPaise: number) =>
      postSessionAction(url, { expectedRefundPaise }),
    onSuccess: () => {
      toast({
        title: "Class ended",
        description: "Your learners have been told, and refunds have started.",
      });
      void queryClient.invalidateQueries({
        queryKey: ["appointment-detail", appointmentId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["extra-sessions", appointmentId],
      });
      void invalidateAvailability(queryClient, expertProfileId ?? undefined);
      onClose();
    },
    onError: (error: Error) => {
      toast({
        title: "Couldn't end the class",
        description: error.message,
        variant: "destructive",
      });
      // The figure or the class may have changed, so the dialog shows it again.
      void preview.refetch();
    },
  });
  const data = preview.isFetching ? undefined : preview.data;
  const refundPaise = data?.refundPaise ?? null;
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>End this class early?</DialogTitle>
          <DialogDescription>
            This can&apos;t be undone. The class reads Completed, and your
            learners keep its recordings and can review it.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3 text-sm">
          {preview.isFetching && (
            <p role="status">Working out what goes back…</p>
          )}
          {preview.isError && !preview.isFetching && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2"
            >
              <p>Couldn&apos;t work out what goes back.</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void preview.refetch()}
              >
                Try again
              </Button>
            </div>
          )}
          {data?.refusal && <p role="alert">{data.refusal}</p>}
          {data && refundPaise !== null && (
            <ul className="list-disc space-y-1 pl-5">
              <li>
                {data.held} of {data.sold} sessions ran. The others are
                cancelled{data.hasExtras && ", and so are its extra sessions"}.
              </li>
              <li>
                {data.seats > 0
                  ? `${formatCurrencyAmount(refundPaise, "INR")} goes back to ${learners(data.seats)}.`
                  : "No money goes back by itself."}
              </li>
              {data.supportSeats > 0 && (
                <li>
                  Our team works out the refund of {learners(data.supportSeats)}
                  .
                </li>
              )}
              <li>
                The sessions that ran are paid as usual.
                {data.strike &&
                  " Ending a class early counts once against your reliability."}
              </li>
            </ul>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Keep the class
          </Button>
          <Button
            variant="destructive"
            disabled={refundPaise === null || end.isPending}
            onClick={() => refundPaise !== null && end.mutate(refundPaise)}
          >
            End the class
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A completed class that ran fewer sessions than it sold says so, and where what was paid for the rest went. */
export function ClassEndedEarly({
  held,
  sold,
  paid,
}: Readonly<{ held: number; sold: number; paid: boolean }>) {
  if (held >= sold) return null;
  return (
    <p
      role="status"
      className="rounded-2xl border border-border/80 bg-card p-5 text-sm sm:p-6"
    >
      This class ended early: {held} of {sold} sessions ran.
      {paid &&
        " What you paid for the others comes back to you; your payment on this page shows it."}
    </p>
  );
}
