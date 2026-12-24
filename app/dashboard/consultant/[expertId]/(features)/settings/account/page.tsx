import { AccountSettings } from "@/components/dashboard/account";
import { OwnerOnlySettingsNote } from "@/components/dashboard/OwnerOnlySettingsNote";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

/** Settings › Account — the same component as the learner's. */
export default async function ExpertAccountSettingsPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string }> }>) {
  const { expertId } = await params;
  const access = await requirePersonalProfileAccess("expert", expertId);
  // The account form is the signed-in viewer's own; an operator never sees theirs here.
  if (access.isInspecting) {
    return <OwnerOnlySettingsNote title="Account" owner="expert" />;
  }
  return (
    <AccountSettings
      returnHref={`/dashboard/consultant/${expertId}/settings/account`}
    />
  );
}
