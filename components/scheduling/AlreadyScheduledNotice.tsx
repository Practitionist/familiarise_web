import { DashboardViewportFill } from "@/components/dashboard/DashboardViewportFill";
import { ALREADY_SCHEDULED_COPY } from "@/lib/scheduling/allocationMessages";

/**
 * What a page that places times shows for a booking whose session already has
 * a confirmed one: the learner holds that time, so only Reschedule moves it.
 */
export function AlreadyScheduledNotice({
  consultantId,
  appointmentId,
}: Readonly<{ consultantId: string; appointmentId: string }>) {
  return (
    <DashboardViewportFill className="gap-4">
      <div className="shrink-0 rounded-lg border border-border bg-card p-6">
        <h1 className="text-lg font-semibold">{ALREADY_SCHEDULED_COPY}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          <a
            className="underline"
            href={`/dashboard/consultant/${encodeURIComponent(consultantId)}/appointments/${encodeURIComponent(appointmentId)}/reschedule`}
          >
            Reschedule
          </a>
        </p>
      </div>
    </DashboardViewportFill>
  );
}
