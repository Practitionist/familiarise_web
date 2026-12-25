"use client";

import Link from "next/link";

import { DetailsPanel } from "@/components/explore/details/DetailsFrame";
import {
  OUTLINE,
  PRIMARY,
  TEXT_LINK,
} from "@/components/explore/details/styles";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { useSession } from "@/lib/auth-client";
import {
  canOpenMyProgram,
  myProgramPath,
} from "@/lib/explore/organisation-member";
import { cn } from "@/utils/tailwind";

const SIGN_IN = "/auth/signin";

/** The side panel. The page is cached for everyone, so who is looking is read here. */
export function BookPanel({
  organizationId,
  name,
  canSponsor,
  peopleCount,
  onlyPerson,
  callFromPaise,
}: Readonly<{
  organizationId: string;
  name: string;
  /** Only a sponsoring organisation has members with something of their own to see. */
  canSponsor: boolean;
  peopleCount: number;
  onlyPerson: { id: string; name: string } | null;
  callFromPaise: number | null;
}>) {
  const { data: session } = useSession();
  const membership = session?.user?.organizationMemberships?.find(
    (m) => m.organizationId === organizationId,
  );
  const member = membership !== undefined && canOpenMyProgram(membership);
  const invited = !session && canSponsor;
  // With nobody to choose, a signed-out visitor is most likely one of their own.
  const askToSignIn = invited && peopleCount === 0;

  let title = "Talk to someone here";
  if (peopleCount === 0) title = "Looking for someone to talk to?";
  if (askToSignIn) title = "Study or work here?";
  if (member) title = "You’re a member here";

  let note =
    "Each person sets their own price. You see the total before you pay.";
  if (peopleCount === 0) {
    note = "You can talk to any expert on Familiarise, one to one.";
  }
  if (askToSignIn) {
    note =
      "Ask them for an invitation. When you have one, sign in to see what they offer members.";
  }

  return (
    <DetailsPanel id="panel" label="Book">
      <h2 className="font-headline text-2xl font-extrabold leading-tight tracking-[-0.03em]">
        {title}
      </h2>
      {member ? (
        <p className="mt-2">My Program shows what {name} offers its members.</p>
      ) : (
        <>
          {callFromPaise !== null && (
            <p className="mt-3">
              <span className="block">A one-to-one call costs from</span>
              <b className="font-headline text-[2.75rem] font-extrabold leading-none tracking-[-0.04em]">
                <BuyerPrice paise={callFromPaise} />
              </b>
            </p>
          )}
          <p className="mt-2 text-zinc-700">{note}</p>
        </>
      )}
      <div className="mt-5 grid gap-2.5">
        {member && (
          <Link href={myProgramPath(organizationId)} className={PRIMARY}>
            Open My Program
          </Link>
        )}
        {onlyPerson && (
          <Link
            href={`/explore/experts/${onlyPerson.id}`}
            className={member ? OUTLINE : PRIMARY}
          >
            See {onlyPerson.name}’s profile
          </Link>
        )}
        {peopleCount > 1 && (
          <a href="#people" className={member ? OUTLINE : PRIMARY}>
            Choose from {peopleCount} people
          </a>
        )}
        {askToSignIn && (
          <Link href={SIGN_IN} className={PRIMARY}>
            Sign in
          </Link>
        )}
        {peopleCount === 0 && !member && !askToSignIn && (
          <Link href="/explore/experts" className={PRIMARY}>
            Find an expert
          </Link>
        )}
      </div>
      {invited && !askToSignIn && (
        <div className="mt-5 border-t-[1.5px] border-page-line pt-4">
          <p>
            <b className="block">Study or work here?</b>
            Sign in with the account they invited to see what they offer
            members.
          </p>
          <Link href={SIGN_IN} className={cn(TEXT_LINK, "flex w-fit")}>
            Sign in
          </Link>
        </div>
      )}
    </DetailsPanel>
  );
}
