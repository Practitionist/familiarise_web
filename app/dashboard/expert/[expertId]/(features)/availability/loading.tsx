import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { AvailabilitySkeleton } from "./AvailabilitySkeleton";

export default function Loading() {
  return (
    <>
      <DashboardHeader
        title="Availability"
        subtitle="The hours people can book you for, in your schedule's time zone"
      />
      <DashboardContent>
        <AvailabilitySkeleton />
      </DashboardContent>
    </>
  );
}
