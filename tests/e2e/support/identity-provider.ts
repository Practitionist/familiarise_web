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

// The app passes on the address typed on its sign-in page; that person is signed in without a question.
const signedInBy = new Map<string, string>();
const query = (req: object, key: string) =>
  "query" in req ? (req.query as Record<string, string>)[key] : undefined;
service.on("beforeAuthorizeRedirect", (redirect: { url: URL }, req: object) => {
  const code = redirect.url.searchParams.get("code");
  const email = query(req, "login_hint");
  if (code && email) signedInBy.set(code, email);
});

let current = "";
service.on(
  "beforeTokenSigning",
  (
    token: { payload: Record<string, unknown> },
    req: { body: { code?: string } },
  ) => {
    current = signedInBy.get(req.body.code ?? "") ?? "";
    Object.assign(token.payload, {
      aud: IDP_CLIENT_ID,
      sub: current,
      email: current,
    });
  },
);
service.on("beforeUserinfo", (res: { body: object }) => {
  const { name } = SSO_COLLEAGUE;
  res.body = { sub: current, email: current, name, email_verified: true };
});

const txtRecords = new Map<string, string>();

const server = createServer(async (req, res) => {
  const [, area, name] = (req.url ?? "").split("/");
  if (area !== "dns") {
    service.requestHandler(req, res);
    return;
  }
  if (req.method === "PUT") txtRecords.set(name, await text(req));
  const value = txtRecords.get(name);
  res.statusCode = value === undefined ? 404 : 200;
  res.end(value);
});

void issuer.keys
  .generate("RS256")
  .then(() => server.listen(IDP_PORT, "127.0.0.1"));
