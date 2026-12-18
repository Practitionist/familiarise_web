import { useMemo } from "react";
import { useTimezone } from "@/hooks/useTimezone";
import { onboardingHoursZones } from "@/utils/schedule/onboarding-hours";

/**
 * The zones the wizard types and shows hours in, for the availability step and
 * the Review step alike. UTC stands in for a device zone that cannot be read.
 */
export function useOnboardingHoursZones(
  accountZone: string | null | undefined,
) {
  const { timezone: deviceZone, isLoading } = useTimezone();
  const zones = useMemo(
    () => onboardingHoursZones(accountZone, deviceZone ?? "UTC"),
    [accountZone, deviceZone],
  );
  return { zones, deviceZone, isLoading };
}
