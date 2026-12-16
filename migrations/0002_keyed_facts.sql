-- V1: keyed facts, sources and redaction, on the same append-only log.
-- Only new columns: no row is rewritten, and the triggers from 0001 still
-- refuse UPDATE and DELETE.
--
-- key        set only on keyed facts. In a file, the newest live row per key wins.
-- source     who the fact came from: the caller ('direct') or an email ('mail').
-- status     'confirmed' or 'unconfirmed' (mail-sourced facts start unconfirmed).
-- review_by  optional YYYY-MM-DD after which the fact should be checked again.
-- redact     1 on a revert row that also hides the reverted row's text in changes.
ALTER TABLE log ADD COLUMN key TEXT;
ALTER TABLE log ADD COLUMN source TEXT;
ALTER TABLE log ADD COLUMN status TEXT;
ALTER TABLE log ADD COLUMN review_by TEXT;
ALTER TABLE log ADD COLUMN redact INTEGER NOT NULL DEFAULT 0;

CREATE INDEX log_path_key ON log (path, key, id);
CREATE INDEX log_reverts ON log (reverts);
