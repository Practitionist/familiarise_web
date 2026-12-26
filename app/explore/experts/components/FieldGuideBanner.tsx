import Link from "next/link";

import { domainPath } from "@/lib/explore/domain-slug";

/** Shown while the directory is filtered to one field, pointing to that field's category page. */
export function FieldGuideBanner({
  fieldName,
}: Readonly<{ fieldName: string }>) {
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 rounded-[20px] bg-page-deep px-6 py-5 text-white">
      <div>
        <h3 className="font-headline text-2xl font-extrabold tracking-[-0.03em] md:text-3xl">
          The {fieldName} guide
        </h3>
        <p>Popular topics, top people and nearby fields.</p>
      </div>
      <Link
        href={domainPath(fieldName)}
        className="inline-flex min-h-11 items-center font-bold underline underline-offset-[5px] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-white"
      >
        Open the guide
      </Link>
    </div>
  );
}
