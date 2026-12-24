"use client";

import { useState } from "react";

import { PickerTabs } from "@/components/marketing/PickerTabs";

const VIEWS = [
  {
    name: "What your team sees",
    rows: [
      ["Learning budget", "2 credits left"],
      ["Expert", "Chosen by you"],
      ["This session", "Covered by your company"],
      ["You pay", "₹0"],
    ],
  },
  {
    name: "What you see",
    rows: [
      ["Design team", "14 of 20 seats used"],
      ["Mentorship pool", "₹1,20,000 left"],
      ["Purchase order", "PO-0412, active"],
      ["Next invoice", "1 February"],
    ],
  },
];

export function TwoViews() {
  const [selected, setSelected] = useState(0);
  return (
    <div className="w-full max-w-[980px] rounded-[20px] bg-white p-[clamp(1.25rem,3vw,2.5rem)] text-zinc-950">
      <PickerTabs
        label="Whose view"
        options={VIEWS.map((view) => view.name)}
        selected={selected}
        onSelect={setSelected}
        className="flex flex-wrap gap-2"
        optionClassName="rounded-full border-2 border-page-deep px-5 py-2.5 font-semibold"
        selectedClassName="bg-page-deep text-white"
      />
      <dl aria-live="polite" className="mt-5">
        {VIEWS[selected].rows.map(([name, value]) => (
          <div
            key={name}
            className="flex justify-between gap-4 border-b border-zinc-200 py-[1.125rem] text-lg"
          >
            <dt>{name}</dt>
            <dd className="text-right font-bold">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
