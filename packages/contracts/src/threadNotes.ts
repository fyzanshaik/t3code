import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  RunAttemptId,
  RunId,
  ThreadId,
  ThreadNoteId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const MAX_THREAD_NOTE_BODY_LENGTH = 16_000;
export const MAX_THREAD_PIN_LABEL_LENGTH = 500;

export const ThreadNoteCreator = Schema.Literals(["user", "agent"]);
export type ThreadNoteCreator = typeof ThreadNoteCreator.Type;

export const ThreadTaskStatus = Schema.Literals(["open", "needs_review", "done"]);
export type ThreadTaskStatus = typeof ThreadTaskStatus.Type;

export const ThreadNoteKind = Schema.Literals(["note", "task", "pin"]);
export type ThreadNoteKind = typeof ThreadNoteKind.Type;

export const ThreadNoteResultAnchor = Schema.Struct({
  runId: RunId,
  attemptId: RunAttemptId,
  messageId: Schema.NullOr(MessageId),
});
export type ThreadNoteResultAnchor = typeof ThreadNoteResultAnchor.Type;

const ThreadNoteBaseFields = {
  id: ThreadNoteId,
  threadId: ThreadId,
  createdBy: ThreadNoteCreator,
  revision: PositiveInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
} as const;

export const ThreadNoteTextItem = Schema.Struct({
  ...ThreadNoteBaseFields,
  kind: Schema.Literal("note"),
  body: Schema.String,
  sourceMessageId: Schema.NullOr(MessageId),
});
export type ThreadNoteTextItem = typeof ThreadNoteTextItem.Type;

export const ThreadNoteTaskItem = Schema.Struct({
  ...ThreadNoteBaseFields,
  kind: Schema.Literal("task"),
  body: Schema.String,
  sourceMessageId: Schema.NullOr(MessageId),
  status: ThreadTaskStatus,
  result: Schema.NullOr(ThreadNoteResultAnchor),
});
export type ThreadNoteTaskItem = typeof ThreadNoteTaskItem.Type;

export const ThreadNotePinItem = Schema.Struct({
  ...ThreadNoteBaseFields,
  kind: Schema.Literal("pin"),
  sourceMessageId: MessageId,
  body: Schema.NullOr(Schema.String),
});
export type ThreadNotePinItem = typeof ThreadNotePinItem.Type;

export const ThreadNote = Schema.Union([ThreadNoteTextItem, ThreadNoteTaskItem, ThreadNotePinItem]);
export type ThreadNote = typeof ThreadNote.Type;

export const ThreadNotesPendingCounts = Schema.Struct({
  openTaskCount: NonNegativeInt,
  needsReviewTaskCount: NonNegativeInt,
});
export type ThreadNotesPendingCounts = typeof ThreadNotesPendingCounts.Type;

export const ThreadNotesSummary = Schema.Struct({
  openTaskCount: NonNegativeInt,
  needsReviewTaskCount: NonNegativeInt,
  completedTaskCount: NonNegativeInt,
  noteCount: NonNegativeInt,
  pinCount: NonNegativeInt,
  pinnedMessageIds: Schema.optionalKey(Schema.Array(MessageId)),
});
export type ThreadNotesSummary = typeof ThreadNotesSummary.Type;

export const EMPTY_THREAD_NOTES_SUMMARY: ThreadNotesSummary = {
  openTaskCount: 0,
  needsReviewTaskCount: 0,
  completedTaskCount: 0,
  noteCount: 0,
  pinCount: 0,
  pinnedMessageIds: [],
};

/** Only unfinished tasks block settling a thread; ordinary notes and pins never do. */
export function threadNoteBlocksSettlement(item: ThreadNote): boolean {
  return item.kind === "task" && item.status !== "done";
}

export function extractSettlementBlockedByNotes(value: unknown): ThreadNotesPendingCounts | null {
  if (typeof value !== "object" || value === null || !("settlementBlockedByNotes" in value)) {
    return null;
  }
  const candidate = value.settlementBlockedByNotes;
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    "openTaskCount" in candidate &&
    "needsReviewTaskCount" in candidate &&
    typeof candidate.openTaskCount === "number" &&
    typeof candidate.needsReviewTaskCount === "number"
  ) {
    return {
      openTaskCount: candidate.openTaskCount,
      needsReviewTaskCount: candidate.needsReviewTaskCount,
    };
  }
  return null;
}

const THREAD_NOTE_TASK_PREFIX_PATTERN = /^(?:[-*]\s*)?\[\s*\]\s(.*)$/s;

/** If `value` begins with `[] ` or `- [ ] `, returns the remaining task body. */
export function parseThreadNoteTaskPrefix(value: string): string | null {
  const match = THREAD_NOTE_TASK_PREFIX_PATTERN.exec(value);
  return match ? (match[1] ?? "") : null;
}

export function formatThreadNotesPendingSummary(
  openTaskCount: number,
  needsReviewTaskCount: number,
): string {
  if (openTaskCount > 0 && needsReviewTaskCount > 0) {
    return `${openTaskCount} open · ${needsReviewTaskCount} to verify`;
  }
  if (needsReviewTaskCount > 0) {
    return `${needsReviewTaskCount} to verify`;
  }
  if (openTaskCount > 0) {
    return `${openTaskCount} open`;
  }
  return "";
}

export function formatSettlementBlockedByNotes(counts: ThreadNotesPendingCounts): {
  readonly title: string;
  readonly description: string;
} {
  const total = counts.openTaskCount + counts.needsReviewTaskCount;
  const parts: string[] = [];
  if (counts.openTaskCount > 0) parts.push(`${counts.openTaskCount} open`);
  if (counts.needsReviewTaskCount > 0) {
    parts.push(`${counts.needsReviewTaskCount} ready to verify`);
  }
  return {
    title: `${total} task${total === 1 ? "" : "s"} still need attention`,
    description: parts.join(" · "),
  };
}

export function summarizeThreadNotes(items: ReadonlyArray<ThreadNote>): ThreadNotesSummary {
  let openTaskCount = 0;
  let needsReviewTaskCount = 0;
  let completedTaskCount = 0;
  let noteCount = 0;
  let pinCount = 0;
  const pinnedMessageIds: Array<MessageId> = [];

  for (const item of items) {
    if (item.kind === "note") {
      noteCount += 1;
    } else if (item.kind === "pin") {
      pinCount += 1;
      pinnedMessageIds.push(item.sourceMessageId);
    } else if (item.status === "open") {
      openTaskCount += 1;
    } else if (item.status === "needs_review") {
      needsReviewTaskCount += 1;
    } else {
      completedTaskCount += 1;
    }
  }

  return {
    openTaskCount,
    needsReviewTaskCount,
    completedTaskCount,
    noteCount,
    pinCount,
    pinnedMessageIds,
  };
}

export function partitionThreadNotes(items: ReadonlyArray<ThreadNote>): {
  readonly pendingTasks: Array<ThreadNoteTaskItem>;
  readonly completedTasks: Array<ThreadNoteTaskItem>;
  readonly pins: Array<ThreadNotePinItem>;
  readonly notes: Array<ThreadNoteTextItem>;
} {
  const pendingTasks: Array<ThreadNoteTaskItem> = [];
  const completedTasks: Array<ThreadNoteTaskItem> = [];
  const pins: Array<ThreadNotePinItem> = [];
  const notes: Array<ThreadNoteTextItem> = [];

  for (const item of items) {
    if (item.kind === "task") {
      if (item.status === "done") {
        completedTasks.push(item);
      } else {
        pendingTasks.push(item);
      }
    } else if (item.kind === "pin") {
      pins.push(item);
    } else {
      notes.push(item);
    }
  }

  return { pendingTasks, completedTasks, pins, notes };
}

export const ThreadNotesListInput = Schema.Struct({
  threadId: ThreadId,
});
export type ThreadNotesListInput = typeof ThreadNotesListInput.Type;

export const ThreadNotesListResult = Schema.Struct({
  threadId: ThreadId,
  items: Schema.Array(ThreadNote),
  summary: ThreadNotesSummary,
});
export type ThreadNotesListResult = typeof ThreadNotesListResult.Type;

export const ThreadNotesSubscribeView = Schema.Literals(["summary", "items"]);
export type ThreadNotesSubscribeView = typeof ThreadNotesSubscribeView.Type;

export const ThreadNotesSubscribeInput = Schema.Struct({
  threadId: ThreadId,
  view: ThreadNotesSubscribeView,
});
export type ThreadNotesSubscribeInput = typeof ThreadNotesSubscribeInput.Type;

export const ThreadNotesStreamItem = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("summary"),
    threadId: ThreadId,
    summary: ThreadNotesSummary,
  }),
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    threadId: ThreadId,
    items: Schema.Array(ThreadNote),
    summary: ThreadNotesSummary,
  }),
  Schema.Struct({
    type: Schema.Literal("upsert"),
    threadId: ThreadId,
    item: ThreadNote,
    summary: ThreadNotesSummary,
  }),
  Schema.Struct({
    type: Schema.Literal("delete"),
    threadId: ThreadId,
    id: ThreadNoteId,
    summary: ThreadNotesSummary,
  }),
]);
export type ThreadNotesStreamItem = typeof ThreadNotesStreamItem.Type;

export const ThreadNoteCreateInput = Schema.Struct({
  threadId: ThreadId,
  id: Schema.optionalKey(ThreadNoteId),
  kind: ThreadNoteKind,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sourceMessageId: Schema.optionalKey(Schema.NullOr(MessageId)),
});
export type ThreadNoteCreateInput = typeof ThreadNoteCreateInput.Type;

export const ThreadNoteUpdateInput = Schema.Struct({
  threadId: ThreadId,
  id: ThreadNoteId,
  expectedRevision: PositiveInt,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  kind: Schema.optionalKey(Schema.Literals(["note", "task"])),
  status: Schema.optionalKey(Schema.Literals(["open", "needs_review", "done"])),
});
export type ThreadNoteUpdateInput = typeof ThreadNoteUpdateInput.Type;

export const ThreadNoteDeleteInput = Schema.Struct({
  threadId: ThreadId,
  id: ThreadNoteId,
  expectedRevision: Schema.optionalKey(PositiveInt),
});
export type ThreadNoteDeleteInput = typeof ThreadNoteDeleteInput.Type;

export const ThreadNoteMutationResult = Schema.Struct({
  item: ThreadNote,
  summary: ThreadNotesSummary,
});
export type ThreadNoteMutationResult = typeof ThreadNoteMutationResult.Type;

export const ThreadNoteDeleteResult = Schema.Struct({
  id: ThreadNoteId,
  deleted: Schema.Boolean,
  summary: ThreadNotesSummary,
});
export type ThreadNoteDeleteResult = typeof ThreadNoteDeleteResult.Type;

export const ThreadNotesErrorCode = Schema.Literals([
  "not_found",
  "conflict",
  "settled_thread",
  "duplicate_pin",
  "forbidden",
  "invalid_input",
  "internal",
]);
export type ThreadNotesErrorCode = typeof ThreadNotesErrorCode.Type;

export class ThreadNotesError extends Schema.TaggedError<ThreadNotesError>()("ThreadNotesError", {
  code: ThreadNotesErrorCode,
  message: TrimmedNonEmptyString,
  latestItem: Schema.optionalKey(Schema.NullOr(ThreadNote)),
  cause: Schema.optional(Schema.Defect()),
}) {}
