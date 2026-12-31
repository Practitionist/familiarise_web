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

const SITE_HOSTS = {
  linkedin: ["linkedin.com"],
  x: ["x.com", "twitter.com"],
  github: ["github.com"],
} as const;

export type Site = keyof typeof SITE_HOSTS;

export const SITE_LINK_MESSAGE: Record<Site, string> = {
  linkedin: "Enter a LinkedIn link, like https://linkedin.com/in/yourname",
  x: "Enter an X link, like https://x.com/yourname",
  github: "Enter a GitHub link, like https://github.com/yourname",
};

/** The site's own host or a subdomain of it, never a host that only contains its name. */
export function isSiteHost(site: Site, hostname: string): boolean {
  const host = hostname.toLowerCase();
  return SITE_HOSTS[site].some(
    (own) => host === own || host.endsWith(`.${own}`),
  );
}

/** The link on https when it leads to `site`, else null: what a labelled profile link saves and shows. */
export function siteLink(
  site: Site,
  value: string | null | undefined,
): string | null {
  const link = value?.trim();
  if (!link || !isWebUrl(link)) return null;
  const url = new URL(link);
  if (url.username || url.password || url.port) return null;
  if (!isSiteHost(site, url.hostname)) return null;
  return link.replace(/^http:/i, "https:");
}

/** A link a person gives for their profile on `site`; an untouched field sends "". */
export function siteLinkSchema(site: Site) {
  return z.string().transform((value, ctx) => {
    if (!value.trim()) return "";
    const link = siteLink(site, value);
    if (link) return link;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: SITE_LINK_MESSAGE[site],
    });
    return z.NEVER;
  });
}
