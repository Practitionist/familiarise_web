import { TaskColumn } from "@/components/marketing/Reading";
import { PALETTES } from "@/components/marketing/palettes";
import { Shell } from "@/components/marketing/Shell";
import { Skeleton } from "@/components/ui/skeleton";

export function InviteSkeletonColumn() {
  return (
    <TaskColumn>
      <output aria-busy="true" className="block">
        <span className="sr-only">Loading the invitation</span>
        <Skeleton className="h-16 w-16 rounded-2xl" />
        <Skeleton className="mt-7 h-12 w-full" />
        <Skeleton className="mt-3 h-12 w-2/3" />
        <Skeleton className="mt-6 h-6 w-4/5" />
        <Skeleton className="mt-9 h-[3.25rem] w-44 rounded-[14px]" />
      </output>
    </TaskColumn>
  );
}

export function InviteAcceptSkeleton() {
  return (
    <Shell palette={PALETTES.pine}>
      <InviteSkeletonColumn />
    </Shell>
  );
}
