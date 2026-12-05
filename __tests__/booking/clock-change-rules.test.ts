/**
 * @jest-environment node
 */

/**
 * Local wall times on a clock-change day: a skipped time moves forward by the
 * gap, a repeated time means its first occurrence, and every host reads the
 * same instant. Jest cannot change its own host zone, so the host check runs
 * the same probe in child processes with TZ set.
 */

import { execFileSync } from "node:child_process";
import { join } from "node:path";

const TSX = join(process.cwd(), "node_modules/.bin/tsx");
const HOSTS = ["UTC", "America/Los_Angeles", "Asia/Kolkata"] as const;

/** Every instant the rules below pin, computed in one process. */
const PROBE = `
  import { dayStartInstant } from "./lib/time/grid-zone";
  console.log(JSON.stringify({
    havanaDayStart: dayStartInstant(new Date(2026, 10, 1, 12), "America/Havana").toISOString(),
  }));
`;

const EXPECTED = {
  // Havana repeats 00:00–01:00 on Sun 1 Nov 2026; the day starts at the first midnight (CDT).
  havanaDayStart: "2026-11-01T04:00:00.000Z",
};

function probeOn(zone: string): unknown {
  return JSON.parse(
    execFileSync(TSX, ["-e", PROBE], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: zone },
      encoding: "utf8",
    }).trim(),
  );
}

it.each(HOSTS)("reads the same instants on a %s host", (zone) => {
  expect(probeOn(zone)).toEqual(EXPECTED);
}, 30_000);
