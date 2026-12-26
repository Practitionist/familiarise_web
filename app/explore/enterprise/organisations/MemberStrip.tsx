"use client";

import Link from "next/link";

import { BUTTON, FOCUS_LIGHT } from "@/components/explore/details/styles";
import { WRAP } from "@/components/marketing/Section";
import { useSession } from "@/lib/auth-client";
import {
  canOpenMyProgram,
  myProgramPath,
} from "@/lib/explore/organisation-member";
import { cn } from "@/utils/tailwind";

import { OrgLogo } from "./OrgLogo";

/** Read in the browser, so the page itself stays cached for everyone. */
export function MemberStrip() {
  const { data: session } = useSession();
  const membership =
    session?.user?.organizationMemberships?.find(canOpenMyProgram);
  if (!membership) return null;
  return (
    <section
      aria-labelledby="your-organisation"
      className="bg-page-deep text-white"
    >
      <div
        className={cn(
          WRAP,
          "grid items-center gap-x-10 gap-y-4 py-6 md:grid-cols-[minmax(0,1fr)_auto]",
        )}
      >
        <div className="flex items-center gap-4">
          <OrgLogo
            name={membership.organizationName}
            logo={membership.organizationLogo}
            className="h-14 w-14 text-xl"
          />
          <div className="min-w-0">
            <h2
              id="your-organisation"
              className="break-words font-headline text-2xl font-extrabold leading-tight tracking-[-0.03em]"
            >
              You’re a member of {membership.organizationName}
            </h2>
            <p>My Program shows what it offers its members.</p>
          </div>
        </div>
        <Link
          href={myProgramPath(membership.organizationId)}
          className={cn(
            BUTTON,
            FOCUS_LIGHT,
            "border-white bg-white text-page-deep",
          )}
        >
          Open My Program
        </Link>
      </div>
    </section>
  );
}
