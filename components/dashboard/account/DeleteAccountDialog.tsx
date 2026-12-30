"use client";

import type { ReactNode } from "react";
import { z } from "zod";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { useToast } from "@/hooks/use-toast";
import { useSession } from "@/lib/auth-client";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import { signOutEverywhere } from "@/lib/auth/sign-out";

const deletionResultSchema = z.object({ message: z.string() });

/** The one self-service deletion, confirmed by typing the account's email; nothing until the session has loaded. */
export function DeleteAccountDialog({
  trigger,
  title,
  description,
}: Readonly<{ trigger: ReactNode; title: string; description: string }>) {
  const { data: session } = useSession();
  const { toast } = useToast();
  const user = session?.user;
  if (!user?.email) return null;

  return (
    <ConfirmDialog
      trigger={trigger}
      title={title}
      description={description}
      requireTyped={user.email}
      confirmLabel="Delete my account"
      tone="destructive"
      onConfirm={async () => {
        const res = await fetchWithReauth(`/api/user/${user.id}`, {
          method: "DELETE",
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(data.error || "We couldn't delete your account.");
        }
        const result = deletionResultSchema.safeParse(
          await res.json().catch(() => null),
        );
        toast({
          title: "Account deleted",
          description: result.data?.message,
        });
        // The account is gone, so home beats a sign-in page with a dead session.
        await signOutEverywhere("/");
      }}
    />
  );
}
