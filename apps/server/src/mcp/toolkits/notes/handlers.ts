import {
  OrchestratorMcpFailure,
  threadNoteBlocksSettlement,
  type ThreadNotesError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadNotes from "../../../notes/ThreadNotesService.ts";
import { readCaller, readMutationCaller } from "../../threadAccess.ts";
import { NotesToolkit } from "./tools.ts";

function mapNotesError(error: ThreadNotesError): OrchestratorMcpFailure {
  switch (error.code) {
    case "not_found":
      return new OrchestratorMcpFailure({ code: "task_not_found", message: error.message });
    case "forbidden":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "conflict":
    case "settled_thread":
    case "duplicate_pin":
    case "invalid_input":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    default:
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
}

export const NotesToolkitHandlersLive = NotesToolkit.toLayer({
  t3_notes_list: (input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const notes = yield* ThreadNotes.ThreadNotesService;
      const result = yield* notes.list(caller.id).pipe(Effect.mapError(mapNotesError));
      const items = input.openOnly ? result.items.filter(threadNoteBlocksSettlement) : result.items;
      return { items, summary: result.summary };
    }),

  t3_notes_add: (input) =>
    Effect.gen(function* () {
      const { caller } = yield* readMutationCaller();
      if (caller.interactionMode === "plan") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Adding notes or tasks is disabled in read-only plan mode.",
        });
      }
      const notes = yield* ThreadNotes.ThreadNotesService;
      return yield* notes
        .createForAgent({
          threadId: caller.id,
          kind: input.kind,
          body: input.body,
        })
        .pipe(Effect.mapError(mapNotesError));
    }),

  t3_notes_update: (input) =>
    Effect.gen(function* () {
      const { caller } = yield* readMutationCaller();
      if (caller.interactionMode === "plan") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Updating notes or tasks is disabled in read-only plan mode.",
        });
      }
      const notes = yield* ThreadNotes.ThreadNotesService;
      if (input.operation === "edit") {
        if (input.body === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "operation 'edit' requires a non-empty body.",
          });
        }
        return yield* notes
          .updateForAgent({
            operation: "edit",
            threadId: caller.id,
            id: input.id,
            expectedRevision: input.expectedRevision,
            body: input.body,
          })
          .pipe(Effect.mapError(mapNotesError));
      }

      return yield* notes
        .updateForAgent({
          operation: "submit_for_review",
          threadId: caller.id,
          id: input.id,
          expectedRevision: input.expectedRevision,
          activeRunId: caller.activeRunId,
        })
        .pipe(Effect.mapError(mapNotesError));
    }),
});
