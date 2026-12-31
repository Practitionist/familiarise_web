import type { Metadata } from "next";

import { SocialProvidersProvider } from "@/components/auth/social-providers-context";
import { hanken } from "@/components/marketing/font";
import { configuredSocialProviderIds } from "@/lib/auth/social-providers";
import { cn } from "@/utils/tailwind";

export const metadata: Metadata = {
  title: { template: "%s | Familiarise", default: "Sign in | Familiarise" },
  robots: { index: false, follow: false },
};

export default function AuthLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <SocialProvidersProvider providers={configuredSocialProviderIds()}>
      <div
        className={cn(hanken.variable, "min-h-screen bg-white text-zinc-950")}
      >
        {children}
      </div>
    </SocialProvidersProvider>
  );
}
