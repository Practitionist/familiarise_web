"use client";

import Link from "next/link";

import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { useCaseLink } from "@/hooks/usePaymentView";
import type { PersonLike } from "@/lib/backoffice/person";

/** A person in a money row, linked to their account page when the viewer may open it. */
export function PersonLink({
  person,
  basePath,
  canOpenUsers,
}: Readonly<{
  person: PersonLike | null | undefined;
  basePath: string;
  canOpenUsers: boolean;
}>) {
  const keepCase = useCaseLink();
  if (!canOpenUsers || !person?.id) return <PersonCell person={person} />;
  return (
    <Link
      href={keepCase(`${basePath}/users/${encodeURIComponent(person.id)}`)}
      className="block rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <PersonCell person={person} />
    </Link>
  );
}
