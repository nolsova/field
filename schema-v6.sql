-- schema-v6.sql
--
-- Adds SETS: a group of related images that shows up as ONE tile in the
-- grid. The tile shows a cover image (picked at random when the set is
-- made, changeable later) and opens to reveal the rest of the set.
--
-- Rules this schema enforces:
--   * An image belongs to at most ONE set (it's a single column on the
--     image, not a join table), or to none: standalone, like today.
--   * Deleting a set never deletes its images. They just become standalone
--     again ("ungroup"). That's what ON DELETE SET NULL below guarantees.
--   * A whole set can be placed on a board (the set_boards table).
--
-- This file only ADDS things: one new table, one new column, one join
-- table, and an index. It does not change or remove any existing data.
-- There is no DROP and no DELETE in this file.
--
-- BEFORE running this, make a backup (see the instructions in chat):
--   wrangler d1 export moodboard-db --remote --output=field-backup-before-v6.sql
--
-- Apply with:
--   wrangler d1 execute moodboard-db --remote --file=schema-v6.sql


-- 1. The sets themselves. A set has no name, just a cover and a timestamp.
--    cover_image_id points at one of the images in the set. If that image
--    is ever deleted, the cover is cleared (SET NULL) instead of breaking,
--    and the app will pick another image from the set to show.
CREATE TABLE IF NOT EXISTS sets (
  id             TEXT PRIMARY KEY,
  cover_image_id TEXT REFERENCES images(id) ON DELETE SET NULL,
  created_at     INTEGER NOT NULL
);


-- 2. Each image gets an optional set_id. Existing images all start as
--    NULL, meaning "not in a set", so nothing in your grid changes.
--    ON DELETE SET NULL: if a set row is deleted, its images' set_id is
--    cleared automatically, and they return to the grid on their own.
ALTER TABLE images ADD COLUMN set_id TEXT REFERENCES sets(id) ON DELETE SET NULL;

-- Makes "give me every image in this set" fast.
CREATE INDEX IF NOT EXISTS idx_images_set_id ON images(set_id);


-- 3. Whole sets on boards. Same pattern as image_boards (schema-v2):
--    one set can be on many boards, one board can hold many sets.
--    ON DELETE CASCADE here only removes the PLACEMENT row: deleting a
--    board takes the set off that board, and deleting a set takes it off
--    its boards. Neither one deletes images.
CREATE TABLE IF NOT EXISTS set_boards (
  set_id   TEXT NOT NULL,
  board_id TEXT NOT NULL,
  PRIMARY KEY (set_id, board_id),
  FOREIGN KEY (set_id)   REFERENCES sets(id)   ON DELETE CASCADE,
  FOREIGN KEY (board_id) REFERENCES boards(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_set_boards_board_id ON set_boards(board_id);
