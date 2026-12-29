import { auth } from "@/lib/auth";
import { callAuth } from "@/lib/mobile/v1/auth-answer";
import { mobileDoor, mobileEmpty } from "@/lib/mobile/v1/door";

/** Ends this session. Also right when it is already over, so a retry is safe. */
export const POST = mobileDoor("auth.sign-out", async (req) => {
  await callAuth(() =>
    auth.api.signOut({ headers: req.headers, asResponse: true }),
  );
  return mobileEmpty(204);
});
