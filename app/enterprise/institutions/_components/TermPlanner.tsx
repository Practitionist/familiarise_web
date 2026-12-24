"use client";

import { useState } from "react";

import { PickerTabs } from "@/components/marketing/PickerTabs";

const STAGES = [
  {
    name: "Before the season",
    batch: [
      "A one-to-one resume review",
      "A webinar on what a first round is like",
      "A class on the subjects that come up",
    ],
    cell: [
      "Invites the batch by email",
      "Assigns students to a program",
      "Decides which sessions are covered",
    ],
  },
  {
    name: "Drive season",
    batch: [
      "A practice interview before a company visit",
      "A short call about a role they’re unsure of",
    ],
    cell: [
      "Sees who has booked, with whom and when",
      "Adds students who haven’t joined yet",
    ],
  },
  {
    name: "Between rounds",
    batch: [
      "A call to go over what went wrong",
      "Practice for the next round, technical or HR",
    ],
    cell: [
      "Assigns more students to the program",
      "Points students to the help they can book",
    ],
  },
  {
    name: "After offers",
    batch: [
      "A talk before choosing between two offers",
      "A mentorship for the first months at work",
    ],
    cell: ["Looks back at what was booked", "Plans who to cover next term"],
  },
];

export function TermPlanner() {
  const [selected, setSelected] = useState(0);
  const stage = STAGES[selected];
  return (
    <div className="w-full min-w-0 max-w-[980px] rounded-[20px] bg-white p-[clamp(1.25rem,3vw,2.5rem)] text-zinc-950">
      <PickerTabs
        label="Stage of the term"
        options={STAGES.map((s) => s.name)}
        selected={selected}
        onSelect={setSelected}
        className="flex flex-wrap gap-2"
        optionClassName="rounded-full border-2 border-page-deep px-5 py-2.5 font-semibold"
        selectedClassName="bg-page-deep text-white"
      />
      <div aria-live="polite" className="mt-7 grid gap-8 md:grid-cols-2">
        {[
          { title: "A batch might book", items: stage.batch },
          { title: "The placement cell", items: stage.cell },
        ].map((column) => (
          <div key={column.title}>
            <h2 className="text-xl font-extrabold">{column.title}</h2>
            <ul className="mt-2">
              {column.items.map((item) => (
                <li key={item} className="border-b border-zinc-200 py-3.5">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}
