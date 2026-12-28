import { mobileDoor } from "@/lib/mobile/v1/door";
import { notADoor } from "@/lib/mobile/v1/refusal";

export const dynamic = "force-dynamic";

// A path of the app's API that no door claims answers in the API's own error shape.
const notFound = mobileDoor("not-found", async () => {
  throw notADoor();
});

export const GET = notFound;
export const POST = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
export const OPTIONS = notFound;
