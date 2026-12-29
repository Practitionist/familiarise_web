import { SESSION_TOKEN_COOKIES } from "@/lib/auth/session-cookie-names";
import {
  MOBILE_API_HEADER,
  isMobileApiPath,
  isPlainMobileApiPath,
} from "@/lib/mobile/v1/path";

// The characters of a signed cookie value; none of them can start a second cookie.
const BEARER = /^Bearer ([A-Za-z0-9._~%+/=-]{1,1024})$/i;

/**
 * Edge middleware, on the headers it forwards: under `/api/mobile/v1` the
 * caller's own Cookie never arrives and `Authorization: Bearer <token>` becomes
 * the session cookie. Every other path is left alone, so a token there is ignored.
 */
export function bearerToSessionCookie(
  headers: Headers,
  pathname: string,
): void {
  headers.delete(MOBILE_API_HEADER);
  if (!isMobileApiPath(pathname)) return;
  headers.set(MOBILE_API_HEADER, "1");
  const token = BEARER.exec(headers.get("authorization") ?? "")?.[1];
  headers.delete("cookie");
  headers.delete("authorization");
  if (token && isPlainMobileApiPath(pathname)) {
    headers.set("cookie", `${SESSION_TOKEN_COOKIES[0]}=${token}`);
  }
}
