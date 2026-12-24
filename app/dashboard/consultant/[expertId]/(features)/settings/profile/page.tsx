"use client";

import { ExpertSettingsSectionPage } from "../ExpertSettingsLoader";
import { ProfileForm } from "./ProfileForm";

/** /settings/profile — the Profile section of the hub (#1785 L-2). */
export default function ProfileSettingsPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string }> }>) {
  return (
    <ExpertSettingsSectionPage params={params}>
      {(expert) => <ProfileForm expert={expert} />}
    </ExpertSettingsSectionPage>
  );
}
