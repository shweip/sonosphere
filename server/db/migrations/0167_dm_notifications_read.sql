-- Messages have their own unread badge, so their inbox notices no longer count.
UPDATE "notifications" SET "read" = true WHERE "type" = 'message' AND NOT "read";
