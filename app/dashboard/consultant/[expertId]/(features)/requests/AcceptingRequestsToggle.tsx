"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TExpertProfile } from "types/expert";

import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

import { fetchExpertData } from "../../utils/fetchHelpers";
import { expertSettingsQueryKey } from "../settings/settings";
import { useSaveBookingRequestSettings } from "../settings/use-save-booking-request-settings";

/**
 * The pause switch on the working page. It saves the one flag through the
 * booking-settings PATCH, guarded by the value it showed, and shares the
 * settings query with the Booking mode page.
 */
export function AcceptingRequestsToggle({
  expertId,
}: Readonly<{ expertId: string }>) {
  const { data: expert } = useQuery({
    queryKey: expertSettingsQueryKey(expertId),
    queryFn: () => fetchExpertData(expertId),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
  const settingsHref = `/dashboard/consultant/${expertId}/settings/booking`;
  return (
    <div className="flex flex-wrap items-center gap-3">
      {expert && <ToggleSwitch expert={expert} />}
      <Link
        href={settingsHref}
        className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
      >
        Booking settings
      </Link>
    </div>
  );
}

function ToggleSwitch({ expert }: Readonly<{ expert: TExpertProfile }>) {
  const id = useId();
  const router = useRouter();
  const save = useSaveBookingRequestSettings(expert.id);

  // Optimistic while in flight; server truth otherwise (a failure reverts
  // and the hook toasts why).
  const checked = save.isPending
    ? (save.variables.set.isAcceptingRequests ?? true)
    : (expert.isAcceptingRequests ?? true);
  return (
    <div className="flex items-center gap-2">
      <Switch
        id={id}
        checked={checked}
        disabled={save.isPending}
        onCheckedChange={(next) =>
          save.mutate(
            {
              set: { isAcceptingRequests: next },
              expect: {
                isAcceptingRequests: expert.isAcceptingRequests ?? true,
              },
            },
            // The paused banner is server-rendered from the profile.
            { onSuccess: () => router.refresh() },
          )
        }
      />
      <Label htmlFor={id} className="text-sm font-medium">
        Taking new 1:1 bookings and trials
      </Label>
    </div>
  );
}
