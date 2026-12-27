/** A back-office operator signed in and the JSON request its doors take, for the suites of its doors. */
import { NextRequest } from "next/server";

import { signedIn } from "./harness-signed-in";
import { seedUser } from "./seed";

export async function signInAs(role: "STAFF" | "ADMIN"): Promise<string> {
  const { userId } = await seedUser(role);
  signedIn.current = { id: userId, role };
  return userId;
}

export const post = (body: object) =>
  new NextRequest("http://localhost/x", {
    method: "POST",
    body: JSON.stringify({ reason: "database tier decision", ...body }),
  });
