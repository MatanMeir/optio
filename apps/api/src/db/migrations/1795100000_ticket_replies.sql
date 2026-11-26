-- Replies on a task's ticket, tracked by their stable comment id so each one
-- is acted on once: Optio's own comments ('optio'), and human replies it acts
-- on ('new' → 'queued' while a run handles them → 'done').
CREATE TABLE IF NOT EXISTS "ticket_replies" (
  "task_id" uuid NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
  "comment_id" text NOT NULL,
  "thread_id" text,
  "author" text NOT NULL,
  "body" text NOT NULL,
  "context" text,
  "commented_at" timestamp with time zone NOT NULL,
  "state" text NOT NULL,
  "kind" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("task_id", "comment_id")
);
--> statement-breakpoint

-- Ticket discussions before this deploy are history, not requests: replies
-- count from now on, or from the question a task is already waiting on.
UPDATE "tasks"
SET "metadata" = COALESCE("metadata", '{}'::jsonb) || jsonb_build_object(
  'ticketRepliesSince',
  COALESCE(
    "metadata"->>'ticketQuestionAt',
    to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )
)
WHERE "ticket_external_id" IS NOT NULL;
