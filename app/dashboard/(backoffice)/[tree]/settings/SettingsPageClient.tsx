"use client";

import { Bell, KeyRound } from "lucide-react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import {
  AccountDetailsSection,
  PasswordSection,
  SessionsSection,
  ConnectedAccountsSection,
  ConsentSection,
} from "@/components/dashboard/account";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { TwoFactorSettings } from "@/components/auth/TwoFactorSettings";
import { NotificationPreferencesPanel } from "@/components/notifications/NotificationPreferencesPanel";

/** The operator's own account: details, sign-in security, notifications and consent. */
export default function StaffSettingsPage() {
  const { basePath } = useBackofficeCapability();

  return (
    <>
      <PageHeader title="Settings" />

      <DashboardContent>
        <div className="max-w-3xl space-y-6">
          {/* The console always shows India time, so it asks for no timezone. */}
          <AccountDetailsSection timezone={false} />

          <Card id="sign-in-security">
            <CardHeader>
              <div className="flex items-center gap-2">
                <KeyRound className="h-5 w-5 text-muted-foreground" />
                <div>
                  <CardTitle className="text-base">
                    Sign-in and security
                  </CardTitle>
                  <CardDescription>
                    Manage your password, connected OAuth accounts, active
                    sessions, and two-factor authentication
                  </CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-6">
              {/* The two-factor and passkey blocks are drawn for a dark surface, as on the setup page. */}
              <div className="rounded-lg bg-neutral-950 text-white">
                <TwoFactorSettings />
              </div>
              <PasswordSection />
              <ConnectedAccountsSection returnHref={`${basePath}/settings`} />
              <SessionsSection />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <Bell className="h-5 w-5 text-muted-foreground" />
                <div>
                  <CardTitle className="text-base">
                    Notification preferences
                  </CardTitle>
                  <CardDescription>
                    Choose how and when you receive operational alerts and
                    updates
                  </CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              <NotificationPreferencesPanel />
            </CardContent>
          </Card>

          <ConsentSection />
        </div>
      </DashboardContent>
    </>
  );
}
