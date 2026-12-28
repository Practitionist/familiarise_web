import { z } from "zod";

/** A stored, user-supplied link: absolute and https only, so it never renders a `javascript:` href. */
export const HttpsUrlSchema = z
  .string()
  .max(2048)
  .url()
  .refine((value) => new URL(value).protocol === "https:", {
    message: "Use an https:// link",
  });

/** The value when it is an https URL, else null — for rendering stored links as hrefs. */
export function httpsHref(value: string | null | undefined): string | null {
  return value && HttpsUrlSchema.safeParse(value).success ? value : null;
}

function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/** A public link a person types (website, social profile): http or https only. */
export function webUrlSchema(invalidMessage = "Please enter a valid URL") {
  return z.string().url(invalidMessage).refine(isWebUrl, {
    message: "Links must start with http:// or https://",
  });
}

/** The value when it is an http or https link, else null — for rendering a stored link. */
export function webHref(value: string | null | undefined): string | null {
  return value && isWebUrl(value) ? value : null;
}
