"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

import { LegalLink } from "@/components/compliance/LegalLink";
import {
  OUTLINE,
  PRIMARY,
  TEXT_LINK,
} from "@/components/explore/details/styles";
import { RULE, TaskActions } from "@/components/marketing/Reading";
import { PALETTES } from "@/components/marketing/palettes";
import { Shell } from "@/components/marketing/Shell";
import { useSession } from "@/lib/auth-client";
import { signOutEverywhere } from "@/lib/auth/sign-out";
import {
  PURPOSE_CODE_META,
  SIGNUP_PURPOSES,
} from "@/lib/compliance/purpose-codes";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import { invitationAcceptBody } from "@/schemas/organizations";
import { cn } from "@/utils/tailwind";

import { InviteSkeletonColumn } from "./InviteAcceptSkeleton";
import { NOT_WORKING, refusalFor, UNREACHABLE, type Refusal } from "./refusals";
import { joinsAs, Meaning, Screen, Waiting, type Invitation } from "./screens";

const PREVIEW = z.object({
  orgName: z.string(),
  orgLogo: z.string().nullable(),
  invitedAs: z.string(),
  expiresAt: z.string(),
});

const ORGANISATION = z.object({ id: z.string(), name: z.string() });

const ACCEPT_ANSWER = z.object({
  code: z.string().optional(),
  gateHref: z.string().optional(),
  organization: ORGANISATION.optional(),
  alreadyMember: z.boolean().optional(),
});

type Preview =
  | { phase: "loading" }
  | { phase: "valid"; invitation: Invitation }
  /** The preview's one answer for a link that can't be used. */
  | { phase: "closed" }
  | { phase: "unreachable" };

type Step =
  | { name: "ask" }
  | { name: "consent" }
  | { name: "accepting" }
  | { name: "joined"; organisation: z.infer<typeof ORGANISATION> }
  | {
      name: "refused";
      refusal: Refusal;
      organisation?: z.infer<typeof ORGANISATION>;
    };

const BUTTON_WIDTH = "w-full sm:w-auto";

/**
 * Public invitation page. It reads the invitation's preview for everyone, asks a
 * signed-in person before joining, and shows one screen per refusal. A link the
 * preview calls closed is sent to the accept route, which refuses it and tells
 * the invitee why. It lives outside the dashboards so no session is required.
 */
export default function InviteAcceptPage({
  params,
}: Readonly<{ params: Promise<{ token: string }> }>) {
  const { token } = use(params);
  const router = useRouter();
  const { data: session, isPending } = useSession();
  const user = session?.user;
  const here = `/organizations/invite/${token}`;
  const signInHref = `/auth/signin?callbackUrl=${encodeURIComponent(here)}`;

  const [preview, setPreview] = useState<Preview>({ phase: "loading" });
  const [step, setStep] = useState<Step>({ name: "ask" });

  useEffect(() => {
    let current = true;
    const read = async (): Promise<Preview> => {
      const res = await fetch(
        `/api/invitations/preview?token=${encodeURIComponent(token)}`,
      );
      if (res.status === 410 || res.status === 400) return { phase: "closed" };
      const parsed = PREVIEW.safeParse(await res.json());
      return res.ok && parsed.success
        ? { phase: "valid", invitation: parsed.data }
        : { phase: "unreachable" };
    };
    void read()
      .catch((): Preview => ({ phase: "unreachable" }))
      .then((next) => {
        if (current) setPreview(next);
      });
    return () => {
      current = false;
    };
  }, [token]);

  // A new account signs up and onboards before it returns, and the callbackUrl
  // is lost on that way; onboarding reads this key to come back here.
  useEffect(() => {
    if (!isPending && !user?.id) {
      try {
        localStorage.setItem("pendingOrgInviteToken", token);
      } catch {
        // No storage: the callbackUrl in the links is the fallback.
      }
    }
  }, [isPending, user, token]);

  const email = user?.email ?? "";
  const orgName = preview.phase === "valid" ? preview.invitation.orgName : null;

  const accept = useCallback(
    async (grantConsent: boolean) => {
      setStep({ name: "accepting" });
      let res: Response;
      try {
        res = await fetch("/api/organizations/invitations/accept", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(invitationAcceptBody(token, grantConsent)),
        });
      } catch {
        setStep({ name: "refused", refusal: UNREACHABLE });
        return;
      }
      const parsed = ACCEPT_ANSWER.safeParse(
        await res.json().catch(() => null),
      );
      const body = parsed.success ? parsed.data : {};
      // A new account completes the onboarding gate first, then returns here.
      if (body.code === "ONBOARDING_REQUIRED") {
        router.replace(
          safeSameOriginPath(body.gateHref) ??
            `/onboarding/gate?callbackUrl=${encodeURIComponent(here)}`,
        );
        return;
      }
      if (body.code === "CONSENT_REQUIRED") {
        setStep({ name: "consent" });
        return;
      }
      if (res.ok && body.organization && !body.alreadyMember) {
        setStep({ name: "joined", organisation: body.organization });
        return;
      }
      const refusal = refusalFor(
        res.ok ? 409 : res.status,
        res.ok ? "ALREADY_MEMBER" : body.code,
        { organisation: body.organization?.name ?? orgName, email },
      );
      setStep({ name: "refused", refusal, organisation: body.organization });
    },
    [token, router, here, orgName, email],
  );

  // A closed link can't join anyone, so asking the server why is safe. Once only.
  const askedWhy = useRef(false);
  useEffect(() => {
    if (preview.phase !== "closed" || !user?.id || askedWhy.current) return;
    askedWhy.current = true;
    void accept(false);
  }, [preview.phase, user, accept]);

  const invitation = preview.phase === "valid" ? preview.invitation : null;

  function refused(
    refusal: Refusal,
    organisation?: z.infer<typeof ORGANISATION>,
  ) {
    const primary = cn(PRIMARY, BUTTON_WIDTH);
    const action = {
      "open-organisation": organisation && (
        <Link
          href={`/dashboard/organization/${organisation.id}/home`}
          className={primary}
        >
          Open {organisation.name}
        </Link>
      ),
      dashboard: (
        <Link href="/dashboard" className={primary}>
          Open your dashboard
        </Link>
      ),
      "sign-in": (
        <Link href={signInHref} className={primary}>
          Sign in
        </Link>
      ),
      "switch-account": (
        <button
          type="button"
          onClick={() => void signOutEverywhere(signInHref)}
          className={primary}
        >
          Use another account
        </button>
      ),
      "verify-email": (
        <Link
          href={`/auth/verify-email?callbackUrl=${encodeURIComponent(here)}`}
          className={primary}
        >
          Confirm your email address
        </Link>
      ),
      "expert-setup": (
        // The wizard's add mode creates the expert profile on this account.
        <Link
          href={`/form/onboarding?add=EXPERT&callbackUrl=${encodeURIComponent(here)}`}
          className={primary}
        >
          Set up your expert profile
        </Link>
      ),
      retry: (
        <button
          type="button"
          onClick={() => window.location.reload()}
          className={primary}
        >
          Try again
        </button>
      ),
    }[refusal.action];
    return (
      <Screen
        invitation={invitation}
        title={refusal.title}
        lead={<p>{refusal.text}</p>}
      >
        <TaskActions>
          {action}
          {refusal.aside === "stay" && (
            <Link href="/dashboard" className={TEXT_LINK}>
              Stay on this account
            </Link>
          )}
          {refusal.aside === "contact" && (
            <Link href="/contactus" className={TEXT_LINK}>
              Contact us
            </Link>
          )}
        </TaskActions>
      </Screen>
    );
  }

  function content() {
    if (isPending || preview.phase === "loading") {
      return <InviteSkeletonColumn />;
    }
    if (step.name === "refused") {
      return refused(step.refusal, step.organisation);
    }
    if (step.name === "joined") {
      const { id, name } = step.organisation;
      return (
        <Screen
          invitation={invitation}
          title={`You’re in. Welcome to ${name}.`}
          lead={
            <p>
              Your organisation is now in your dashboard, next to your own
              account.
            </p>
          }
        >
          <TaskActions>
            <Link
              href={`/dashboard/organization/${id}/home`}
              className={cn(PRIMARY, BUTTON_WIDTH)}
            >
              Open {name}
            </Link>
          </TaskActions>
        </Screen>
      );
    }
    if (step.name === "consent") {
      return <ConsentScreen invitation={invitation} onAgree={accept} />;
    }
    if (step.name === "accepting") {
      return (
        <Screen
          invitation={invitation}
          title={invitation ? `Joining ${invitation.orgName}` : "One moment"}
        >
          <Waiting>This takes a moment.</Waiting>
        </Screen>
      );
    }
    if (preview.phase === "unreachable") return refused(UNREACHABLE);
    if (preview.phase === "closed") {
      // A signed-in visitor is being told why, above.
      return user?.id ? <InviteSkeletonColumn /> : refused(NOT_WORKING);
    }

    const { orgName: name, invitedAs } = preview.invitation;
    if (!user?.id) {
      return (
        <Screen
          invitation={preview.invitation}
          title={`${name} invited you to join`}
          lead={<p>{joinsAs(preview.invitation)}</p>}
        >
          <Meaning invitedAs={invitedAs} />
          <TaskActions>
            <Link href={signInHref} className={cn(PRIMARY, BUTTON_WIDTH)}>
              Sign in to join
            </Link>
            <Link
              href={`/auth/signup?callbackUrl=${encodeURIComponent(here)}`}
              className={cn(OUTLINE, BUTTON_WIDTH)}
            >
              Create an account
            </Link>
          </TaskActions>
          <p className="mt-5 text-zinc-600">
            Use the email address the invitation was sent to.
          </p>
        </Screen>
      );
    }
    return (
      <Screen
        invitation={preview.invitation}
        title={`Join ${name}?`}
        lead={<p>{joinsAs(preview.invitation)}</p>}
      >
        <Meaning invitedAs={invitedAs} />
        <p className="mt-6 text-zinc-600">You’re signed in as {email}.</p>
        <TaskActions>
          <button
            type="button"
            onClick={() => void accept(false)}
            className={cn(PRIMARY, BUTTON_WIDTH)}
          >
            Join {name}
          </button>
          <Link href="/dashboard" className={TEXT_LINK}>
            Not now
          </Link>
        </TaskActions>
      </Screen>
    );
  }

  return <Shell palette={PALETTES.pine}>{content()}</Shell>;
}

/**
 * The sign-up consent, shown to an invitee who has none (an account created by
 * SSO sign-in). Agreeing records it and joins in one step.
 */
function ConsentScreen({
  invitation,
  onAgree,
}: Readonly<{
  invitation: Invitation | null;
  onAgree: (grantConsent: boolean) => void;
}>) {
  return (
    <Screen
      invitation={invitation}
      title="One thing before you join"
      lead={
        <p>
          To join, we need your consent to use your information for these
          purposes. You can withdraw it at any time in Account › Data consent.
        </p>
      }
    >
      <ul className="mt-7 border-b-[1.5px] border-page-line">
        {SIGNUP_PURPOSES.map((code) => (
          <li key={code} className={cn(RULE, "py-4")}>
            <b>{PURPOSE_CODE_META[code].label}</b>
            <p className="mt-1">{PURPOSE_CODE_META[code].description}</p>
          </li>
        ))}
      </ul>
      <p className="mt-5">
        By clicking Agree and join, you agree to our{" "}
        <LegalLink href="/terms">Terms and Conditions</LegalLink> and{" "}
        <LegalLink href="/privacy">Privacy Policy</LegalLink>.
      </p>
      <TaskActions>
        <button
          type="button"
          onClick={() => onAgree(true)}
          className={cn(PRIMARY, BUTTON_WIDTH)}
        >
          Agree and join
        </button>
        <Link href="/dashboard" className={TEXT_LINK}>
          Not now
        </Link>
      </TaskActions>
    </Screen>
  );
}
