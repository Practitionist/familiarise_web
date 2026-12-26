"use client";

/** Adding an offering: what it is and who gives it, then the form experts use. */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { Choice, SelectField } from "@/components/dashboard/form/fields";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import type { OrgExpert } from "../offerings-access";

type Kind = "webinar" | "class" | "product";

const KINDS: { value: Kind; title: string; detail: string }[] = [
  {
    value: "webinar",
    title: "A webinar",
    detail: "One live session for many people.",
  },
  {
    value: "class",
    title: "A class",
    detail: "Several live sessions with the same group.",
  },
  {
    value: "product",
    title: "A product",
    detail: "Files or videos people buy and keep.",
  },
];

/** "Harsh Vora is still being checked." for the experts who can't be chosen yet. */
function waiting(experts: OrgExpert[]): string {
  const names = experts.filter((e) => !e.checked).map((e) => e.name);
  if (names.length === 0) return "";
  if (names.length === 1) return ` ${names[0]} is still being checked.`;
  if (names.length > 3) return ` ${names.length} more are still being checked.`;
  return ` ${names.slice(0, -1).join(", ")} and ${names.at(-1)} are still being checked.`;
}

export function AddOffering({
  orgId,
  orgName,
  experts,
  sellsProducts,
}: Readonly<{
  orgId: string;
  orgName: string;
  experts: OrgExpert[];
  sellsProducts: boolean;
}>) {
  const router = useRouter();
  const ready = experts.filter((e) => e.checked);
  const [kind, setKind] = useState<Kind>("webinar");
  const [chosen, setExpert] = useState(
    ready.length === 1 ? (ready[0]?.id ?? "") : "",
  );
  // The list can change while this is open: only someone still on it counts.
  const expert = ready.some((e) => e.id === chosen) ? chosen : "";
  const base = `/dashboard/organization/${orgId}/catalog`;
  const next =
    kind === "product"
      ? `${base}/products/new`
      : `${base}/${kind}/new?expertId=${encodeURIComponent(expert)}`;
  const canGoOn = kind === "product" || expert !== "";

  return (
    <>
      <DashboardHeader
        title="Add an offering"
        description={`${orgName} owns it and earns from it.`}
        back={{ href: base, label: "Offerings" }}
      />
      <DashboardContent>
        <form
          className="space-y-6"
          onSubmit={(e) => {
            e.preventDefault();
            if (canGoOn) router.push(next);
          }}
        >
          <Panel title="What is it?" padded>
            <Choice
              legend="What is it?"
              hideLegend
              value={kind}
              onChange={setKind}
              options={KINDS.filter(
                (k) => k.value !== "product" || sellsProducts,
              )}
            />
          </Panel>
          {kind !== "product" && (
            <Panel title="Who gives it?" padded>
              {ready.length > 0 ? (
                <SelectField
                  label="Expert"
                  placeholder="Choose an expert"
                  hint={`Only experts we’ve checked can be chosen.${waiting(experts)}`}
                  value={expert}
                  onChange={setExpert}
                  options={ready.map((e) => ({ value: e.id, label: e.name }))}
                />
              ) : (
                <EmptyState
                  title={
                    experts.length > 0
                      ? "We’re still checking your experts"
                      : "Invite an expert first"
                  }
                  description={
                    experts.length > 0
                      ? "You can add a webinar or class once one of them is checked."
                      : "A webinar or class is given by an expert at your organisation."
                  }
                />
              )}
            </Panel>
          )}
          <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
            <p className="min-w-0 flex-1 basis-60 text-sm text-muted-foreground">
              {kind === "product"
                ? "Next: title, price and files, on the form experts use."
                : "Next: title, price and times, on the form experts use."}
            </p>
            <div className="flex w-full gap-2 sm:w-auto">
              <Button
                asChild
                variant="outline"
                className="min-h-10 flex-1 sm:flex-none"
              >
                <Link href={base}>Cancel</Link>
              </Button>
              <Button
                type="submit"
                disabled={!canGoOn}
                className="min-h-10 flex-1 sm:flex-none"
              >
                Continue
              </Button>
            </div>
          </div>
        </form>
      </DashboardContent>
    </>
  );
}
