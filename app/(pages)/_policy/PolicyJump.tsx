"use client";

import { useRouter } from "next/navigation";

import { FOCUS } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

import type { Policy } from "./policies";
import type { PolicySectionLink } from "./sections";

const SELECT = cn(
  "h-12 w-full rounded-xl border-[1.5px] border-zinc-500 bg-white px-3 text-base font-normal",
  FOCUS,
);

/** The side menus as two pickers, for screens too narrow for a sidebar. */
export function PolicyJump({
  current,
  policies,
  sections,
}: Readonly<{
  current: string;
  policies: readonly Policy[];
  sections: readonly PolicySectionLink[];
}>) {
  const router = useRouter();
  return (
    <div className="mt-7 grid gap-3 lg:hidden">
      <label className="grid gap-1.5 font-bold">
        <span>Policy</span>
        <select
          value={current}
          onChange={(event) => router.push(event.target.value)}
          className={SELECT}
        >
          {policies.map(({ href, label }) => (
            <option key={href} value={href}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {sections.length > 2 && (
        <label className="grid gap-1.5 font-bold">
          <span>Go to a section</span>
          <select
            value=""
            onChange={(event) => {
              window.location.hash = event.target.value;
            }}
            className={SELECT}
          >
            <option value="">{sections.length} sections</option>
            {sections.map(({ id, title }) => (
              <option key={id} value={id}>
                {title}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
