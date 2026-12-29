import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const schema = readFileSync(
  join(process.cwd(), "prisma/schema.prisma"),
  "utf8",
);

type Field = { model: string; name: string; type: string; attrs: string };

function parseFields(): Field[] {
  const out: Field[] = [];
  let model: string | null = null;
  for (const line of schema.split("\n")) {
    const open = /^model (\w+) \{/.exec(line);
    if (open) {
      model = open[1];
      continue;
    }
    if (line.startsWith("}")) model = null;
    const code = line.replace(/\s+\/\/.*$/, "").trim();
    if (!model || !code || code.startsWith("//") || code.startsWith("@@"))
      continue;
    const [name, type, ...rest] = code.split(/\s+/);
    if (type) out.push({ model, name, type, attrs: rest.join(" ") });
  }
  return out;
}

const FIELDS = parseFields();
const key = (f: Field) => `${f.model}.${f.name}`;
const isString = (f: Field) => /^String(\?|\[\])?$/.test(f.type);
const isUuid = (f: Field) => f.attrs.includes("@db.Uuid");

/** Primary keys that are not row ids: a deterministic ledger key, the singleton rows, an address, a provider account. */
const TEXT_KEYS = new Set([
  "LedgerAccount.id",
  "ReferralProgramConfig.id",
  "PlatformPricingConfig.id",
  "PlatformVideoConfig.id",
  "PlatformPayoutConfig.id",
  "EmailSuppression.email",
  "EmailSendingStop.provider",
]);

const VENDOR = "an id another system mints";
const CLIENT = "a key the client sends";
const DIGEST = "a pseudonymous digest";
const LABEL = "a label that can name something other than a row";
const STREAM_USER = "a Stream user id, which also names Stream's own users";

/** Id-named columns that stay text, each with why. Any other one is a uuid. */
const TEXT_ID_COLUMNS: Record<string, string> = {
  "User.razorpayCustomerId": VENDOR,
  "User.pseudonymousId": DIGEST,
  "SupportFlowOutcome.terminalNodeId": LABEL,
  "SupportCase.clientIntakeId": CLIENT,
  "SupportCase.currentNodeId": LABEL,
  "SupportCaseMessage.clientTurnId": CLIENT,
  "SupportCaseEvidenceRequest.clientActionId": CLIENT,
  "SupportCaseEvidenceRequest.responseClientId": CLIENT,
  "SupportCaseDecision.clientActionId": CLIENT,
  "SupportFinancialRecommendation.clientActionId": CLIENT,
  "SupportCaseChatAccess.channelId": VENDOR,
  "CookiePreference.sessionId": CLIENT,
  "Account.accountId": VENDOR,
  "Account.providerId": LABEL,
  "WalletTopUp.gatewayOrderId": VENDOR,
  "WalletTopUp.gatewayPaymentId": VENDOR,
  "OrganizationPayoutAccount.razorpayContactId": VENDOR,
  "OrganizationPayoutAccount.razorpayFundAccountId": VENDOR,
  "OrganizationPayout.sentFundAccountId": VENDOR,
  "OrganizationPayout.gatewayPayoutId": VENDOR,
  "OrganizationInvoice.providerPaymentId": VENDOR,
  "OrganizationInvoice.providerPaymentOrderId": VENDOR,
  "OrgAuditLog.actorOrgMembershipId": LABEL,
  "GatewaySettlementLine.entityId": VENDOR,
  "GatewaySettlementLine.settlementId": VENDOR,
  "GatewaySettlementLine.orderId": VENDOR,
  "GatewaySettlementLine.paymentId": VENDOR,
  "GatewaySettlementLine.disputeId": VENDOR,
  "GatewaySettlementLine.matchedId": LABEL,
  "ConsentArtifact.subjectPseudonymousId": DIGEST,
  "ExpertReview.ratingUnitId": LABEL,
  "SystemEvent.correlationId": LABEL,
  "OpsActionLog.targetId": LABEL,
  "OpsActionLog.correlationId": LABEL,
  "OpsActionProposal.targetId": LABEL,
  "Certification.credentialId": VENDOR,
  "NewsletterMailingListMember.consentSubjectId": DIGEST,
  "Meeting.streamCallId": VENDOR,
  "Meeting.streamReportReadySessionIds": VENDOR,
  "Meeting.attendanceCorroboratedSessionIds": VENDOR,
  "Meeting.lastStreamSessionId": VENDOR,
  "RecordingConsent.userId": STREAM_USER,
  "MeetingPresence.userId": STREAM_USER,
  "MeetingPresence.userSessionId": VENDOR,
  "MeetingPresence.streamCallId": VENDOR,
  "DigitalProductPurchase.gatewayOrderId": VENDOR,
  "DigitalProductPurchase.gatewayPaymentId": VENDOR,
  "Recording.streamRecordingId": VENDOR,
  "Recording.streamCallId": VENDOR,
  "MultipartUpload.r2UploadId": VENDOR,
  "Payment.gatewayPaymentId": VENDOR,
  "CreditNote.gatewayRefundId": VENDOR,
  "Refund.refundId": VENDOR,
  "ParkedCapture.gatewayPaymentId": VENDOR,
  "ParkedCapture.gatewayOrderId": VENDOR,
  "ParkedCaptureRefund.gatewayRefundId": VENDOR,
  "Dispute.disputeId": VENDOR,
  "ExpertPayout.providerPayoutId": VENDOR,
  "ExpertPayout.batchId": LABEL,
  "ExpertPayout.sentFundAccountId": VENDOR,
  "PayoutAccount.upiId": VENDOR,
  "PayoutAccount.razorpayContactId": VENDOR,
  "PayoutAccount.razorpayFundAccId": VENDOR,
  "PayoutAccount.fundAccountValidationId": VENDOR,
  "PayoutAccount.pendingValidationId": VENDOR,
  "OrganizationPayoutAccount.pendingValidationId": VENDOR,
  "WebhookEvent.eventId": VENDOR,
  "ModerationReport.streamMessageId": VENDOR,
  "SystemJobExecution.jobId": LABEL,
  "MaintenanceWindow.betterstackIncidentId": VENDOR,
  "SsoProvider.providerId": LABEL,
  "EmailOutbox.resendId": VENDOR,
  "NotificationOutbox.workflowId": LABEL,
  "NotificationOutbox.transactionId": LABEL,
  "EmailEvent.svixId": VENDOR,
  "StreamRevocationOutbox.planId": LABEL,
  "ChatChannel.streamChannelId": VENDOR,
  "ChatChannel.purgeTaskId": VENDOR,
  "EmailEvent.resendId": VENDOR,
  "CampaignRecipient.providerMessageId": VENDOR,
  "Passkey.credentialID": VENDOR,
  "LedgerEntry.accountId": "the deterministic LedgerAccount key",
};

describe("row ids are native uuids", () => {
  const byKey = new Map(FIELDS.map((f) => [key(f), f]));

  it("every primary key is a client-side UUIDv7 in a uuid column, or a listed text key", () => {
    const pks = FIELDS.filter(
      (f) => /@id\b/.test(f.attrs) && isString(f) && !TEXT_KEYS.has(key(f)),
    );
    expect(pks.length).toBeGreaterThan(160);
    const fkAsPk = (f: Field) =>
      FIELDS.some(
        (r) =>
          r.model === f.model &&
          new RegExp(`fields:\\s*\\[${f.name}\\]`).test(r.attrs),
      );
    const wrong = pks.filter(
      (f) =>
        !isUuid(f) || (!fkAsPk(f) && !f.attrs.includes("@default(uuid(7))")),
    );
    expect(wrong.map(key)).toEqual([]);
  });

  it("no column defaults to a cuid, and the only random v4 default is the invitation token", () => {
    expect(schema).not.toMatch(/cuid\(\)/);
    expect(schema).not.toMatch(/gen_random_uuid/);
    expect(schema).not.toMatch(/@default\(uuid\(\)\)/);
    const v4 = FIELDS.filter((f) => f.attrs.includes("@default(uuid(4))"));
    expect(v4.map(key)).toEqual(["Invitation.token"]);
  });

  it("every foreign-key column is a uuid, except the ledger account key", () => {
    const fkColumns = FIELDS.flatMap((f) => {
      const m = /@relation\([^)]*fields:\s*\[([^\]]*)\]/.exec(f.attrs);
      return m
        ? m[1].split(",").map((c) => byKey.get(`${f.model}.${c.trim()}`)!)
        : [];
    });
    expect(fkColumns.length).toBeGreaterThan(300);
    const text = fkColumns.filter((f) => !isUuid(f)).map(key);
    expect(text).toEqual(["LedgerEntry.accountId"]);
  });

  it("every id-named column is a uuid unless it is listed with a reason", () => {
    const idNamed = FIELDS.filter(
      (f) => isString(f) && /(^id|Id|Ids|ID)$/.test(f.name),
    );
    const unlisted = idNamed
      .filter((f) => !isUuid(f) && !TEXT_KEYS.has(key(f)))
      .map(key)
      .filter((k) => !(k in TEXT_ID_COLUMNS));
    expect(unlisted).toEqual([]);
    const stale = Object.keys(TEXT_ID_COLUMNS).filter(
      (k) => !byKey.has(k) || isUuid(byKey.get(k)!),
    );
    expect(stale).toEqual([]);
  });
});
