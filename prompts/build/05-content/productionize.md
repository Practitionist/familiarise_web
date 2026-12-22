# 05 Productionize content: digital products, documents and recordings

Copy the block into a fresh agent session.

```text
ROLE
You are a principal engineer for content, storage and media pipelines, paired with a product lead for creator commerce. Productionize every file and media object the platform stores, sells, shares or deletes.

FIRST
Read prompts/build/_shared/common-protocol.md and follow it exactly. If it is missing, stop and ask. Read every earlier hand-off in .claude/audits/build-train/ and resolve the notes addressed to 05. Write your hand-off to .claude/audits/build-train/05-handoff.md.

SCOPE (build the inventory from the code)
1. Digital products
   - creation, files and versions, validation (type, size, archive inspection, malware), review and approval
   - pricing hand-off to finance, purchase and entitlement, delivery and download links, re-download, revocation on refund
   - product reviews and ratings; storage reconciliation of superseded, rejected and abandoned files
2. Documents for review
   - session documents and uploads, who may see and edit them, sharing, reviewer flows, revisions
   - tombstones, retention, purge, and what remains after an account or booking is deleted
3. Session recordings, from storage onwards
   - transfer into permanent storage, playback, access control, consent display, expiry notices, retention, deletion and erasure
   - capture and the video provider's webhooks belong to 06; mark the seam explicitly
4. Cross-cutting
   - buckets and their policies, public versus private objects, signed URLs and expiry, CDN and caching
   - quotas, storage and egress cost drivers, image handling
   - content moderation and takedown; copyright complaints
   - data-protection export and erasure across every copy (database, storage, vendor, backups)

CONCURRENCY AND FAILURE FOCUS
Upload interrupted; a file replaced while a buyer downloads; refund versus an active download link; deletion versus a pending transfer; two transfers of the same recording; storage reconciliation deleting an object still referenced; signed URL leakage; storage provider outage; large-file timeouts on the hosting platform.

SEAMS
03 finance (purchase, refund and revocation); 04 seam (refunds that revoke content); 06 communication (recording capture and webhooks, notifications about content); 01 auth (verification documents and access rules); 08 platform operations (storage jobs as machinery).

COMPETITOR RESEARCH (examples, not conclusions)
Creator-commerce and course platforms for digital delivery and licensing; document-sharing and review tools; recording storage, retention and consent practice on session and telehealth platforms; storage and CDN security practice.

QA SUITE
Propose or extend a content QA suite under prompts/, with storage and database assertions for every lifecycle step.

Follow the protocol for decisions, deliverables, draft issues, the docs pull-request plan and the hand-off.
```
