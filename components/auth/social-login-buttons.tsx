"use client";

import { useState } from "react";

import { AUTH_OUTLINE } from "@/components/auth/auth-styles";
import { PROVIDER_ICONS } from "@/components/auth/auth-icons";
import { useConfiguredSocialProviders } from "@/components/auth/social-providers-context";
import { signIn } from "@/lib/auth-client";
import { AUTH_PROVIDERS, type AuthProviderId } from "@/lib/auth-providers";
import {
  humanizeAuthError,
  type AuthErrorCopy,
} from "@/lib/labels/auth-errors";
import { cn } from "@/utils/tailwind";

interface SocialLoginButtonsProps {
  callbackURL: string;
  newUserCallbackURL?: string;
  /** Where a refused OAuth callback lands with `?error=<code>`. */
  errorCallbackURL?: string;
  isLoading: boolean;
  /** The page shows the failure; null clears it when a new attempt starts. */
  onFailure: (failure: AuthErrorCopy | null) => void;
}

export function SocialLoginButtons({
  callbackURL,
  newUserCallbackURL,
  errorCallbackURL = "/auth/signin",
  isLoading,
  onFailure,
}: Readonly<SocialLoginButtonsProps>) {
  const configured = useConfiguredSocialProviders();
  // Success navigates the browser away, so only a failure clears this.
  const [pendingProvider, setPendingProvider] = useState<AuthProviderId | null>(
    null,
  );

  const providers = AUTH_PROVIDERS.filter(({ id }) => configured.includes(id));
  if (providers.length === 0) return null;

  const startSocialSignIn = async (id: AuthProviderId) => {
    setPendingProvider(id);
    onFailure(null);
    let failure: unknown = null;
    try {
      const { error } = await signIn.social({
        provider: id,
        callbackURL,
        newUserCallbackURL: newUserCallbackURL || "/form/onboarding",
        errorCallbackURL,
      });
      failure = error;
    } catch {
      failure = { status: 0 };
    }
    if (!failure) return;
    setPendingProvider(null);
    onFailure(humanizeAuthError("signin", failure));
  };

  return (
    <div className={cn("grid gap-3", providers.length > 1 && "grid-cols-2")}>
      {providers.map((provider) => {
        const Icon = PROVIDER_ICONS[provider.id];
        const pending = pendingProvider === provider.id;
        return (
          <button
            key={provider.id}
            type="button"
            className={cn(AUTH_OUTLINE, "px-3")}
            disabled={isLoading || pendingProvider !== null}
            aria-busy={pending || undefined}
            onClick={() => void startSocialSignIn(provider.id)}
          >
            {Icon && <Icon aria-hidden="true" className="h-5 w-5 shrink-0" />}
            {pending ? (
              `Opening ${provider.label}…`
            ) : (
              <span>
                <span className="sr-only">Continue with </span>
                {provider.label}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Separates the provider buttons from the email form below them. */
export function EmailDivider() {
  return (
    <div className="flex items-center gap-4">
      <span className="h-px flex-1 bg-zinc-300" />
      <span className="text-zinc-600">or use your email</span>
      <span className="h-px flex-1 bg-zinc-300" />
    </div>
  );
}
