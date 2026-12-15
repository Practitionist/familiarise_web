import {
  HydrationBoundary,
  QueryClient,
  dehydrate,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import { getStaffAppointments } from "@/lib/data/staff-appointments";
import {
  DEFAULT_STAFF_APPOINTMENTS_ARGS,
  staffAppointmentsKey,
} from "@/lib/data/staff-appointments-schema";
import type { Scope } from "@/lib/api/scope/parse";
import { OPERATOR_ZONE } from "@/lib/time/operator-zone";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";

/**
 * `scope` is passed in rather than defaulted so each operator tree states what
 * it is looking at. Both callers pass `{ kind: "all" }`: the platform-wide
 * triage view these pages exist for.
 */
export async function OperatorAppointmentsPage({
  scope,
  children,
}: {
  scope: Scope;
  /** The tree's client view: `OperatorAppointmentsClient`. */
  children: ReactNode;
}) {
  const queryClient = new QueryClient();

  // The default view (Upcoming, page 1, no filters) is read on the server
  // under the client's own key, so the list hydrates without a second fetch.
  // A filtered or paged view is fetched by the client. allSettled, so a failed
  // read degrades to that client fetch rather than failing the page.
  await Promise.allSettled([
    queryClient.prefetchQuery({
      queryKey: staffAppointmentsKey(DEFAULT_STAFF_APPOINTMENTS_ARGS),
      queryFn: () =>
        getStaffAppointments({
          page: DEFAULT_STAFF_APPOINTMENTS_ARGS.page,
          tab: DEFAULT_STAFF_APPOINTMENTS_ARGS.tab,
          scope,
        }),
    }),
  ]);

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      {/* Operators read bookings in India time, whatever their profile zone. */}
      <DisplayZoneProvider zone={OPERATOR_ZONE}>{children}</DisplayZoneProvider>
    </HydrationBoundary>
  );
}
