"use client";

import { Skeleton } from "@/components/ui/skeleton";

export function AppointmentsPageSkeleton() {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Skeleton className="h-10 w-full max-w-xl rounded-lg" />
        <Skeleton className="h-10 w-60 rounded-lg" />
      </div>
      <Skeleton className="h-9 w-full max-w-lg rounded-full" />
      <Skeleton className="h-9 w-full max-w-md rounded-lg" />
      <div className="space-y-2 pt-2">
        {[1, 2, 3, 4, 5, 6].map((i) => (
          <Skeleton key={i} className="h-[74px] w-full rounded-xl" />
        ))}
      </div>
      <div className="flex items-center justify-between">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-8 w-60" />
      </div>
    </div>
  );
}
