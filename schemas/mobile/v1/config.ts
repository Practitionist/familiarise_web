import { z } from "zod";

const Version = z.string().regex(/^\d+\.\d+\.\d+$/);
const Methods = z.array(z.enum(["email", "google"]));

export const ConfigResponse = z.strictObject({
  minimumVersion: z.strictObject({ android: Version, ios: Version }),
  signInMethods: z.strictObject({ android: Methods, ios: Methods }),
  features: z.record(z.string(), z.enum(["available", "unavailable"])),
});
