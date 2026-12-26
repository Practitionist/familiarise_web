import { Skeleton } from "@/components/ui/skeleton";
import { OnboardingShell } from "@/components/onboarding/OnboardingShell";

/** The onboarding page's shape while it loads. */
export function OnboardingWizardSkeleton() {
  return (
    <OnboardingShell actions={<Skeleton className="h-6 w-20" />}>
      <div className="grid items-start gap-6 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-10 xl:grid-cols-[20rem_minmax(0,1fr)] xl:gap-14">
        <div className="space-y-3">
          <Skeleton className="h-6 w-48" />
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="hidden h-12 rounded-xl lg:block" />
          ))}
        </div>
        <div className="space-y-5">
          <Skeleton className="h-10 w-64" />
          <Skeleton className="h-40 rounded-2xl" />
          <Skeleton className="h-64 rounded-2xl" />
        </div>
      </div>
    </OnboardingShell>
  );
}
