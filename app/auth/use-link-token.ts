"use client";

import { useEffect, useState } from "react";

/**
 * The single-use token of a mailed link, or null when there is none; undefined until it is read. It
 * comes in the address's fragment, which a browser sends to no server, and leaves the address at once.
 */
export function useLinkToken(): string | null | undefined {
  const [token, setToken] = useState<string | null>();
  useEffect(() => {
    const { hash, pathname } = window.location;
    setToken((held) => held ?? new URLSearchParams(hash.slice(1)).get("token"));
    if (hash) window.history.replaceState(null, "", pathname);
  }, []);
  return token;
}
