"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { TExpertProfile } from "types/expert";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { useToast } from "@/hooks/use-toast";
import {
  BookingLimitsSection,
  BookingSwitches,
  type BookingLimits,
} from "../sections/BookingRequestsSection";
import {
  bookingRequestSettingsChange,
  getInitialBookingRequestSettings,
  type BookingRequestSettings,
} from "../settings";
import { useSaveBookingRequestSettings } from "../use-save-booking-request-settings";
import { useExpertDemand } from "../use-expert-demand";
import { usePlanClients } from "../use-plan-clients";
import {
  parsePlanClientLimitInput,
  shownPlanClientLimit,
} from "@/schemas/plan-clients";

/** The saved limit as the input shows it: blank for no limit. */
const limitText = (limit: number | null) =>
  limit === null ? "" : String(limit);

/**
 * The Booking mode page. The switches save as they are turned; the limits save
 * from the bar. Each save sends only what changed, with the value it replaces,
 * so it can never undo a change made in another tab (SETTINGS_CHANGED).
 */
export function BookingRequestsForm({
  expert,
}: Readonly<{ expert: TExpertProfile }>) {
  const save = useSaveBookingRequestSettings(expert.id);
  const flip = useSaveBookingRequestSettings(expert.id);
  const { toast } = useToast();
  const shown = getInitialBookingRequestSettings(expert);
  const { maxOpenRequests, maxActivePlanClients } = shown;
  const [limits, setLimits] = useState<BookingLimits>({
    maxOpenRequests,
    maxActivePlanClients,
  });
  // The limit as typed; it reaches `limits` only once the route's schema accepts it.
  const [limitDraft, setLimitDraft] = useState<string | null>(
    limitText(maxActivePlanClients),
  );
  const limitCheck = parsePlanClientLimitInput(limitDraft);
  const planClients = usePlanClients(expert.id);
  const demand = useExpertDemand(expert.id);
  // New saved limits replace the fields; turning a switch leaves a draft alone.
  useEffect(() => {
    setLimits({ maxOpenRequests, maxActivePlanClients });
    setLimitDraft(limitText(maxActivePlanClients));
  }, [maxOpenRequests, maxActivePlanClients]);

  const reset = () => {
    setLimits({ maxOpenRequests, maxActivePlanClients });
    setLimitDraft(limitText(maxActivePlanClients));
  };

  const onLimitDraftChange = (raw: string | null) => {
    setLimitDraft(raw);
    const checked = parsePlanClientLimitInput(raw);
    if (checked.ok) {
      setLimits((prev) => ({ ...prev, maxActivePlanClients: checked.value }));
    }
  };

  // A refused flip falls back to the saved value once the request ends.
  const switches: BookingRequestSettings = {
    ...shown,
    ...(flip.isPending ? flip.variables.set : {}),
  };

  const onFlip = (next: Partial<BookingRequestSettings>) => {
    const change = bookingRequestSettingsChange(shown, { ...shown, ...next });
    if (!change) return;
    flip.mutate(change, { onSuccess: () => toast({ title: "Saved" }) });
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const change = bookingRequestSettingsChange(shown, {
      ...shown,
      ...limits,
    });
    if (!limitCheck.ok || !change) return;
    save.mutate(change, {
      onSuccess: () => {
        toast({ title: "Booking settings saved" });
        void planClients.refetch();
      },
    });
  };

  const isDirty =
    !limitCheck.ok ||
    limits.maxOpenRequests !== maxOpenRequests ||
    limits.maxActivePlanClients !== maxActivePlanClients;

  return (
    <form
      onSubmit={onSubmit}
      className="space-y-6"
      aria-label="Booking mode form"
    >
      <BookingSwitches
        value={switches}
        saving={flip.isPending}
        onChange={onFlip}
      />
      <BookingLimitsSection
        value={limits}
        onChange={setLimits}
        activePlanClients={planClients.data?.activePlanClients ?? null}
        openRequests={demand.data?.openRequests ?? null}
        onRetryOpenRequests={
          demand.isError ? () => void demand.refetch() : undefined
        }
        limitDraft={limitDraft}
        limitError={limitCheck.ok ? null : limitCheck.error}
        countLimit={shownPlanClientLimit(limitDraft, maxActivePlanClients)}
        onLimitDraftChange={onLimitDraftChange}
      />
      <SettingsSaveBar
        isSaving={save.isPending}
        isDirty={isDirty}
        onReset={reset}
        saveBlockedReason={limitCheck.ok ? null : limitCheck.error}
        guardLeave
      />
    </form>
  );
}
