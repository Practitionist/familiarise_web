/** `test` for every journey: no browser request leaves this machine. */
import { test as base, type BrowserContext, type Page } from "@playwright/test";

async function keepOnThisMachine(context: BrowserContext): Promise<void> {
  await context.route(
    (url) => !["localhost", "127.0.0.1"].includes(url.hostname),
    (route) => route.abort("blockedbyclient"),
  );
}

export const test = base.extend<{ anotherPerson: () => Promise<Page> }>({
  context: async ({ context }, provide) => {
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
