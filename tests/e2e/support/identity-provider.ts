/**
 * An organisation's sign-in service and its DNS, for the SSO journey.
 * `identity-provider-to-stand-in.mjs` sends the app's calls here, and `test.ts`
 * the browser's. Like Okta, it says an email is verified on /userinfo only.
 */
import { createServer } from "node:http";
import { text } from "node:stream/consumers";

import { OAuth2Issuer, OAuth2Service } from "oauth2-mock-server";

import { IDP_CLIENT_ID, IDP_PORT, IDP_URL } from "./local-env";
import { SSO_COLLEAGUE } from "./people";

const issuer = new OAuth2Issuer();
issuer.url = IDP_URL;
const service = new OAuth2Service(issuer);

// It knows one person, who is signed in there already.
const { name, email } = SSO_COLLEAGUE;
service.on(
  "beforeTokenSigning",
  (token: { payload: Record<string, unknown> }) => {
    Object.assign(token.payload, { aud: IDP_CLIENT_ID, sub: email, email });
  },
);
service.on("beforeUserinfo", (res: { body: object }) => {
  res.body = { sub: email, email, name, email_verified: true };
});

const txtRecords = new Map<string, string>();

const server = createServer(async (req, res) => {
  const [, area, host] = (req.url ?? "").split("/");
  if (area !== "dns") {
    service.requestHandler(req, res);
    return;
  }
  if (req.method === "PUT") txtRecords.set(host, await text(req));
  const value = txtRecords.get(host);
  res.statusCode = value === undefined ? 404 : 200;
  res.end(value);
});

void issuer.keys
  .generate("RS256")
  .then(() => server.listen(IDP_PORT, "127.0.0.1"));
