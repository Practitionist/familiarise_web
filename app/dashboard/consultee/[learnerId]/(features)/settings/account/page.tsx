import { AccountSettings } from "@/components/dashboard/account";
import { OwnerOnlySettingsNote } from "@/components/dashboard/OwnerOnlySettingsNote";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

/** Settings › Account (#1527 §14) — the shared Account component. */
export default async function LearnerAccountSettingsPage({
  params,
}: Readonly<{ params: Promise<{ learnerId: string }> }>) {
  const { learnerId } = await params;
  const access = await requirePersonalProfileAccess("learner", learnerId);
  // The account form is the signed-in viewer's own; an operator never sees theirs here.
  if (access.isInspecting) {
    return <OwnerOnlySettingsNote title="Account" owner="learner" />;
  }
  return (
    <AccountSettings
      returnHref={`/dashboard/consultee/${learnerId}/settings/account`}
    />
  );
}
