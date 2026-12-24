"use client";

import { useState } from "react";

import { PickerTabs } from "@/components/marketing/PickerTabs";
import { cn } from "@/utils/tailwind";

const ROLES = ["Member", "Manager", "Owner", "Expert"] as const;
type Role = (typeof ROLES)[number];

interface Cell {
  allowed: boolean;
  note: string;
}

const operators = (cell: Cell) => ({ Manager: cell, Owner: cell });

// A role is left out of an item where the product gives no settled answer.
const ITEMS: { name: string; cells: Partial<Record<Role, Cell>> }[] = [
  {
    name: "That it was booked, and with whom",
    cells: {
      Member: { allowed: true, note: "It’s their own booking." },
      ...operators({
        allowed: true,
        note: "With the time and the booking’s status.",
      }),
      Expert: { allowed: true, note: "They see who booked them, and when." },
    },
  },
  {
    name: "Whether they attended",
    cells: {
      Expert: { allowed: true, note: "For the sessions they host." },
    },
  },
  {
    name: "What was said in chat",
    cells: {
      Member: { allowed: true, note: "The chat is with their expert." },
      ...operators({ allowed: false, note: "Messages aren’t opened to them." }),
      Expert: { allowed: true, note: "The chat is with the person booked." },
    },
  },
  {
    name: "Files shared for the session",
    cells: {
      Member: { allowed: true, note: "They can open them." },
      ...operators({
        allowed: false,
        note: "They see how many there are, not the files.",
      }),
      Expert: { allowed: true, note: "They can open them." },
    },
  },
  {
    name: "Recordings",
    cells: {
      Member: { allowed: true, note: "Only if both agreed to record." },
      ...operators({
        allowed: false,
        note: "They see that one exists and its length, but can’t play it.",
      }),
      Expert: { allowed: true, note: "Only if both agreed to record." },
    },
  },
];

const PICKER = {
  className: "mt-2.5 flex flex-wrap gap-2",
  optionClassName:
    "rounded-full border-2 border-page-deep px-4 py-2 font-semibold",
  selectedClassName: "bg-page-deep text-white",
};

export function WhoSees() {
  const [picked, setPicked] = useState<{ by: "role" | "item"; index: number }>({
    by: "role",
    index: 1,
  });

  const rows =
    picked.by === "role"
      ? ITEMS.flatMap((item) => {
          const cell = item.cells[ROLES[picked.index]];
          return cell ? [{ label: item.name, cell }] : [];
        })
      : ROLES.flatMap((role) => {
          const cell = ITEMS[picked.index].cells[role];
          return cell ? [{ label: role, cell }] : [];
        });
  const heading =
    picked.by === "role" ? ROLES[picked.index] : ITEMS[picked.index].name;

  return (
    <div className="w-full min-w-0 max-w-[980px] rounded-[20px] bg-white p-[clamp(1.25rem,3vw,2.5rem)] text-zinc-950">
      <h2 className="text-2xl font-extrabold">Who can see what</h2>
      <p className="mt-5 font-bold">Pick a person</p>
      <PickerTabs
        {...PICKER}
        label="Pick a person"
        options={[...ROLES]}
        selected={picked.by === "role" ? picked.index : -1}
        onSelect={(index) => setPicked({ by: "role", index })}
      />
      <p className="mt-5 font-bold">Or pick a thing</p>
      <PickerTabs
        {...PICKER}
        label="Or pick a thing"
        options={ITEMS.map((item) => item.name)}
        selected={picked.by === "item" ? picked.index : -1}
        onSelect={(index) => setPicked({ by: "item", index })}
      />
      <div aria-live="polite" className="mt-7">
        <h3 className="text-xl font-extrabold text-page-deep">{heading}</h3>
        <dl className="mt-2">
          {rows.map(({ label, cell }) => (
            <div
              key={label}
              className="flex items-start justify-between gap-4 border-b border-zinc-200 py-3.5"
            >
              <dt>
                <span className="font-semibold">{label}</span>
                <span className="block text-zinc-600">{cell.note}</span>
              </dt>
              <dd
                className={cn(
                  "w-14 flex-none rounded-full border-2 border-page-deep py-1 text-center font-bold",
                  cell.allowed ? "bg-page-deep text-white" : "text-page-deep",
                )}
              >
                {cell.allowed ? "Yes" : "No"}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
