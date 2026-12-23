"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useMutation } from "@tanstack/react-query";
import { BellOff, BellRing } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { WAITLIST_RETURN_PARAM } from "@/lib/booking/interest/waitlist-return";
import { authHref } from "@/lib/navigation/auth-return";

/** Throws the server's sentence for a refused request so the toast can show it. */
export async function assertOk(res: Response): Promise<void> {
  if (res.ok) return;
  const body: unknown = await res.json().catch(() => null);
  const message =
    body && typeof body === "object" && "error" in body
      ? body.error
      : undefined;
  throw new Error(
    typeof message === "string" ? message : "Could not save that",
  );
}

export interface NotifyToggleButtonProps {
  signedIn: boolean;
  /** The viewer already asked; the button now offers the opposite. */
  active: boolean;
  /** Stops a second press while `active` (no way to leave from here). */
  lockWhenActive?: boolean;
  compact?: boolean;
  labels: { join: string; leave: string; signIn: string };
  /** The event whose list this is; the sign-in link comes back to it by this id. */
  eventId: string;
  /** What the toast says after a join; a leave always reads `leaveTitle`. */
  joinToast: { title: string; description: string };
  leaveTitle: string;
  /** Sends the join (active=false) or leave (active=true) request; throws on refusal. */
  request: (leaving: boolean) => Promise<void>;
  onDone: (leaving: boolean) => void;
}

/**
 * The presentational Notify toggle shared by the appointment waitlist and the
 * 1:1 slot backup interest: signed-out link, join/leave states, pending state
 * and toast. Each wrapper supplies its own request.
 */
export function NotifyToggleButton({
  signedIn,
  active,
  lockWhenActive = false,
  compact = false,
  labels,
  eventId,
  joinToast,
  leaveTitle,
  request,
  onDone,
}: Readonly<NotifyToggleButtonProps>) {
  const look = compact
    ? ({ size: "sm", className: undefined } as const)
    : ({ size: "default", className: "w-full" } as const);
  const { toast } = useToast();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const toggle = useMutation({
    mutationFn: () => request(active),
    onSuccess: () => {
      toast(active ? { title: leaveTitle } : joinToast);
      onDone(active);
    },
    onError: (error: Error) =>
      toast({
        title: "Not saved",
        description: error.message,
        variant: "destructive",
      }),
  });

  if (!signedIn) {
    const query = new URLSearchParams(searchParams?.toString());
    query.set(WAITLIST_RETURN_PARAM, eventId);
    const returnTo = `${pathname}?${query.toString()}`;
    return (
      <Button asChild variant="outline" {...look}>
        <Link href={authHref("signin", returnTo)}>
          <BellRing className="mr-1.5 h-4 w-4" />
          {labels.signIn}
        </Link>
      </Button>
    );
  }
  const button = (
    <Button
      variant="outline"
      {...look}
      disabled={toggle.isPending || (lockWhenActive && active)}
      onClick={() => toggle.mutate()}
    >
      {active && !lockWhenActive ? (
        <BellOff className="mr-1.5 h-4 w-4" />
      ) : (
        <BellRing className="mr-1.5 h-4 w-4" />
      )}
      {active ? labels.leave : labels.join}
    </Button>
  );
  // Back from sign-in: joining is still the learner's own press.
  if (active || searchParams?.get(WAITLIST_RETURN_PARAM) !== eventId) {
    return button;
  }
  return (
    <div className="space-y-2">
      <p role="status" className="text-sm font-medium text-foreground">
        You&apos;re signed in. Press the button to join this waitlist.
      </p>
      {button}
    </div>
  );
}
