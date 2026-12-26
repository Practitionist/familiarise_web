import { Loader2 } from "lucide-react";
import Image from "next/image";
import type { ReactNode } from "react";

import { RULE, TASK_TITLE, TaskColumn } from "@/components/marketing/Reading";
import { cn } from "@/utils/tailwind";

export interface Invitation {
  orgName: string;
  orgLogo: string | null;
  /** The role as words, for example "Learner". */
  invitedAs: string;
  expiresAt: string;
}

function OrgMark({
  name,
  logo,
}: Readonly<{ name: string; logo: string | null }>) {
  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word.charAt(0).toUpperCase())
    .join("");
  return (
    <div
      aria-hidden
      className="mb-7 grid h-16 w-16 place-items-center overflow-hidden rounded-2xl bg-page-soft font-headline text-2xl font-extrabold tracking-[-0.04em] text-page-deep"
    >
      {logo ? (
        <Image
          src={logo}
          alt=""
          width={64}
          height={64}
          className="h-full w-full object-cover"
        />
      ) : (
        initials
      )}
    </div>
  );
}

/** One invitation screen: a title, what it means, and what to do. */
export function Screen({
  invitation,
  title,
  lead,
  children,
}: Readonly<{
  invitation: Invitation | null;
  title: string;
  lead?: ReactNode;
  children?: ReactNode;
}>) {
  return (
    <TaskColumn>
      {invitation && (
        <OrgMark name={invitation.orgName} logo={invitation.orgLogo} />
      )}
      <h1 className={TASK_TITLE}>{title}</h1>
      {lead && <div className="mt-4 max-w-[34em] text-lg">{lead}</div>}
      {children}
    </TaskColumn>
  );
}

export function Waiting({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <p role="status" className="mt-8 flex items-center gap-3 font-semibold">
      <Loader2 aria-hidden className="h-5 w-5 animate-spin" />
      {children}
    </p>
  );
}

const lastDay = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  }).format(new Date(iso));

/** "You’d join as a learner. The invitation lasts until 26 January 2027." */
export function joinsAs({ invitedAs, expiresAt }: Invitation): string {
  const role = invitedAs.toLowerCase();
  const article = /^[aeiou]/.test(role) ? "an" : "a";
  return `You’d join as ${article} ${role}. The invitation lasts until ${lastDay(expiresAt)}.`;
}

const OWN_ACCOUNT = "Your own account";

/** What joining means, for the two sides of a session and for staff roles. */
function meaning(invitedAs: string): [string, string][] {
  if (invitedAs.endsWith("Learner")) {
    return [
      [
        "What you get",
        "You can book what your organisation pays for, from your own dashboard.",
      ],
      [
        "What they can see",
        "The sessions they pay for, and that you came to a class or a webinar. What you say in a session stays private.",
      ],
      [
        OWN_ACCOUNT,
        "It stays yours. You can still book and pay for anything yourself.",
      ],
    ];
  }
  if (invitedAs.endsWith("Expert")) {
    return [
      [
        "What you do there",
        "You give sessions for the organisation, as an expert on its team.",
      ],
      [
        "What they can see",
        "The sessions you give for them, and what those sessions earn.",
      ],
      [OWN_ACCOUNT, "It stays yours, with your own page and prices."],
    ];
  }
  return [[OWN_ACCOUNT, "It stays yours."]];
}

export function Meaning({ invitedAs }: Readonly<{ invitedAs: string }>) {
  return (
    <dl className="mt-8 border-b-[1.5px] border-page-line">
      {meaning(invitedAs).map(([term, text]) => (
        <div
          key={term}
          className={cn(
            RULE,
            "grid gap-x-6 gap-y-1 py-4 sm:grid-cols-[9.5rem_1fr]",
          )}
        >
          <dt className="font-bold">{term}</dt>
          <dd>{text}</dd>
        </div>
      ))}
    </dl>
  );
}
