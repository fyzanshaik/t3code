import {
  EMPTY_THREAD_NOTES_SUMMARY,
  MAX_THREAD_NOTE_BODY_LENGTH,
  MAX_THREAD_PIN_LABEL_LENGTH,
  MessageId,
  type OrchestrationV2Run,
  RunAttemptId,
  RunId,
  summarizeThreadNotes,
  ThreadId,
  ThreadNoteId,
  ThreadNotesError,
  type ThreadNote,
  type ThreadNoteCreateInput,
  type ThreadNoteCreator,
  type ThreadNoteDeleteInput,
  type ThreadNoteDeleteResult,
  type ThreadNoteMutationResult,
  type ThreadNoteResultAnchor,
  type ThreadNotesListResult,
  type ThreadNotesPendingCounts,
  type ThreadNotesStreamItem,
  type ThreadNotesSubscribeView,
  type ThreadNotesSummary,
  type ThreadNoteUpdateInput,
  type ThreadTaskStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { randomUuidV4 } from "../orchestration-v2/RandomUuid.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { isTerminalRunStatus } from "../orchestration-v2/ThreadManagementService.ts";

interface ThreadNoteRow {
  readonly id: string;
  readonly thread_id: string;
  readonly kind: string;
  readonly body: string | null;
  readonly source_message_id: string | null;
  readonly status: string | null;
  readonly result_run_id: string | null;
  readonly result_attempt_id: string | null;
  readonly result_message_id: string | null;
  readonly pending_submission_ordinal: number | null;
  readonly created_by: string;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

type ThreadNotesChangeEvent =
  | {
      readonly type: "upsert";
      readonly threadId: ThreadId;
      readonly item: ThreadNote;
      readonly summary: ThreadNotesSummary;
    }
  | {
      readonly type: "delete";
      readonly threadId: ThreadId;
      readonly id: ThreadNoteId;
      readonly summary: ThreadNotesSummary;
    }
  | {
      readonly type: "snapshot";
      readonly threadId: ThreadId;
      readonly items: ReadonlyArray<ThreadNote>;
      readonly summary: ThreadNotesSummary;
    };

export interface AgentCreateThreadNoteInput {
  readonly threadId: ThreadId;
  readonly kind: "note" | "task";
  readonly body: string;
  readonly sourceMessageId?: MessageId | null;
}

export type AgentUpdateThreadNoteInput =
  | {
      readonly operation: "edit";
      readonly threadId: ThreadId;
      readonly id: ThreadNoteId;
      readonly expectedRevision: number;
      readonly body: string;
    }
  | {
      readonly operation: "submit_for_review";
      readonly threadId: ThreadId;
      readonly id: ThreadNoteId;
      readonly expectedRevision: number;
      readonly activeRunId?: RunId | null;
    };

export interface ThreadNotesServiceShape {
  readonly list: (threadId: ThreadId) => Effect.Effect<ThreadNotesListResult, ThreadNotesError>;
  readonly getPendingCounts: (
    threadId: ThreadId,
  ) => Effect.Effect<ThreadNotesPendingCounts, ThreadNotesError>;
  readonly subscribe: (input: {
    readonly threadId: ThreadId;
    readonly view: ThreadNotesSubscribeView;
  }) => Stream.Stream<ThreadNotesStreamItem, ThreadNotesError>;
  readonly createForUser: (
    input: ThreadNoteCreateInput,
  ) => Effect.Effect<ThreadNoteMutationResult, ThreadNotesError>;
  readonly updateForUser: (
    input: ThreadNoteUpdateInput,
  ) => Effect.Effect<ThreadNoteMutationResult, ThreadNotesError>;
  readonly deleteForUser: (
    input: ThreadNoteDeleteInput,
  ) => Effect.Effect<ThreadNoteDeleteResult, ThreadNotesError>;
  readonly createForAgent: (
    input: AgentCreateThreadNoteInput,
  ) => Effect.Effect<ThreadNoteMutationResult, ThreadNotesError>;
  readonly updateForAgent: (
    input: AgentUpdateThreadNoteInput,
  ) => Effect.Effect<ThreadNoteMutationResult, ThreadNotesError>;
  readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ThreadNotesError>;
  readonly reconcileRunSubmissions: (
    threadId: ThreadId,
    run: Pick<OrchestrationV2Run, "id" | "status" | "activeAttemptId" | "rootNodeId">,
  ) => Effect.Effect<void, ThreadNotesError>;
  readonly reconcilePendingSubmissions: () => Effect.Effect<void, ThreadNotesError>;
}

export class ThreadNotesService extends Context.Service<
  ThreadNotesService,
  ThreadNotesServiceShape
>()("t3/notes/ThreadNotesService") {}

const isThreadNotesError = Schema.is(ThreadNotesError);
const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

function decodeRow(row: ThreadNoteRow): ThreadNote {
  const base = {
    id: ThreadNoteId.make(row.id),
    threadId: ThreadId.make(row.thread_id),
    createdBy: (row.created_by === "agent" ? "agent" : "user") as ThreadNoteCreator,
    revision: Math.max(1, Math.trunc(row.revision)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

  if (row.kind === "pin") {
    return {
      ...base,
      kind: "pin",
      sourceMessageId: MessageId.make(row.source_message_id ?? row.id),
      body: row.body,
    };
  }

  if (row.kind === "task") {
    const status: ThreadTaskStatus =
      row.status === "needs_review" || row.status === "done" ? row.status : "open";
    const result: ThreadNoteResultAnchor | null =
      row.result_run_id !== null && row.result_attempt_id !== null
        ? {
            runId: RunId.make(row.result_run_id),
            attemptId: RunAttemptId.make(row.result_attempt_id),
            messageId:
              row.result_message_id === null ? null : MessageId.make(row.result_message_id),
          }
        : null;
    return {
      ...base,
      kind: "task",
      body: row.body ?? "",
      sourceMessageId:
        row.source_message_id === null ? null : MessageId.make(row.source_message_id),
      status,
      result,
    };
  }

  return {
    ...base,
    kind: "note",
    body: row.body ?? "",
    sourceMessageId: row.source_message_id === null ? null : MessageId.make(row.source_message_id),
  };
}

function validateBody(kind: "note" | "task" | "pin", body: string | null | undefined) {
  if (kind === "pin") {
    if (body === undefined || body === null) {
      return Effect.succeed<string | null>(null);
    }
    const trimmed = body.trim();
    if (trimmed.length === 0) {
      return Effect.succeed<string | null>(null);
    }
    if (trimmed.length > MAX_THREAD_PIN_LABEL_LENGTH) {
      return Effect.fail(
        new ThreadNotesError({
          code: "invalid_input",
          message: `Pin label must be at most ${MAX_THREAD_PIN_LABEL_LENGTH} characters.`,
        }),
      );
    }
    return Effect.succeed<string | null>(trimmed);
  }

  const normalized = (body ?? "").trim();
  if (normalized.length === 0) {
    return Effect.fail(
      new ThreadNotesError({
        code: "invalid_input",
        message: kind === "task" ? "Task text cannot be empty." : "Note text cannot be empty.",
      }),
    );
  }
  if (normalized.length > MAX_THREAD_NOTE_BODY_LENGTH) {
    return Effect.fail(
      new ThreadNotesError({
        code: "invalid_input",
        message: `Content must be at most ${MAX_THREAD_NOTE_BODY_LENGTH} characters.`,
      }),
    );
  }
  return Effect.succeed<string | null>(normalized);
}

function toInternalError(message: string, cause: unknown): ThreadNotesError {
  return isThreadNotesError(cause)
    ? cause
    : new ThreadNotesError({
        code: "internal",
        message,
        cause,
      });
}

function isUniqueConstraintError(cause: unknown): boolean {
  const text = String(cause);
  return text.includes("UNIQUE constraint failed") || text.includes("SQLITE_CONSTRAINT_UNIQUE");
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const changesPubSub = yield* PubSub.unbounded<ThreadNotesChangeEvent>();

  const loadRowsForThread = (threadId: ThreadId) =>
    sql<ThreadNoteRow>`
      SELECT
        id,
        thread_id,
        kind,
        body,
        source_message_id,
        status,
        result_run_id,
        result_attempt_id,
        result_message_id,
        pending_submission_ordinal,
        created_by,
        revision,
        created_at,
        updated_at
      FROM thread_notes
      WHERE thread_id = ${threadId}
      ORDER BY created_at ASC, id ASC
    `.pipe(Effect.mapError((cause) => toInternalError("Failed to read thread notes.", cause)));

  const loadRowById = (threadId: ThreadId, id: ThreadNoteId) =>
    sql<ThreadNoteRow>`
      SELECT
        id,
        thread_id,
        kind,
        body,
        source_message_id,
        status,
        result_run_id,
        result_attempt_id,
        result_message_id,
        pending_submission_ordinal,
        created_by,
        revision,
        created_at,
        updated_at
      FROM thread_notes
      WHERE thread_id = ${threadId} AND id = ${id}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.mapError((cause) => toInternalError("Failed to read thread note.", cause)),
    );

  const isThreadSettled = (threadId: ThreadId): Effect.Effect<boolean, ThreadNotesError> =>
    projectionStore.getThreadShell(threadId).pipe(
      Effect.map(
        (thread) =>
          thread !== null && (thread.settledOverride === "settled" || thread.settledAt !== null),
      ),
      Effect.mapError((cause) => toInternalError("Failed to read thread state.", cause)),
    );

  /** Aggregate counts and pinned message IDs without reading note bodies. */
  const loadSummary = (threadId: ThreadId): Effect.Effect<ThreadNotesSummary, ThreadNotesError> =>
    Effect.gen(function* () {
      if (yield* isThreadSettled(threadId)) {
        return EMPTY_THREAD_NOTES_SUMMARY;
      }
      const [rows, pinRows] = yield* Effect.all([
        sql<{
          readonly open_task_count: number;
          readonly needs_review_task_count: number;
          readonly completed_task_count: number;
          readonly note_count: number;
          readonly pin_count: number;
        }>`
          SELECT
            COALESCE(SUM(CASE WHEN kind = 'task' AND status = 'open' THEN 1 ELSE 0 END), 0) AS open_task_count,
            COALESCE(SUM(CASE WHEN kind = 'task' AND status = 'needs_review' THEN 1 ELSE 0 END), 0) AS needs_review_task_count,
            COALESCE(SUM(CASE WHEN kind = 'task' AND status = 'done' THEN 1 ELSE 0 END), 0) AS completed_task_count,
            COALESCE(SUM(CASE WHEN kind = 'note' THEN 1 ELSE 0 END), 0) AS note_count,
            COALESCE(SUM(CASE WHEN kind = 'pin' THEN 1 ELSE 0 END), 0) AS pin_count
          FROM thread_notes
          WHERE thread_id = ${threadId}
        `,
        sql<{ readonly source_message_id: string }>`
          SELECT source_message_id
          FROM thread_notes
          WHERE thread_id = ${threadId}
            AND kind = 'pin'
            AND source_message_id IS NOT NULL
          ORDER BY created_at ASC, id ASC
        `,
      ]).pipe(
        Effect.mapError((cause) => toInternalError("Failed to summarize thread notes.", cause)),
      );
      return {
        openTaskCount: Number(rows[0]?.open_task_count ?? 0),
        needsReviewTaskCount: Number(rows[0]?.needs_review_task_count ?? 0),
        completedTaskCount: Number(rows[0]?.completed_task_count ?? 0),
        noteCount: Number(rows[0]?.note_count ?? 0),
        pinCount: Number(rows[0]?.pin_count ?? 0),
        pinnedMessageIds: pinRows.map((row) => MessageId.make(row.source_message_id)),
      };
    });

  const loadItemsAndSummary = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if (yield* isThreadSettled(threadId)) {
        return {
          threadId,
          items: [] as ReadonlyArray<ThreadNote>,
          summary: EMPTY_THREAD_NOTES_SUMMARY,
        };
      }
      const rows = yield* loadRowsForThread(threadId);
      const items = rows.map(decodeRow);
      return {
        threadId,
        items,
        summary: summarizeThreadNotes(items),
      };
    });

  const assertThreadWritable = (
    threadId: ThreadId,
    options: { readonly requireUnsettled: boolean },
  ) =>
    projectionStore.getThreadShell(threadId).pipe(
      Effect.mapError((cause) => toInternalError("Failed to read thread state.", cause)),
      Effect.flatMap((thread) => {
        if (thread === null || thread.deletedAt !== null) {
          return Effect.fail(
            new ThreadNotesError({
              code: "not_found",
              message: `Thread ${threadId} was not found.`,
            }),
          );
        }
        if (
          options.requireUnsettled &&
          (thread.settledOverride === "settled" || thread.settledAt !== null)
        ) {
          return Effect.fail(
            new ThreadNotesError({
              code: "settled_thread",
              message: "Unsettle this thread before editing notes or tasks.",
            }),
          );
        }
        return Effect.void;
      }),
    );

  const publishChange = (event: ThreadNotesChangeEvent) =>
    PubSub.publish(changesPubSub, event).pipe(Effect.asVoid);

  const createInternal = (input: {
    readonly threadId: ThreadId;
    readonly id?: ThreadNoteId;
    readonly kind: "note" | "task" | "pin";
    readonly body?: string | null;
    readonly sourceMessageId?: MessageId | null;
    readonly createdBy: ThreadNoteCreator;
  }): Effect.Effect<ThreadNoteMutationResult, ThreadNotesError> =>
    executor.withLock(
      input.threadId,
      Effect.gen(function* () {
        yield* assertThreadWritable(input.threadId, {
          requireUnsettled: true,
        });

        const sourceMessageId = input.sourceMessageId ?? null;
        if (input.kind === "pin" && sourceMessageId === null) {
          return yield* new ThreadNotesError({
            code: "invalid_input",
            message: "A pinned message requires a sourceMessageId.",
          });
        }

        const body = yield* validateBody(input.kind, input.body);
        const id = input.id ?? ThreadNoteId.make(yield* randomUuidV4);

        // Idempotent retry when client supplies a deterministic id.
        if (input.id !== undefined) {
          const existing = yield* loadRowById(input.threadId, id);
          if (existing !== null) {
            const summary = yield* loadSummary(input.threadId);
            return { item: decodeRow(existing), summary };
          }
        }

        if (input.kind === "pin" && sourceMessageId !== null) {
          const existingPins = yield* sql<ThreadNoteRow>`
            SELECT
              id, thread_id, kind, body, source_message_id, status,
              result_run_id, result_attempt_id, result_message_id,
              pending_submission_ordinal, created_by, revision, created_at, updated_at
            FROM thread_notes
            WHERE thread_id = ${input.threadId}
              AND kind = 'pin'
              AND source_message_id = ${sourceMessageId}
            LIMIT 1
          `.pipe(
            Effect.mapError((cause) => toInternalError("Failed to check existing pin.", cause)),
          );
          if (existingPins[0] !== undefined) {
            return yield* new ThreadNotesError({
              code: "duplicate_pin",
              message: "This message is already pinned.",
              latestItem: decodeRow(existingPins[0]),
            });
          }
        }

        const now = yield* nowIso;
        const status = input.kind === "task" ? "open" : null;

        yield* sql`
          INSERT INTO thread_notes (
            id,
            thread_id,
            kind,
            body,
            source_message_id,
            status,
            result_run_id,
            result_attempt_id,
            result_message_id,
            pending_submission_ordinal,
            created_by,
            revision,
            created_at,
            updated_at
          ) VALUES (
            ${id},
            ${input.threadId},
            ${input.kind},
            ${body},
            ${sourceMessageId},
            ${status},
            NULL,
            NULL,
            NULL,
            NULL,
            ${input.createdBy},
            1,
            ${now},
            ${now}
          )
        `.pipe(
          Effect.mapError((cause) =>
            isUniqueConstraintError(cause)
              ? new ThreadNotesError({
                  code: input.kind === "pin" ? "duplicate_pin" : "conflict",
                  message:
                    input.kind === "pin"
                      ? "This message is already pinned."
                      : "A note with this id already exists.",
                  cause,
                })
              : toInternalError("Failed to create thread note.", cause),
          ),
        );

        const createdRow = yield* loadRowById(input.threadId, id);
        if (createdRow === null) {
          return yield* new ThreadNotesError({
            code: "internal",
            message: "Created thread note could not be reloaded.",
          });
        }

        const item = decodeRow(createdRow);
        const summary = yield* loadSummary(input.threadId);
        yield* publishChange({ type: "upsert", threadId: input.threadId, item, summary });
        return { item, summary };
      }),
    );

  const updateForUser = (
    input: ThreadNoteUpdateInput,
  ): Effect.Effect<ThreadNoteMutationResult, ThreadNotesError> =>
    executor.withLock(
      input.threadId,
      Effect.gen(function* () {
        yield* assertThreadWritable(input.threadId, { requireUnsettled: true });
        const existingRow = yield* loadRowById(input.threadId, input.id);
        if (existingRow === null) {
          return yield* new ThreadNotesError({
            code: "not_found",
            message: "Note not found.",
          });
        }
        const current = decodeRow(existingRow);
        if (current.revision !== input.expectedRevision) {
          return yield* new ThreadNotesError({
            code: "conflict",
            message: "This note was updated elsewhere. Review the latest version.",
            latestItem: current,
          });
        }

        if (current.kind === "pin") {
          if (input.kind !== undefined || input.status !== undefined) {
            return yield* new ThreadNotesError({
              code: "invalid_input",
              message: "Pinned messages only support updating their label.",
            });
          }
          const nextBody =
            input.body !== undefined ? yield* validateBody("pin", input.body) : current.body;
          const now = yield* nowIso;
          const nextRevision = current.revision + 1;
          yield* sql`
            UPDATE thread_notes
            SET body = ${nextBody},
                revision = ${nextRevision},
                updated_at = ${now}
            WHERE id = ${input.id} AND thread_id = ${input.threadId} AND revision = ${input.expectedRevision}
          `.pipe(Effect.mapError((cause) => toInternalError("Failed to update pin.", cause)));
        } else {
          const nextKind: "note" | "task" = input.kind ?? current.kind;
          const nextBody =
            input.body !== undefined ? yield* validateBody(nextKind, input.body) : current.body;

          let nextStatus: ThreadTaskStatus | null = null;
          let nextResultRunId: string | null = existingRow.result_run_id;
          let nextResultAttemptId: string | null = existingRow.result_attempt_id;
          let nextResultMessageId: string | null = existingRow.result_message_id;
          let nextPendingOrdinal: number | null = existingRow.pending_submission_ordinal;

          if (nextKind === "note") {
            nextStatus = null;
            nextResultRunId = null;
            nextResultAttemptId = null;
            nextResultMessageId = null;
            nextPendingOrdinal = null;
          } else {
            const currentStatus: ThreadTaskStatus =
              current.kind === "task" ? current.status : "open";
            const bodyChanged = input.body !== undefined && nextBody !== current.body;
            const hasPendingSubmission =
              existingRow.result_run_id !== null && existingRow.result_message_id === null;

            if (input.status === "done") {
              nextStatus = "done";
              if (nextResultMessageId === null) {
                nextResultRunId = null;
                nextResultAttemptId = null;
                nextPendingOrdinal = null;
              }
            } else if (input.status === "needs_review") {
              // Reversible Undo of a verified task restores needs_review with its result anchor intact.
              if (
                current.kind !== "task" ||
                current.status !== "done" ||
                existingRow.result_run_id === null ||
                existingRow.result_attempt_id === null
              ) {
                return yield* new ThreadNotesError({
                  code: "invalid_input",
                  message:
                    "Only verified tasks with a recorded result can be restored to needs_review.",
                });
              }
              nextStatus = "needs_review";
            } else if (input.status === "open") {
              nextStatus = "open";
              nextResultRunId = null;
              nextResultAttemptId = null;
              nextResultMessageId = null;
              nextPendingOrdinal = null;
            } else if (current.kind === "note") {
              nextStatus = "open";
              nextResultRunId = null;
              nextResultAttemptId = null;
              nextResultMessageId = null;
              nextPendingOrdinal = null;
            } else if (bodyChanged && (currentStatus === "needs_review" || hasPendingSubmission)) {
              // Editing requirements of a submitted or pending-review task reopens it and invalidates the old anchor.
              nextStatus = "open";
              nextResultRunId = null;
              nextResultAttemptId = null;
              nextResultMessageId = null;
              nextPendingOrdinal = null;
            } else {
              nextStatus = currentStatus;
            }

            const becomesBlocking =
              nextStatus !== "done" && (current.kind !== "task" || current.status === "done");
            if (becomesBlocking) {
              yield* assertThreadWritable(input.threadId, { requireUnsettled: true });
            }
          }

          const now = yield* nowIso;
          const nextRevision = current.revision + 1;
          yield* sql`
            UPDATE thread_notes
            SET kind = ${nextKind},
                body = ${nextBody},
                status = ${nextStatus},
                result_run_id = ${nextResultRunId},
                result_attempt_id = ${nextResultAttemptId},
                result_message_id = ${nextResultMessageId},
                pending_submission_ordinal = ${nextPendingOrdinal},
                revision = ${nextRevision},
                updated_at = ${now}
            WHERE id = ${input.id} AND thread_id = ${input.threadId} AND revision = ${input.expectedRevision}
          `.pipe(Effect.mapError((cause) => toInternalError("Failed to update note.", cause)));
        }

        const updatedRow = yield* loadRowById(input.threadId, input.id);
        if (updatedRow === null) {
          return yield* new ThreadNotesError({
            code: "not_found",
            message: "Note was deleted before update completed.",
          });
        }
        const item = decodeRow(updatedRow);
        const summary = yield* loadSummary(input.threadId);
        yield* publishChange({ type: "upsert", threadId: input.threadId, item, summary });
        return { item, summary };
      }),
    );

  const deleteForUser = (
    input: ThreadNoteDeleteInput,
  ): Effect.Effect<ThreadNoteDeleteResult, ThreadNotesError> =>
    executor.withLock(
      input.threadId,
      Effect.gen(function* () {
        yield* assertThreadWritable(input.threadId, { requireUnsettled: true });
        const existingRow = yield* loadRowById(input.threadId, input.id);
        if (existingRow === null) {
          const summary = yield* loadSummary(input.threadId);
          return { id: input.id, deleted: false, summary };
        }
        const current = decodeRow(existingRow);
        if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) {
          return yield* new ThreadNotesError({
            code: "conflict",
            message: "This note was updated elsewhere. Review the latest version.",
            latestItem: current,
          });
        }

        yield* sql`
          DELETE FROM thread_notes
          WHERE id = ${input.id} AND thread_id = ${input.threadId}
        `.pipe(Effect.mapError((cause) => toInternalError("Failed to delete note.", cause)));

        const summary = yield* loadSummary(input.threadId);
        yield* publishChange({
          type: "delete",
          threadId: input.threadId,
          id: input.id,
          summary,
        });
        return { id: input.id, deleted: true, summary };
      }),
    );

  const updateForAgent = (
    input: AgentUpdateThreadNoteInput,
  ): Effect.Effect<ThreadNoteMutationResult, ThreadNotesError> =>
    executor.withLock(
      input.threadId,
      Effect.gen(function* () {
        yield* assertThreadWritable(input.threadId, { requireUnsettled: true });
        const existingRow = yield* loadRowById(input.threadId, input.id);
        if (existingRow === null) {
          return yield* new ThreadNotesError({
            code: "not_found",
            message: "Note not found in this thread.",
          });
        }
        const current = decodeRow(existingRow);
        if (current.revision !== input.expectedRevision) {
          return yield* new ThreadNotesError({
            code: "conflict",
            message: "This note changed since you last read it. Re-read with t3_notes_list.",
            latestItem: current,
          });
        }

        if (input.operation === "edit") {
          if (current.kind === "pin") {
            return yield* new ThreadNotesError({
              code: "forbidden",
              message: "Agents cannot edit pinned messages.",
            });
          }
          if (current.kind === "note" && current.createdBy !== "agent") {
            return yield* new ThreadNotesError({
              code: "forbidden",
              message: "Agents can only edit their own notes or open tasks.",
            });
          }
          if (current.kind === "task" && current.status !== "open") {
            return yield* new ThreadNotesError({
              code: "forbidden",
              message: "Agents can only edit open tasks.",
            });
          }
          const nextBody = yield* validateBody(current.kind, input.body);
          const now = yield* nowIso;
          const nextRevision = current.revision + 1;
          const clearPendingSubmission = current.kind === "task" && nextBody !== current.body;
          yield* sql`
            UPDATE thread_notes
            SET body = ${nextBody},
                result_run_id = ${clearPendingSubmission ? null : existingRow.result_run_id},
                result_attempt_id = ${clearPendingSubmission ? null : existingRow.result_attempt_id},
                result_message_id = ${clearPendingSubmission ? null : existingRow.result_message_id},
                pending_submission_ordinal = ${clearPendingSubmission ? null : existingRow.pending_submission_ordinal},
                revision = ${nextRevision},
                updated_at = ${now}
            WHERE id = ${input.id} AND thread_id = ${input.threadId} AND revision = ${input.expectedRevision}
          `.pipe(Effect.mapError((cause) => toInternalError("Failed to edit note.", cause)));
        } else {
          if (current.kind !== "task") {
            return yield* new ThreadNotesError({
              code: "invalid_input",
              message: "Only tasks can be submitted for review.",
            });
          }
          if (current.status === "done") {
            return yield* new ThreadNotesError({
              code: "forbidden",
              message: "Completed tasks cannot be modified by an agent.",
            });
          }

          const runRecords = yield* projectionStore
            .getThreadRecords(input.threadId, ["runs"])
            .pipe(
              Effect.mapError((cause) => toInternalError("Failed to inspect active run.", cause)),
            );

          const activeRun =
            input.activeRunId != null
              ? runRecords.runs.find(
                  (run) =>
                    run.id === input.activeRunId &&
                    (run.status === "running" ||
                      run.status === "starting" ||
                      run.status === "waiting") &&
                    run.activeAttemptId !== null,
                )
              : runRecords.runs.findLast(
                  (run) =>
                    (run.status === "running" ||
                      run.status === "starting" ||
                      run.status === "waiting") &&
                    run.activeAttemptId !== null,
                );

          if (activeRun === undefined || activeRun.activeAttemptId === null) {
            return yield* new ThreadNotesError({
              code: "forbidden",
              message: "Submitting a task for review requires an active agent run.",
            });
          }

          // Only inspect assistant messages from THIS run (never the full thread transcript).
          // Watermark tracks already-completed assistant messages so an in-progress streaming reply
          // that finishes after submit_for_review remains eligible while earlier completed messages are excluded.
          const activeRunItems = yield* projectionStore
            .getThreadRecords(input.threadId, ["turnItems"], {
              turnItemRunId: activeRun.id,
              turnItemTypes: ["assistant_message"],
            })
            .pipe(
              Effect.mapError((cause) =>
                toInternalError("Failed to inspect active run turn items.", cause),
              ),
            );

          const maxCompletedOrdinal = activeRunItems.turnItems.reduce(
            (max, item) =>
              item.type === "assistant_message" &&
              !item.streaming &&
              item.status === "completed" &&
              item.ordinal > max
                ? item.ordinal
                : max,
            -1,
          );

          const now = yield* nowIso;
          const nextRevision = current.revision + 1;

          yield* sql`
            UPDATE thread_notes
            SET status = 'open',
                result_run_id = ${activeRun.id},
                result_attempt_id = ${activeRun.activeAttemptId},
                result_message_id = NULL,
                pending_submission_ordinal = ${maxCompletedOrdinal},
                revision = ${nextRevision},
                updated_at = ${now}
            WHERE id = ${input.id} AND thread_id = ${input.threadId} AND revision = ${input.expectedRevision}
          `.pipe(
            Effect.mapError((cause) => toInternalError("Failed to submit task for review.", cause)),
          );
        }

        const updatedRow = yield* loadRowById(input.threadId, input.id);
        if (updatedRow === null) {
          return yield* new ThreadNotesError({
            code: "not_found",
            message: "Note was deleted before update completed.",
          });
        }
        const item = decodeRow(updatedRow);
        const summary = yield* loadSummary(input.threadId);
        yield* publishChange({ type: "upsert", threadId: input.threadId, item, summary });
        return { item, summary };
      }),
    );

  const reconcileRunSubmissions = (
    threadId: ThreadId,
    run: Pick<OrchestrationV2Run, "id" | "status" | "activeAttemptId" | "rootNodeId">,
  ): Effect.Effect<void, ThreadNotesError> =>
    Effect.gen(function* () {
      if (!isTerminalRunStatus(run.status)) return;

      const pendingRows = yield* sql<ThreadNoteRow>`
        SELECT
          id, thread_id, kind, body, source_message_id, status,
          result_run_id, result_attempt_id, result_message_id,
          pending_submission_ordinal, created_by, revision, created_at, updated_at
        FROM thread_notes
        WHERE thread_id = ${threadId}
          AND kind = 'task'
          AND status = 'open'
          AND result_run_id = ${run.id}
          AND result_message_id IS NULL
      `.pipe(
        Effect.mapError((cause) =>
          toInternalError("Failed to query pending task submissions.", cause),
        ),
      );

      if (pendingRows.length === 0) return;

      yield* executor.withLock(
        threadId,
        Effect.gen(function* () {
          let eligibleItems: ReadonlyArray<{
            readonly messageId: MessageId;
            readonly ordinal: number;
          }> = [];

          if (run.status === "completed" && run.activeAttemptId !== null) {
            const records = yield* projectionStore
              .getThreadRecords(threadId, ["nodes", "turnItems", "providerTurns"], {
                turnItemRunId: run.id,
                turnItemTypes: ["assistant_message"],
              })
              .pipe(
                Effect.mapError((cause) =>
                  toInternalError("Failed to load run assistant messages.", cause),
                ),
              );

            const nodeById = new Map(records.nodes.map((node) => [node.id, node]));
            const matchingTurns = records.providerTurns.filter(
              (turn) => turn.runAttemptId === run.activeAttemptId,
            );
            const attemptProviderTurnIds =
              matchingTurns.length > 0 ? new Set(matchingTurns.map((turn) => turn.id)) : null;

            eligibleItems = records.turnItems
              .flatMap((item) => {
                if (item.type !== "assistant_message") return [];
                if (item.runId !== run.id) return [];
                if (item.parentItemId !== null) return [];
                if (item.streaming || item.status !== "completed") return [];
                if (item.text.trim().length === 0) return [];
                if (
                  attemptProviderTurnIds !== null &&
                  item.providerTurnId !== null &&
                  !attemptProviderTurnIds.has(item.providerTurnId)
                ) {
                  return [];
                }
                if (
                  run.rootNodeId !== null &&
                  item.nodeId !== null &&
                  item.nodeId !== run.rootNodeId
                ) {
                  const node = nodeById.get(item.nodeId);
                  if (
                    node === undefined ||
                    node.rootNodeId !== run.rootNodeId ||
                    (node.parentNodeId !== null && node.parentNodeId !== run.rootNodeId)
                  ) {
                    return [];
                  }
                }
                return [{ messageId: item.messageId, ordinal: item.ordinal }];
              })
              .toSorted((a, b) => a.ordinal - b.ordinal);
          }

          const now = yield* nowIso;
          const updatedItems: Array<ThreadNote> = [];

          for (const pending of pendingRows) {
            const fresh = yield* loadRowById(threadId, ThreadNoteId.make(pending.id));
            if (
              fresh === null ||
              fresh.kind !== "task" ||
              fresh.status !== "open" ||
              fresh.revision !== pending.revision ||
              fresh.result_run_id !== run.id ||
              fresh.result_message_id !== null
            ) {
              continue;
            }

            const sameAttempt =
              run.status === "completed" &&
              run.activeAttemptId !== null &&
              fresh.result_attempt_id === run.activeAttemptId;

            const watermark = fresh.pending_submission_ordinal ?? -1;
            const resolvedMessage = sameAttempt
              ? (eligibleItems.filter((item) => item.ordinal > watermark).at(-1) ?? null)
              : null;

            const nextRevision = fresh.revision + 1;

            if (resolvedMessage !== null) {
              yield* sql`
                UPDATE thread_notes
                SET status = 'needs_review',
                    result_message_id = ${resolvedMessage.messageId},
                    pending_submission_ordinal = NULL,
                    revision = ${nextRevision},
                    updated_at = ${now}
                WHERE id = ${fresh.id}
                  AND thread_id = ${threadId}
                  AND revision = ${fresh.revision}
              `.pipe(
                Effect.mapError((cause) =>
                  toInternalError("Failed to bind task result message.", cause),
                ),
              );
            } else {
              yield* sql`
                UPDATE thread_notes
                SET result_run_id = NULL,
                    result_attempt_id = NULL,
                    result_message_id = NULL,
                    pending_submission_ordinal = NULL,
                    revision = ${nextRevision},
                    updated_at = ${now}
                WHERE id = ${fresh.id}
                  AND thread_id = ${threadId}
                  AND revision = ${fresh.revision}
              `.pipe(
                Effect.mapError((cause) =>
                  toInternalError("Failed to clear pending task submission.", cause),
                ),
              );
            }

            const updated = yield* loadRowById(threadId, ThreadNoteId.make(fresh.id));
            if (updated !== null) {
              updatedItems.push(decodeRow(updated));
            }
          }

          if (updatedItems.length > 0) {
            const summary = yield* loadSummary(threadId);
            for (const item of updatedItems) {
              yield* publishChange({ type: "upsert", threadId, item, summary });
            }
          }
        }),
      );
    });

  const reconcilePendingSubmissions = (): Effect.Effect<void, ThreadNotesError> =>
    Effect.gen(function* () {
      // Remove any leftover notes for threads that were deleted before restart.
      yield* sql`
        DELETE FROM thread_notes
        WHERE EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads t
          WHERE t.thread_id = thread_notes.thread_id
            AND t.deleted_at IS NOT NULL
        )
      `.pipe(
        Effect.mapError((cause) => toInternalError("Failed to prune deleted thread notes.", cause)),
      );

      const pendingGroups = yield* sql<{
        readonly thread_id: string;
        readonly result_run_id: string;
      }>`
        SELECT DISTINCT thread_id, result_run_id
        FROM thread_notes
        WHERE kind = 'task'
          AND status = 'open'
          AND result_run_id IS NOT NULL
          AND result_message_id IS NULL
      `.pipe(
        Effect.mapError((cause) =>
          toInternalError("Failed to list pending task submissions.", cause),
        ),
      );

      for (const group of pendingGroups) {
        const threadId = ThreadId.make(group.thread_id);
        const runId = RunId.make(group.result_run_id);
        const records = yield* projectionStore
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.mapError((cause) => toInternalError("Failed to read thread runs.", cause)));
        const run = records.runs.find((candidate) => candidate.id === runId);
        if (run === undefined) {
          yield* reconcileRunSubmissions(threadId, {
            id: runId,
            status: "failed",
            activeAttemptId: null,
            rootNodeId: null,
          });
        } else if (isTerminalRunStatus(run.status)) {
          yield* reconcileRunSubmissions(threadId, run);
        }
      }
    });

  const deleteForThread = (threadId: ThreadId): Effect.Effect<void, ThreadNotesError> =>
    executor.withLock(
      threadId,
      Effect.gen(function* () {
        yield* sql`DELETE FROM thread_notes WHERE thread_id = ${threadId}`.pipe(
          Effect.mapError((cause) => toInternalError("Failed to delete notes for thread.", cause)),
        );
        yield* publishChange({
          type: "snapshot",
          threadId,
          items: [],
          summary: EMPTY_THREAD_NOTES_SUMMARY,
        });
      }),
    );

  const publishVisibilitySnapshot = (threadId: ThreadId) =>
    loadItemsAndSummary(threadId).pipe(
      Effect.flatMap((snapshot) =>
        publishChange({
          type: "snapshot",
          threadId,
          items: snapshot.items,
          summary: snapshot.summary,
        }),
      ),
    );

  // Capture high-water sequence before startup reconciliation so live streams never replay historical events.
  const highWaterSequence = yield* eventSink.latestSequence().pipe(Effect.orElseSucceed(() => 0));

  yield* reconcilePendingSubmissions().pipe(Effect.ignoreCause({ log: true }));

  yield* eventSink
    .stream({ eventType: "run.updated", afterSequence: highWaterSequence, bounded: false })
    .pipe(
      Stream.runForEach((stored) =>
        stored.event.type === "run.updated" && isTerminalRunStatus(stored.event.payload.status)
          ? reconcileRunSubmissions(stored.event.threadId, stored.event.payload).pipe(
              Effect.ignoreCause({ log: true }),
            )
          : Effect.void,
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );

  yield* eventSink
    .stream({ eventType: "thread.deleted", afterSequence: highWaterSequence, bounded: false })
    .pipe(
      Stream.runForEach((stored) =>
        stored.event.type === "thread.deleted"
          ? deleteForThread(stored.event.threadId).pipe(Effect.ignoreCause({ log: true }))
          : Effect.void,
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );

  // Settling softly clears notes across all connected clients; Undo / unsettle restores them.
  for (const eventType of ["thread.settled", "thread.unsettled", "thread.pinned"] as const) {
    yield* eventSink.stream({ eventType, afterSequence: highWaterSequence, bounded: false }).pipe(
      Stream.runForEach((stored) =>
        publishVisibilitySnapshot(stored.event.threadId).pipe(Effect.ignoreCause({ log: true })),
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );
  }

  const list = (threadId: ThreadId) => loadItemsAndSummary(threadId);

  const getPendingCounts = (threadId: ThreadId) =>
    projectionStore
      .getPendingNoteTaskCounts(threadId)
      .pipe(Effect.mapError((cause) => toInternalError("Failed to count pending tasks.", cause)));

  const subscribe = ({
    threadId,
    view,
  }: {
    readonly threadId: ThreadId;
    readonly view: ThreadNotesSubscribeView;
  }): Stream.Stream<ThreadNotesStreamItem, ThreadNotesError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changesPubSub);

        let firstEvent: ThreadNotesStreamItem;
        if (view === "summary") {
          firstEvent = {
            type: "summary",
            threadId,
            summary: yield* loadSummary(threadId),
          };
        } else {
          const initial = yield* loadItemsAndSummary(threadId);
          firstEvent = {
            type: "snapshot",
            threadId,
            items: initial.items,
            summary: initial.summary,
          };
        }

        const liveStream = Stream.fromSubscription(subscription).pipe(
          Stream.filter((event) => event.threadId === threadId),
          Stream.map((event): ThreadNotesStreamItem => {
            if (view === "summary") {
              return { type: "summary", threadId, summary: event.summary };
            }
            if (event.type === "upsert") {
              return { type: "upsert", threadId, item: event.item, summary: event.summary };
            }
            if (event.type === "delete") {
              return { type: "delete", threadId, id: event.id, summary: event.summary };
            }
            return {
              type: "snapshot",
              threadId,
              items: event.items,
              summary: event.summary,
            };
          }),
        );

        return Stream.concat(Stream.succeed(firstEvent), liveStream);
      }),
    );

  return ThreadNotesService.of({
    list,
    getPendingCounts,
    subscribe,
    createForUser: (input) => createInternal({ ...input, createdBy: "user" }),
    updateForUser,
    deleteForUser,
    createForAgent: (input) => createInternal({ ...input, createdBy: "agent" }),
    updateForAgent,
    deleteForThread,
    reconcileRunSubmissions,
    reconcilePendingSubmissions,
  });
});

export const layer = Layer.effect(ThreadNotesService, make);
