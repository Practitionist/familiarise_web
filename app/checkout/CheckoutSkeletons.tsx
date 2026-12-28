import { Skeleton } from "@/components/ui/skeleton";
import { CheckoutSplit } from "@/app/checkout/components/CheckoutSplit";

/** The split checkout page while it loads. */
export function CheckoutPlanSkeleton() {
  return (
    <CheckoutSplit
      back={{ href: "/explore/experts", label: "Explore experts" }}
      aside={<Skeleton className="m-6 h-72 rounded-xl lg:m-0" />}
    >
      <div className="flex items-center gap-4">
        <Skeleton className="h-12 w-12 shrink-0 rounded-full" />
        <div className="space-y-2">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-4 w-28" />
        </div>
      </div>
      <div className="space-y-3">
        {Array.from({ length: 8 }).map((_, i) => (
          <Skeleton key={i} className="h-4 w-full" />
        ))}
      </div>
    </CheckoutSplit>
  );
}

/** The page after paying while the payment is read. */
export function CheckoutResultSkeleton() {
  return (
    <CheckoutSplit
      back={{ href: "/dashboard", label: "Your dashboard" }}
      aside={<Skeleton className="m-6 h-40 rounded-xl lg:m-0" />}
    >
      <div className="space-y-3">
        <Skeleton className="h-7 w-64" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-3/4" />
      </div>
    </CheckoutSplit>
  );
}
