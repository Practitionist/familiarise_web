# Before the learner role sync

Before the Novu sync that follows the learner role rename, rewrite the staged document-share notices. A `NotificationOutbox` row staged before the deploy keeps `uploadedByRole: "CONSULTEE"` in its `payload`, the relay forwards the payload as stored, and the synced template (`lib/novu/templates/b2c.ts`, workflow `document-uploaded`) compares `payload.uploadedByRole == 'LEARNER'`, so the notice would name the expert as the uploader. There is no code alias for the old value, so the owner runs this once, in order:

1. Count, read-only (rows that are not `SENT` are the ones that can still send or be replayed):

   ```sql
   SELECT status, count(*) FROM "NotificationOutbox"
   WHERE "workflowId" = 'document-uploaded'
     AND status IN ('PENDING', 'RETRY', 'DEAD_LETTER')
     AND payload ->> 'uploadedByRole' = 'CONSULTEE'
   GROUP BY status;
   ```

2. If any count is above zero, update exactly those rows in one statement and check that the returned row count matches the sum of the counts. `transactionId` is a stored column and is not re-derived from the payload, so the dedupe key is unchanged:

   ```sql
   BEGIN;
   UPDATE "NotificationOutbox"
   SET payload = jsonb_set(payload, '{uploadedByRole}', '"LEARNER"')
   WHERE "workflowId" = 'document-uploaded'
     AND status IN ('PENDING', 'RETRY', 'DEAD_LETTER')
     AND payload ->> 'uploadedByRole' = 'CONSULTEE';
   COMMIT;
   ```

3. Then sync: the Novu Sync workflow does it on merge, so run steps 1 and 2 before approving its `prod` run (or before merging to `dev`).

No other stored payload carries a platform role value that a synced template compares: `uploadedByRole` is the only role-valued key a Novu template reads (the `role` keys on the collaborator and organisation notices are collaborator and organisation roles, not `PlatformRole`, and `cancelledByRole` is the lower-case `consultant`/`consultee` label). Rows already `SENT` are never re-sent. Stored role columns (`User.role`, `AppointmentParticipant.role` and the others) keep the value `CONSULTEE` in the database, which the Prisma client maps, so they need no update.
