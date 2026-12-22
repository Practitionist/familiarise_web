import { useTimezone } from "@/hooks/useTimezone";
import { onboardingHoursZone } from "@/utils/schedule/onboarding-hours";

/**
 * The zone the wizard types and shows hours in, for the availability step and
 * the Review step alike. UTC stands in for a device zone that cannot be read.
 */
export function useOnboardingHoursZone(accountZone: string | null | undefined) {
  const { timezone: deviceZone, isLoading } = useTimezone();
  return {
    zone: onboardingHoursZone(accountZone, deviceZone ?? "UTC"),
    deviceZone,
    isLoading,
  };
}
