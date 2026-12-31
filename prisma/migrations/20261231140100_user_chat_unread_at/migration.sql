-- When a direct message became unread, so the sidebar can show a dot without opening a chat connection. Additive.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "User" ADD COLUMN "chatUnreadAt" TIMESTAMPTZ(3);

COMMIT;
