import Link from "next/link";

import { FOCUS, TEXT_LINK } from "@/components/explore/details/styles";
import { ExpertFace } from "@/components/explore/ExpertMiniCard";
import { OpeningSoon } from "@/components/explore/OpeningSoon";
import { PANEL_BUTTON, PANEL_LINK } from "@/components/explore/WarmPanel";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import {
  offerLabel,
  type OrganisationListItem,
  type OrgRowPerson,
} from "@/lib/explore/organisation-types";
import { sessionLength } from "@/lib/explore/person-lines";
import { ORG_DIRECTORY_TYPE_LABEL } from "@/lib/labels/org-labels";
import { cn } from "@/utils/tailwind";

import { OrgLogo } from "./OrgLogo";

export function OrganisationsOpeningSoon() {
  return (
    <OpeningSoon text="Colleges and academies with their own experts will be listed here. Until then, you can talk to any expert on Familiarise yourself.">
      <Link href="/explore/experts" className={PANEL_BUTTON}>
        Find an expert
      </Link>
      <Link href="/enterprise/demo" className={PANEL_LINK}>
        Tell us about your college or team
      </Link>
    </OpeningSoon>
  );
}

function Person({ person }: Readonly<{ person: OrgRowPerson }>) {
  return (
    <Link
      href={`/explore/experts/${person.id}`}
      className={cn("group flex h-full items-start gap-3.5 py-3.5", FOCUS)}
    >
      <ExpertFace
        name={person.name}
        image={person.image}
        className="h-14 w-14 text-lg"
      />
      <span className="min-w-0 text-[0.9375rem] [@media(min-width:1700px)]:text-lg">
        <b className="block break-words text-base leading-snug group-hover:underline [@media(min-width:1700px)]:text-xl">
          {person.name}
        </b>
        <span className="block break-words text-zinc-600">{person.role}</span>
        {person.call && (
          <span className="mt-0.5 block">
            <b className="whitespace-nowrap">
              <BuyerPrice paise={person.call.pricePaise} />
            </b>{" "}
            <span className="whitespace-nowrap">
              for {sessionLength(person.call.durationInHours)}
            </span>
          </span>
        )}
      </span>
    </Link>
  );
}

const FACT =
  "grid grid-cols-[8.5rem_minmax(0,1fr)] gap-3 border-t border-zinc-200 py-2.5 [@media(min-width:1700px)]:grid-cols-[11.5rem_minmax(0,1fr)]";

function Row({ org }: Readonly<{ org: OrganisationListItem }>) {
  const headingId = `organisation-${org.id}`;
  const href = `/explore/enterprise/organisations/${org.slug}`;
  const manyPeople = org.peopleCount > 3;
  return (
    <li className="border-t-[1.5px] border-page-line">
      <article
        aria-labelledby={headingId}
        className="grid gap-x-[clamp(2rem,4vw,6rem)] gap-y-6 py-8 md:py-10 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] [@media(min-width:1700px)]:grid-cols-[minmax(0,4fr)_minmax(0,6fr)]"
      >
        <div className="min-w-0">
          <div className="flex items-start gap-4">
            <OrgLogo
              name={org.name}
              logo={org.logo}
              className="h-14 w-14 text-xl md:h-[4.5rem] md:w-[4.5rem] md:text-2xl"
            />
            <div className="min-w-0">
              <h2
                id={headingId}
                className="text-balance break-words font-headline text-[clamp(1.625rem,2.3vw,3rem)] font-extrabold leading-[1.05] tracking-[-0.035em]"
              >
                <Link
                  href={href}
                  className={cn(
                    "inline-flex min-h-11 items-center underline-offset-[6px] hover:underline",
                    FOCUS,
                  )}
                >
                  {org.name}
                </Link>
              </h2>
              {org.directoryType && (
                <p className="mt-1 text-zinc-600">
                  {ORG_DIRECTORY_TYPE_LABEL[org.directoryType]}
                </p>
              )}
            </div>
          </div>
          {org.description && (
            <p className="mt-4 line-clamp-3 max-w-[34em] text-lg leading-snug [@media(min-width:1700px)]:text-xl">
              {org.description}
            </p>
          )}
          <dl className="mt-4 text-[0.9375rem] [@media(min-width:1700px)]:text-lg">
            <div className={FACT}>
              <dt className="text-zinc-600">You can book</dt>
              <dd className="font-semibold">
                {org.offers.map(offerLabel).join(", ")}
              </dd>
            </div>
            {org.callFromPaise !== null && (
              <div className={FACT}>
                <dt className="text-zinc-600">A call costs from</dt>
                <dd className="font-semibold">
                  <BuyerPrice paise={org.callFromPaise} />
                </dd>
              </div>
            )}
          </dl>
        </div>
        <div className="min-w-0">
          {org.people.length > 0 && (
            <ul className="grid content-start gap-x-8 sm:grid-cols-2">
              {org.people.map((person, index) => (
                <li
                  key={person.id}
                  className={cn(
                    "border-t border-zinc-200",
                    index === 3 && "hidden sm:block",
                    org.people.length === 1 && "sm:col-span-2",
                  )}
                >
                  <Person person={person} />
                </li>
              ))}
            </ul>
          )}
          <p className="border-t border-zinc-200 pt-2">
            <Link
              href={href}
              className={TEXT_LINK}
              aria-label={
                manyPeople
                  ? `See all ${org.peopleCount} people from ${org.name}`
                  : `See their page: ${org.name}`
              }
            >
              {manyPeople
                ? `See all ${org.peopleCount} people`
                : "See their page"}
            </Link>
          </p>
        </div>
      </article>
    </li>
  );
}

export function OrganisationRows({
  items,
}: Readonly<{ items: readonly OrganisationListItem[] }>) {
  return (
    <ul>
      {items.map((org) => (
        <Row key={org.id} org={org} />
      ))}
    </ul>
  );
}
