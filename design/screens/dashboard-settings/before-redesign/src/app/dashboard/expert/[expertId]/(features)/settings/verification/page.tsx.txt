"use client";

import { Card, CardContent } from "@/components/ui/card";
import { ExpertSettingsSectionPage } from "../ExpertSettingsLoader";
import { VerificationSection } from "../sections/VerificationSection";

/** /settings/verification — the hub section the REJECTED gate links to (#1785 L-2). */
export default function VerificationSettingsPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string }> }>) {
  return (
    <ExpertSettingsSectionPage params={params}>
      {(expert) => (
        <Card>
          <CardContent className="p-6">
            <VerificationSection expert={expert} />
          </CardContent>
        </Card>
      )}
    </ExpertSettingsSectionPage>
  );
}
