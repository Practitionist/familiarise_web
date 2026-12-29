/**
 * Loaded into the app's server before it starts (`playwright.config.ts`): the
 * organisation's sign-in service has a public address, and its calls and every
 * TXT lookup go to the stand-in on this machine. The app itself has no switch
 * for this.
 */
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";

const SERVICE = new URL(process.env.E2E_IDP_URL);
const STAND_IN = `http://127.0.0.1:${process.env.E2E_IDP_PORT}`;

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== SERVICE.hostname) return realFetch(input, init);
  return realFetch(`${STAND_IN}${url.pathname}${url.search}`, init);
};

// A public address, so the app's guard against private hosts runs and passes; nothing dials it.
const realLookup = dns.lookup;
dns.lookup = (host, options) =>
  host === SERVICE.hostname
    ? Promise.resolve([{ address: "8.8.8.8", family: 4 }])
    : realLookup.call(dns, host, options);

dns.resolveTxt = async (name) => {
  const answer = await realFetch(`${STAND_IN}/dns/${name}`);
  if (answer.ok) return [[await answer.text()]];
  throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), {
    code: "ENOTFOUND",
  });
};

// For a module that imported them by name.
syncBuiltinESMExports();
