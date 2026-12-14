# Server Data and Validation

The rule: **the write path is the only boundary that counts.**

Everything in this file exists because a client-side check was the only check.

---

## 1. A browser check is not validation

Client validation is for the user's experience. It is bypassable by anyone with
devtools, a script, or a replayed request. Never let it be the _only_ thing
between input and the database.

The real example, from consultant verification ([#1869](https://github.com/Practitionist/familiarise_web/issues/1869)):

| Layer                  | Rule                                      | Accepts             |
| ---------------------- | ----------------------------------------- | ------------------- |
| Wizard component       | anchored `linkedin.com/in/<handle>` regex | only a real profile |
| Onboarding form schema | `z.string().url()`                        | `https://evil.test` |
| **Server schema**      | **`z.string().optional()`**               | **`"banana"`**      |

The user was told _"that's not a valid LinkedIn URL"_, and the identical value
posted cleanly if the browser check was skipped. That value was the identity
claim an admin reviews to approve a payout.

**How to apply:** for anything that gates trust, money, or access, the check
belongs in the server schema or the write helper. If you add a strict client
check, ask where the server copy is.

---

## 2. Never trust client-supplied file metadata

The upload routes are a good example of doing this right, and worth copying
verbatim in spirit (the verification pair in `lib/verification/document-upload.ts`,
the image pair in `lib/storage/image-upload.ts`):

- **Allowlist the type.** `VERIFICATION_DOCUMENT_MIME_TYPES` is
  png/jpeg/jpg/webp/pdf; `IMAGE_TARGET_POLICY` lists each image target's types.
- **Do not trust `Content-Type`.** It is trivially spoofable. The commit reads
  the stored object's first 4 KB by range and calls `declaredMimeMatchesBytes`
  (or `verifyDirectUploadedObject`), which sniffs the actual bytes and requires
  the result to equal the declared type; a mismatch deletes the object. This is
  the OWASP File Upload Cheat Sheet's central point.
- **Stage every upload, then publish to a fresh key.** Images, an expert's
  intro video, certificate files, verification documents, plan materials and
  booking documents are all uploaded to the private `upload-staging` bucket
  under `<destination bucket>/<path>` (`lib/storage/upload-staging.ts`). A
  commit copies the staged object to a private claim, checks the claim (the
  intro video's probe reads the claim too) and publishes from the claim
  (`withStagedClaim`), so nothing unchecked is ever readable in the
  destination bucket even if the staged key is replaced meanwhile. Each commit
  publishes under a name no earlier commit used
  (`<folder>/<upload uuid>.<commit uuid>.<ext>`), so a replaced or deleted
  file's name never becomes current again and deleting it can never remove the
  file a row now shows. A refused commit deletes its staged object and any
  fresh copy; a commit that loses its compare-and-swap deletes only its fresh
  copy and keeps the staged object for a retry; a write of unknown outcome (a
  lost commit acknowledgement, a dropped connection) keeps both for the retry
  or the orphan sweep (`settlePublishedWrite`). Removing an image clears the
  column by compare-and-swap first and deletes the object after; a failed
  delete is left to the orphan sweep. Staging holds up to 50 MB, the largest
  staged target's cap (the intro video); each target's own cap and types are
  enforced at its grant and at its commit.
- **Note that `normalizeDeclaredMime` is not the check.** It only canonicalises
  the string `image/jpg` → `image/jpeg`; it inspects nothing. Reading it as
  "we normalised, therefore we verified" is the mistake to avoid.
- **Cap the size.** `VERIFICATION_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024`, checked
  against the declared size before a URL is minted and the stored size at commit.
- **Generate the storage filename yourself.** `generateStorageFileName(mimeType)`,
  never the user's name.
- **Persist only server-issued ids.** See below.

---

## 3. Persist only server-issued ids — the rule that closes id injection

`lib/verification/submit-request.ts` links documents like this:

```ts
const linked = await tx.profileVerificationDocument.updateMany({
  where: {
    id: { in: documentIds },
    uploadedByUserId: input.userId, // ownership
    verificationId: null, // single use
  },
  data: { verificationId: created.id, linkedAt: new Date() },
});
if (linked.count !== documentIds.length) {
  throw new SubmitRefused("DOCUMENTS_NOT_OWNED", "...");
}
```

Three properties in one query, and the **count check is what makes it sound** — a
`where`-only filter silently succeeds when it matches fewer rows than you asked
for. `documentIds` is also de-duplicated (`Array.from(new Set(...))`) first, so
the comparison is against the real intent.

The client **holds** a whole object per document in memory — `fileUrl`,
`storagePath`, `fileSize`, `mimeType` — because the upload component has to
render a row. What it **sends** is only the ids: the wizard posts
`verificationDocuments` with an `id` per entry, and the settings resubmit path
builds `{ linkedinUrl, notes, documentIds }` explicitly. **None of the metadata
is persisted.** `isPersistableVerificationDoc` enforces the onboarding side of
that: a real server-issued id, and never an `isOnboardingUpload` draft.

The distinction is worth keeping straight when reading either client. "The
client sends the file URL" is false; "the client can see the file URL" is true.
Only the first would be a vulnerability, and the code never does it.

**How to apply:** if you accept a list of client references to server rows,
scope the write by owner, and assert the affected-row count matches what you
asked for. Never trust client-supplied URLs, paths, or sizes — and if you find
yourself _needing_ one of those from the client, that is the signal the shape is
wrong.

---

## 4. `z.any()` in a schema is a lie, not a safety valve

`verificationDocuments: z.array(z.any()).optional()` appeared in both onboarding
schemas. Nothing was insecure — the enforcement was correctly one layer down —
but the schema claimed to validate something it did not. Three costs:

1. Client `safeParse` can never surface a field error, so the user gets silence
   instead of a message.
2. The array is unbounded. ASVS **V5.2.4** wants a per-user file cap; an
   unbounded array is a cheap payload-amplification vector.
3. A hand-written TS interface alongside the schema can drift from it silently.

**How to apply:** describe the real shape, `.max()` the array, and derive the
TypeScript type with `z.infer` instead of writing it by hand.

---

## 5. Reuse one rule, don't re-derive it per surface

The LinkedIn bug existed because four different rules applied to one field in
four different files. A profile form, an onboarding wizard, a settings tab, and
a server write each had their own opinion.

**How to apply:** export the canonical schema once and have every surface
extend it. When you add a surface that validates a field, the question is
"which existing rule am I reusing?" — if the answer is none, that is a smell.

---

## 6. Validate the parse, then branch on `success`

```ts
const result = Schema.safeParse(input);
if (!result.success) {
  return { ok: false, fieldErrors: result.error.flatten().fieldErrors };
}
```

Read `result.error`. Branching on a value you destructured _before_ validating
means reading `undefined` on the failure path and reporting a nonsense error.
Two of the onboarding review findings were exactly this shape.

---

## 7. An edit leaves the fields it does not mention alone

A create schema often gives a field a default, such as `language` defaulting to
English. The edit route wants the same rules with every field optional. Calling
`.partial()` on the create schema looks right and is wrong: zod fills a
default in even when the field is optional, so a request that only changes the
price would also reset the language, the FAQ list and every switch.

**How to apply:** build an edit schema with `patchOf(CreateSchema)` from
`schemas/common/patch.ts`. It removes each default and makes the field optional,
so an absent field stays absent. Put `.default()` last in a field's chain; a rule
written after it would be lost with the default, and `patchOf` throws when the
module loads if it finds one.
