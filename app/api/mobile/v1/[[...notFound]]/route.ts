import { mobileDoor } from "@/lib/mobile/v1/door";
import { MobileRefusal } from "@/lib/mobile/v1/refusal";

export const dynamic = "force-dynamic";

// A path of the app's API that no door claims answers in the API's own error shape.
const notFound = mobileDoor("not-found", async () => {
  throw new MobileRefusal({
    code: "NOT_FOUND",
    httpStatus: 404,
    userMessage: "This is not available.",
  });
});

export const GET = notFound;
export const POST = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
export const OPTIONS = notFound;
