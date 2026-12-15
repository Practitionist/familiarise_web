"use client";

import { useQuery } from "@tanstack/react-query";

import {
  seatLeavePreviewQueryKey,
  seatLeavePreviewUrl,
} from "@/lib/appointments/seat-leave-requote";
import {
  SeatLeavePreviewSchema,
  type SeatLeavePreview,
} from "@/schemas/seat-leave";

/** What leaving the viewer's own seat pays back now, under the rule its DELETE runs. */
export function useSeatLeavePreview(
  appointmentId: string | null | undefined,
  opts: { enabled: boolean; exit?: boolean },
) {
  return useQuery<SeatLeavePreview>({
    queryKey: seatLeavePreviewQueryKey(appointmentId, opts.exit),
    queryFn: async () => {
      const response = await fetch(
        seatLeavePreviewUrl(appointmentId ?? "", opts.exit),
        { signal: AbortSignal.timeout(8_000) },
      );
      if (!response.ok) throw new Error("Could not estimate the refund");
      const parsed = SeatLeavePreviewSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error("Could not estimate the refund");
      return parsed.data;
    },
    enabled: opts.enabled && !!appointmentId,
    // The amount moves with the clock (the notice tiers), so never from cache.
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}
