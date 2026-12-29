import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_notes (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('note', 'task', 'pin')),
      body TEXT,
      source_message_id TEXT,
      status TEXT CHECK (status IS NULL OR status IN ('open', 'needs_review', 'done')),
      result_run_id TEXT,
      result_attempt_id TEXT,
      result_message_id TEXT,
      pending_submission_ordinal INTEGER,
      created_by TEXT NOT NULL CHECK (created_by IN ('user', 'agent')),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_thread_notes_thread_created
    ON thread_notes (thread_id, created_at ASC, id ASC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_thread_notes_blocking_tasks
    ON thread_notes (thread_id)
    WHERE kind = 'task' AND status != 'done'
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_notes_unique_pin
    ON thread_notes (thread_id, source_message_id)
    WHERE kind = 'pin'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_thread_notes_pending_result
    ON thread_notes (result_run_id, result_attempt_id)
    WHERE kind = 'task' AND status = 'open' AND result_run_id IS NOT NULL
  `;
});
