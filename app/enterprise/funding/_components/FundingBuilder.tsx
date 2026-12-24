"use client";

import { useState } from "react";

import { PickerTabs } from "@/components/marketing/PickerTabs";

const SHARED = [
  { name: "Seats", start: "Everyone on your team gets a seat" },
  { name: "Credit pool", start: "Your team shares a pool" },
];

const PAID = [
  { name: "Wallet", clause: ", paid from a wallet, and " },
  { name: "Monthly invoice", clause: ", billed on a monthly invoice, and " },
  { name: "Licence", clause: ", paid up front with a licence, and " },
  {
    name: "People pay, you track",
    clause: ". People pay for themselves while you track it, and ",
  },
];

const LIMIT = [
  {
    name: "Stop bookings",
    end: (limit: string) => `bookings stop when ${limit} runs out.`,
  },
  {
    name: "Company pays the extra",
    end: (limit: string) => `the company pays anything beyond ${limit}.`,
  },
  {
    name: "Person pays the extra",
    end: (limit: string) => `each person pays anything beyond ${limit}.`,
  },
];

export function FundingBuilder() {
  const [shared, setShared] = useState(1);
  const [paid, setPaid] = useState(0);
  const [limit, setLimit] = useState(0);

  const groups = [
    {
      label: "How it’s shared",
      options: SHARED,
      value: shared,
      set: setShared,
    },
    { label: "How it’s paid", options: PAID, value: paid, set: setPaid },
    { label: "At the limit", options: LIMIT, value: limit, set: setLimit },
  ];
  // Seats run out one person at a time; a pool runs out for everyone.
  let allowance = limit === 0 ? "it" : "the pool";
  if (shared === 0) allowance = "a seat’s allowance";
  else if (paid === 3) allowance = "the allowance";

  return (
    <div className="w-full min-w-0 max-w-[980px] rounded-[20px] bg-white p-[clamp(1.25rem,3vw,2.5rem)] text-zinc-950">
      <div className="grid gap-6">
        {groups.map((group) => (
          <div key={group.label}>
            <p aria-hidden className="mb-2.5 font-bold">
              {group.label}
            </p>
            <PickerTabs
              label={group.label}
              options={group.options.map((o) => o.name)}
              selected={group.value}
              onSelect={group.set}
              className="flex flex-wrap gap-2"
              optionClassName="rounded-full border-2 border-page-deep px-5 py-2.5 font-semibold"
              selectedClassName="bg-page-deep text-white"
            />
          </div>
        ))}
      </div>
      <p
        aria-live="polite"
        className="mt-7 rounded-[14px] bg-page-soft p-5 font-headline text-[clamp(1.5rem,3vw,2.25rem)] font-extrabold leading-tight tracking-[-0.03em] text-page-deep"
      >
        {SHARED[shared].start}
        {PAID[paid].clause}
        {LIMIT[limit].end(allowance)}
      </p>
    </div>
  );
}
