import Image from "next/image";
import Link from "next/link";

import { WRAP } from "@/components/marketing/Section";
import { domainPath } from "@/lib/explore/domain-slug";
import { cn } from "@/utils/tailwind";

import {
  FIELD_GROUPS,
  GOAL_LINKS,
  fieldDetail,
  type FieldGroup,
} from "./fields";
import { Arrow, FOCUS, FOCUS_LIGHT, PAD, SectionHead, SILVER_DARK } from "./ui";

/** Columns on a five-column grid from tablet up; every row comes out full. */
const TABLET_SPANS: Record<number, string[]> = {
  1: ["md:col-span-5"],
  2: ["md:col-span-3", "md:col-span-2"],
  3: ["md:col-span-3", "md:col-span-2", "md:col-span-5"],
  4: ["md:col-span-3", "md:col-span-2", "md:col-span-2", "md:col-span-3"],
  5: [
    "md:col-span-3",
    "md:col-span-2",
    "md:col-span-2",
    "md:col-span-3",
    "md:col-span-5",
  ],
};

/** The wide screen's own grid, where the first tile stands two rows tall from four tiles up. */
const WIDE_GRID: Record<number, string> = {
  1: "[@media(min-width:1200px)]:grid-cols-1",
  2: "[@media(min-width:1200px)]:grid-cols-[5fr_4fr]",
  3: "[@media(min-width:1200px)]:grid-cols-[5fr_4fr_3fr]",
  4: "[@media(min-width:1200px)]:grid-cols-[5fr_4fr_3fr]",
  5: "[@media(min-width:1200px)]:grid-cols-[5fr_4fr_3fr]",
};

const at = (area: string) => `[@media(min-width:1200px)]:${area}`;
const ONE = at("col-span-1");
const WIDE_PLACES: Record<number, string[]> = {
  1: [ONE],
  2: [ONE, ONE],
  3: [ONE, ONE, ONE],
  4: [
    "[@media(min-width:1200px)]:[grid-area:1/1/3/2]",
    "[@media(min-width:1200px)]:[grid-area:1/2]",
    "[@media(min-width:1200px)]:[grid-area:1/3]",
    "[@media(min-width:1200px)]:[grid-area:2/2/3/4]",
  ],
  5: [
    "[@media(min-width:1200px)]:[grid-area:1/1/3/2]",
    "[@media(min-width:1200px)]:[grid-area:1/2]",
    "[@media(min-width:1200px)]:[grid-area:1/3]",
    "[@media(min-width:1200px)]:[grid-area:2/3]",
    "[@media(min-width:1200px)]:[grid-area:2/2]",
  ],
};

type Domain = { name: string; count: number };

function expertCount(count: number): string {
  return count === 1 ? "1 expert" : `${count} experts`;
}

function GroupTile({
  group,
  domains,
  className,
}: Readonly<{ group: FieldGroup; domains: Domain[]; className: string }>) {
  const topics = domains.flatMap(({ name }) =>
    (fieldDetail(name)?.topics ?? [])
      .slice(0, domains.length > 1 ? 2 : 4)
      .map((topic) => ({ name, topic })),
  );
  return (
    <article
      className={cn(
        "group relative isolate flex overflow-hidden rounded-[22px] bg-zinc-900 text-white md:min-h-[clamp(420px,29vw,720px)] md:rounded-[28px] [@media(min-width:1200px)]:min-h-[clamp(340px,21vw,540px)]",
        className,
      )}
    >
      <Image
        src={group.photo.src}
        alt=""
        fill
        sizes="(min-width: 1200px) 42vw, (min-width: 768px) 60vw, 100vw"
        className="-z-20 object-cover motion-safe:transition-transform motion-safe:duration-1000 motion-safe:group-hover:scale-[1.07]"
      />
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10 bg-gradient-to-b from-black/90 via-black/65 to-black/75"
      />
      <div className="flex w-full flex-col justify-between gap-4 p-[clamp(1.5rem,2.6vw,2.375rem)]">
        <div>
          <h3 className="font-headline text-[clamp(1.875rem,2.8vw,4.375rem)] font-extrabold leading-[1.05] tracking-[-0.04em]">
            {group.title}
          </h3>
          <p className="mt-3 max-w-[22em] text-[clamp(1rem,1vw,1.4375rem)] text-[#e8e8ec]">
            {group.benefit}
          </p>
        </div>
        <div>
          <div className="flex flex-wrap gap-x-6">
            {domains.map(({ name, count }) => (
              <Link
                key={name}
                href={domainPath(name)}
                className={cn(
                  FOCUS_LIGHT,
                  "inline-flex min-h-11 items-center gap-1.5 text-[clamp(1.25rem,1.3vw,1.875rem)] font-bold underline underline-offset-[5px]",
                )}
              >
                {expertCount(count)}
                <span className={cn(domains.length === 1 && "sr-only")}>
                  in {name}
                </span>
                <Arrow />
              </Link>
            ))}
          </div>
          <ul className="flex flex-wrap gap-x-5">
            {topics.map(({ name, topic }) => (
              <li key={topic}>
                <Link
                  href={`/explore/experts?search=${encodeURIComponent(topic)}`}
                  className={cn(
                    FOCUS_LIGHT,
                    "inline-flex min-h-11 items-center text-[clamp(0.9375rem,0.85vw,1.1875rem)] underline decoration-white/40 underline-offset-4 hover:decoration-white",
                  )}
                  aria-label={`${topic}, ${name}`}
                >
                  {topic}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </article>
  );
}

export function CategoriesSection({
  expertsByDomain,
}: Readonly<{
  /** Verified expert counts keyed by lowercased domain name. */
  expertsByDomain: Record<string, number>;
}>) {
  // A tile shows while any of its domains has verified experts, and lists only those domains.
  const groups = FIELD_GROUPS.map((group) => ({
    group,
    domains: group.domains
      .map((name) => ({
        name,
        count: expertsByDomain[name.toLowerCase()] ?? 0,
      }))
      .filter(({ count }) => count > 0),
  })).filter(({ domains }) => domains.length > 0);
  const tiles = groups.length;

  return (
    <section aria-labelledby="fields" className={PAD}>
      <SectionHead
        id="fields"
        title={
          tiles > 0 ? (
            <>
              Browse by <span className={SILVER_DARK}>expertise</span>
            </>
          ) : (
            <>
              Start from <span className={SILVER_DARK}>a goal</span>
            </>
          )
        }
      >
        <p>
          {tiles > 0
            ? "Pick your field and see who works in it. Each link opens its experts."
            : "Pick what you’re working towards and see who can help."}
        </p>
      </SectionHead>
      <div className={WRAP}>
        {tiles > 0 && (
          <div
            className={cn(
              "grid gap-3 md:grid-cols-5 md:gap-4",
              WIDE_GRID[tiles],
            )}
          >
            {groups.map(({ group, domains }, i) => (
              <GroupTile
                key={group.title}
                group={group}
                domains={domains}
                className={cn(TABLET_SPANS[tiles][i], WIDE_PLACES[tiles][i])}
              />
            ))}
          </div>
        )}
        <div
          className={cn(
            "grid items-start gap-5",
            tiles > 0 &&
              "mt-10 md:mt-[clamp(3.5rem,5vw,6rem)] lg:grid-cols-[1fr_4fr]",
          )}
        >
          {tiles > 0 && (
            <h3 className="text-[clamp(1.25rem,1.6vw,2.25rem)] font-bold">
              Or start from a goal
            </h3>
          )}
          <ul
            className={cn(
              "grid grid-cols-2 gap-x-4 md:gap-x-6",
              tiles > 0 && "md:grid-cols-4",
            )}
          >
            {GOAL_LINKS.map((goal) => (
              <li key={goal.label}>
                <Link
                  href={goal.href}
                  className={cn(
                    FOCUS,
                    "group block h-full border-t-[3px] border-[#17131a] py-3.5",
                  )}
                >
                  <b
                    className={cn(
                      "flex items-center justify-between gap-2 font-headline font-extrabold leading-tight tracking-[-0.03em] underline-offset-[5px] group-hover:underline",
                      tiles > 0
                        ? "text-[clamp(1.25rem,1.8vw,2.75rem)]"
                        : "text-[clamp(1.5rem,3.4vw,4.5rem)]",
                    )}
                  >
                    {goal.label}
                    <Arrow />
                  </b>
                  <span className="text-[clamp(0.9375rem,1vw,1.375rem)] text-zinc-600">
                    {goal.line}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
