import type { BrowserContext, Page } from "@playwright/test";

import { signInAs } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import {
  INVOICE_ORGANISATION,
  INVOICE_OWNER,
  TOP_UP_ORGANISATION,
  TOP_UP_OWNER,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
test.afterAll(() => db.$disconnect());
test.use({ trace: "off" });

const VARIANT = process.env.REPRO_VARIANT ?? "now";
const ROUNDS = 8;
const TRIES = 20;

/** Runs in the page before anything else and writes down what touches the router. */
function record() {
  const log: string[] = [];
  const w = window as unknown as { __log: string[]; __state: () => string };
  w.__log = log;
  const say = (what: string) =>
    log.push(`${performance.now().toFixed(1)} ${what}`);
  for (const name of ["pushState", "replaceState"] as const) {
    let current = history[name];
    let wrapped = current;
    const wrap = (f: History["pushState"]): History["pushState"] =>
      function (this: History, data, unused, url) {
        const own = data?.__NA || data?._N ? "next" : "OUTSIDE";
        const stack =
          own === "OUTSIDE" ? (new Error().stack ?? "").split("\n").slice(2, 6).join(" <- ") : "";
        say(`${name} ${own} ${String(url)} ${stack}`);
        return f.call(history, data, unused, url);
      };
    wrapped = wrap(current);
    Object.defineProperty(history, name, {
      configurable: true,
      get: () => wrapped,
      set: (f) => {
        current = f;
        wrapped = wrap(current);
      },
    });
  }
  const realFetch = window.fetch;
  window.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input).replace(location.origin, "");
    say(`fetch > ${url.slice(0, 160)}`);
    try {
      const res = await realFetch(input, init);
      say(`fetch < ${res.status} ${url.slice(0, 160)}`);
      return res;
    } catch (error) {
      say(`fetch ! ${String(error)} ${url.slice(0, 160)}`);
      throw error;
    }
  };
  new PerformanceObserver((list) => {
    for (const e of list.getEntries() as PerformanceResourceTiming[]) {
      if (/tab=|\/chunks\//.test(e.name))
        log.push(
          `${e.startTime.toFixed(1)}-${e.responseEnd.toFixed(1)} resource ${e.name.replace(location.origin, "").slice(0, 130)}`,
        );
    }
  }).observe({ type: "resource", buffered: true });
  new PerformanceObserver((list) => {
    for (const e of list.getEntries())
      log.push(`${e.startTime.toFixed(1)} longtask ${e.duration}ms`);
  }).observe({ type: "longtask", buffered: true });
  window.addEventListener("click", (e) =>
    say(`click ${(e.target as Element).textContent?.slice(0, 30)} prevented=${e.defaultPrevented}`),
  );
  window.addEventListener("error", (e) => say(`error ${e.message}`));
  window.addEventListener("unhandledrejection", (e) => say(`rejection ${String(e.reason)}`));
  w.__state = () => {
    const key = Object.keys(document).find((k) => k.startsWith("__reactContainer$"));
    if (!key) return "no react root on document";
    const fiber = (document as unknown as Record<string, { stateNode: Record<string, unknown> }>)[key];
    const root = fiber.stateNode;
    return ["pendingLanes", "suspendedLanes", "pingedLanes", "expiredLanes", "entangledLanes", "callbackPriority"]
      .map((k) => `${k}=${String(root[k])}`)
      .concat(`callbackNode=${root.callbackNode ? "set" : "null"}`, `pingCache=${root.pingCache ? "set" : "null"}`)
      .join(" ");
  };
}

type Said = { __log: string[]; __state: () => string };
const read = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as Said;
    return { log: w.__log, state: w.__state(), url: location.search };
  });

async function once(context: BrowserContext, path: string, link: string, tab: string) {
  const page = await context.newPage();
  await page.addInitScript(record);
  if (VARIANT === "slow-cpu") {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  }
  await page.goto(path);
  const target = page.getByRole("main").getByRole("link", { name: link });
  await target.waitFor();
  if (VARIANT === "wait") await page.waitForTimeout(1500);
  await target.click();
  const arrived = (ms: number) =>
    page
      .waitForURL((u) => u.searchParams.get("tab") === tab, { timeout: ms, waitUntil: "commit" })
      .then(() => true)
      .catch(() => false);
  const ok = await arrived(6000);
  const seen = await read(page);
  let again: boolean | null = null;
  let after = "";
  if (!ok) {
    await target.click();
    again = await arrived(5000);
    const later = await read(page);
    after = `${later.state}\n${later.log.slice(seen.log.length).join("\n")}`;
  }
  await page.close();
  return { ok, again, after, ...seen };
}

for (const [who, slug, link, tab] of [
  [INVOICE_OWNER, INVOICE_ORGANISATION.slug, "Not invoiced yet", "usage"],
  [TOP_UP_OWNER, TOP_UP_ORGANISATION.slug, "Payments you made", "top-ups"],
] as const) {
  for (let round = 1; round <= ROUNDS; round++) {
    test(`${tab} round ${round}`, async ({ page, context }) => {
      test.setTimeout(400_000);
      const { id } = await db.organization.findUniqueOrThrow({ where: { slug }, select: { id: true } });
      await signInAs(page, who);
      await page.close();
      let lost = 0;
      for (let i = 1; i <= TRIES; i++) {
        const got = await once(context, `/dashboard/organization/${id}/billing`, link, tab);
        if (got.ok && !(round === 1 && i <= 2)) continue;
        if (!got.ok) lost += 1;
        console.log(
          `REPRO ${got.ok ? "OK" : "LOST"} ${VARIANT} ${tab} ${round}.${i} secondClick=${got.again} state: ${got.state}\n${got.log.join("\n")}\n-- after second click: ${got.after}\nREPRO END`,
        );
      }
      console.log(`REPRO TOTAL ${VARIANT} ${tab} ${round}: lost ${lost} of ${TRIES}`);
      expect(lost).toBe(0);
    });
  }
}
