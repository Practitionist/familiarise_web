import {
  companyPostalAddress,
  SENDERS,
  supportEmail,
} from "@/lib/email/config";
import type { RenderedEmail } from "@/lib/email/deliver";
import { buildUnsubscribeUrl } from "./tokens";

/** What one campaign says; every recipient gets the same message with their own unsubscribe link. */
export interface CampaignContent {
  subject: string;
  htmlBody: string;
  textBody: string | null;
}

/** One recipient's copy: the newsletter sender, the support mailbox for replies and RFC 8058 one-click headers. */
export function campaignMessage(
  email: string,
  content: CampaignContent,
): RenderedEmail {
  const unsubscribeUrl = buildUnsubscribeUrl(email);
  return {
    from: SENDERS.newsletter,
    to: email,
    replyTo: supportEmail(),
    subject: content.subject,
    html: appendUnsubscribeFooter(content.htmlBody, unsubscribeUrl),
    ...(content.textBody ? { text: content.textBody } : {}),
    headers: {
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

export function appendUnsubscribeFooter(
  html: string,
  unsubscribeUrl: string,
): string {
  const line = `style="font-size:12px;color:#666;margin:10px 0;line-height:1.5"`;
  // Same postal line EmailFooter renders, so marketing mail carries it.
  const postalLine = `\n  <p ${line}>${escapeHtml(companyPostalAddress())}</p>`;
  const footer = `
<div style="text-align:center;margin:30px 0 0;padding:20px 0;border-top:1px solid #eee">
  <p ${line}>
    &copy; ${new Date().getFullYear()} Familiarise. All rights reserved.
  </p>${postalLine}
  <p ${line}>
    You received this because you subscribed to the Familiarise newsletter.
    <br/>
    <a href="${unsubscribeUrl}" style="color:#666;text-decoration:underline">Unsubscribe</a>
  </p>
</div>`;

  if (html.includes("</body>"))
    return html.replace("</body>", `${footer}</body>`);
  if (html.includes("</html>"))
    return html.replace("</html>", `${footer}</html>`);
  return html + footer;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
