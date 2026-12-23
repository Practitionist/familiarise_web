/** The email type of every campaign message; its outbox row id is the recipient's id. */
export const CAMPAIGN_EMAIL_TYPE = "NEWSLETTER_BROADCAST";

/** The `EmailOutbox.entityRef` of a campaign's messages. */
export const CAMPAIGN_REF_PREFIX = "campaign:";
export const campaignRef = (campaignId: string) =>
  `${CAMPAIGN_REF_PREFIX}${campaignId}`;
