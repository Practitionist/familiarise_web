import { SocialProvidersProvider } from "@/components/auth/social-providers-context";
import { hanken } from "@/components/marketing/font";
import { configuredSocialProviderIds } from "@/lib/auth/social-providers";
import { cn } from "@/utils/tailwind";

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
