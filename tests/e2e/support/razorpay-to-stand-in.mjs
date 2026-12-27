/**
 * Loaded into the app's server before it starts (`playwright.config.ts`): every call to Razorpay
 * goes to the stand-in on this machine. The app itself has no switch for this.
 */
import http from "node:http";
import https from "node:https";

const GATEWAY = "api.razorpay.com";
const STAND_IN = {
  hostname: "127.0.0.1",
  port: Number(process.env.E2E_RAZORPAY_PORT),
};

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== GATEWAY) return realFetch(input, init);
  return realFetch(
    `http://${STAND_IN.hostname}:${STAND_IN.port}${url.pathname}${url.search}`,
    init,
  );
};

// The SDK speaks through axios, which calls `https.request` with an options object.
const realRequest = https.request;
https.request = (options, ...rest) => {
  if ((options.hostname ?? options.host) !== GATEWAY) {
    return realRequest.call(https, options, ...rest);
  }
  return http.request(
    {
      method: options.method,
      path: options.path,
      headers: options.headers,
      auth: options.auth,
      ...STAND_IN,
    },
    ...rest,
  );
};
