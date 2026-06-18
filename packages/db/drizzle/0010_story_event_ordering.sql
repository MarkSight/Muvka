WITH ranked_chapters AS (
  SELECT
    id,
    ROW_NUMBER() OVER (PARTITION BY novel_id ORDER BY idx, id) - 1 AS normalized_idx
  FROM chapters
)
UPDATE chapters
SET idx = (
  SELECT normalized_idx
  FROM ranked_chapters
  WHERE ranked_chapters.id = chapters.id
);--> statement-breakpoint
UPDATE chapter_events
SET
  project_id = (SELECT project_id FROM chapters WHERE chapters.id = chapter_events.chapter_id),
  chapter_title = (SELECT title FROM chapters WHERE chapters.id = chapter_events.chapter_id);--> statement-breakpoint
WITH ranked_events AS (
  SELECT
    id,
    ROW_NUMBER() OVER (PARTITION BY chapter_id ORDER BY ord, id) - 1 AS normalized_ord
  FROM chapter_events
)
UPDATE chapter_events
SET ord = (
  SELECT normalized_ord
  FROM ranked_events
  WHERE ranked_events.id = chapter_events.id
);--> statement-breakpoint
CREATE UNIQUE INDEX `events_chapter_order_unique` ON `chapter_events` (`chapter_id`,`ord`);--> statement-breakpoint
CREATE UNIQUE INDEX `chapters_novel_order_unique` ON `chapters` (`novel_id`,`idx`);
