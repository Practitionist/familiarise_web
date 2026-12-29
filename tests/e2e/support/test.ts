/** `test` for every journey: no browser request leaves this machine. */
import { test as base, type BrowserContext, type Page } from "@playwright/test";

import { IDP_PORT, IDP_URL } from "./local-env";
import { runRedis } from "./redis-rest";

// Every journey comes from this one address; counted together, the later ones would be refused.
async function forgetRateLimits(): Promise<void> {
  const [reply] = await runRedis([
    [
      "EVAL",
      "for _, key in ipairs(redis.call('KEYS', 'rl:*')) do redis.call('DEL', key) end",
      0,
    ],
  ]);
  if (reply instanceof Error) throw reply;
}

async function keepOnThisMachine(context: BrowserContext): Promise<void> {
  await context.route(
    (url) => !["localhost", "127.0.0.1"].includes(url.hostname),
    (route) => route.abort("blockedbyclient"),
  );
  // The organisation's sign-in service, answered by its stand-in.
  await context.route(`${IDP_URL}/**`, async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const answer = await fetch(
      `http://127.0.0.1:${IDP_PORT}${pathname}${search}`,
      { redirect: "manual" },
    );
    await route.fulfill({
      status: answer.status,
      headers: Object.fromEntries(answer.headers),
      body: await answer.text(),
    });
  });
}

export const test = base.extend<{ anotherPerson: () => Promise<Page> }>({
  context: async ({ context }, provide) => {
    await forgetRateLimits();
    await keepOnThisMachine(context);
    await provide(context);
  },
  // A second person in their own browser, with their own cookies.
  anotherPerson: async ({ browser }, provide) => {
    const contexts: BrowserContext[] = [];
    await provide(async () => {
      const context = await browser.newContext();
      contexts.push(context);
      await keepOnThisMachine(context);
      return context.newPage();
    });
    await Promise.all(contexts.map((context) => context.close()));
  },
});

export { expect } from "@playwright/test";
