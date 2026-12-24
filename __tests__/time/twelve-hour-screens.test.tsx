/** Screens print a 12-hour clock: 19:30 reads "7:30 PM". */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { TimelineStrip } from "@/components/appointments/detail/TimelineStrip";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";

const ROOT = process.cwd();

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

it("a booking's timeline reads 7:30 PM, not 19:30", () => {
  render(
    <DisplayZoneProvider zone="Asia/Kolkata">
      <TimelineStrip
        events={[
          {
            key: "paid",
            label: "Paid",
            at: new Date("2026-12-05T14:00:00Z"),
            done: true,
          } as never,
        ]}
      />
    </DisplayZoneProvider>,
  );
  expect(screen.getByText(/Sat 5 Dec, 7:30 PM/)).toBeInTheDocument();
});

it("no screen, nor the money line it prints, formats a time with a 24-hour pattern", () => {
  // A day and a 24-hour time in one pattern is always something a person reads.
  const found = ["app", "components", "lib/dashboard"]
    .flatMap((dir) => sourceFiles(join(ROOT, dir)))
    .filter((file) => /"[^"]*MMM[^"]*HH:mm"/.test(readFileSync(file, "utf8")))
    .map((file) => relative(ROOT, file));
  expect(found).toEqual([]);
});
