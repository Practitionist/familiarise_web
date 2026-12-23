-- Articles experts submit for the blog, and the files they upload for them: details and status only,
-- never the article's text. Additive: nothing is dropped.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "BlogSubmissionStatus" AS ENUM ('SUBMITTED', 'CHANGES_REQUESTED', 'APPROVED', 'DECLINED', 'PUBLISHED');

CREATE TYPE "BlogSubmissionFileKind" AS ENUM ('ARTICLE', 'IMAGE');

CREATE TABLE "BlogSubmission" (
    "id" UUID NOT NULL,
    "status" "BlogSubmissionStatus" NOT NULL DEFAULT 'SUBMITTED',
    "expertProfileId" UUID NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "summary" VARCHAR(300) NOT NULL,
    "category" VARCHAR(64) NOT NULL,
    "subcategory" VARCHAR(64) NOT NULL,
    "sources" TEXT,
    "authorBio" VARCHAR(300) NOT NULL,
    "isSensitive" BOOLEAN NOT NULL DEFAULT false,
    "confirmedAt" TIMESTAMPTZ(3) NOT NULL,
    "confirmationVersion" VARCHAR(32) NOT NULL,
    "round" INTEGER NOT NULL DEFAULT 1,
    "submittedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMPTZ(3),
    "decidedById" UUID,
    "feedback" TEXT,
    "internalNote" TEXT,
    "publishedPath" VARCHAR(200),
    "publishedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BlogSubmission_pkey" PRIMARY KEY ("id"),
    -- Three answered change requests at most, so a fourth is never asked.
    CONSTRAINT "blog_submission_round_cap" CHECK (
      "round" BETWEEN 1 AND 4 AND ("status" <> 'CHANGES_REQUESTED' OR "round" < 4)),
    CONSTRAINT "blog_submission_decision_recorded" CHECK (
      ("status" = 'SUBMITTED') = ("decidedAt" IS NULL) AND ("decidedAt" IS NULL) = ("decidedById" IS NULL)),
    CONSTRAINT "blog_submission_refusal_explained" CHECK (
      "status" NOT IN ('CHANGES_REQUESTED', 'DECLINED') OR COALESCE(btrim("feedback"), '') <> ''),
    CONSTRAINT "blog_submission_published_has_path" CHECK (
      ("status" = 'PUBLISHED') = ("publishedPath" IS NOT NULL)
      AND ("publishedPath" IS NULL) = ("publishedAt" IS NULL)),
    CONSTRAINT "blog_submission_published_path_format" CHECK (
      "publishedPath" ~ '^/blog/[a-z0-9]+(-[a-z0-9]+)*$')
);

CREATE TABLE "BlogSubmissionFile" (
    "id" UUID NOT NULL,
    "kind" "BlogSubmissionFileKind" NOT NULL,
    "originalName" VARCHAR(255) NOT NULL,
    "mimeType" VARCHAR(120) NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "storagePath" TEXT NOT NULL,
    "submissionId" UUID,
    "round" INTEGER,
    "uploadedByUserId" UUID NOT NULL,
    "uploadedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BlogSubmissionFile_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "blog_submission_file_linked_with_round" CHECK (
      ("submissionId" IS NULL) = ("round" IS NULL) AND ("round" IS NULL OR "round" BETWEEN 1 AND 4)),
    CONSTRAINT "blog_submission_file_size" CHECK (
      "fileSize" > 0 AND "fileSize" <= CASE "kind" WHEN 'ARTICLE' THEN 10485760 ELSE 5242880 END),
    CONSTRAINT "blog_submission_file_type_matches_kind" CHECK (
      CASE "kind"
        WHEN 'ARTICLE' THEN "mimeType" IN ('text/markdown',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
        ELSE "mimeType" IN ('image/jpeg', 'image/png', 'image/webp')
      END)
);

ALTER TABLE "BlogSubmission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BlogSubmissionFile" ENABLE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX "BlogSubmission_publishedPath_key" ON "BlogSubmission"("publishedPath");

CREATE INDEX "BlogSubmission_expertProfileId_idx" ON "BlogSubmission"("expertProfileId");

CREATE INDEX "BlogSubmission_status_submittedAt_idx" ON "BlogSubmission"("status", "submittedAt");

CREATE UNIQUE INDEX "BlogSubmissionFile_storagePath_key" ON "BlogSubmissionFile"("storagePath");

CREATE INDEX "BlogSubmissionFile_submissionId_idx" ON "BlogSubmissionFile"("submissionId");

CREATE INDEX "BlogSubmissionFile_uploadedByUserId_idx" ON "BlogSubmissionFile"("uploadedByUserId");

-- One article file per version of a submission.
CREATE UNIQUE INDEX "blog_submission_file_one_article_per_round"
  ON "BlogSubmissionFile"("submissionId", "round") WHERE "kind" = 'ARTICLE';

ALTER TABLE "BlogSubmission" ADD CONSTRAINT "BlogSubmission_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "BlogSubmissionFile" ADD CONSTRAINT "BlogSubmissionFile_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "BlogSubmission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "BlogSubmissionFile" ADD CONSTRAINT "BlogSubmissionFile_uploadedByUserId_fkey" FOREIGN KEY ("uploadedByUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
