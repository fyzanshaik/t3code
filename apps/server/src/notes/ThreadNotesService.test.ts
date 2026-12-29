import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  ThreadNoteId,
  ThreadNotesError,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ThreadNotesService from "./ThreadNotesService.ts";

interface MockThreadState {
  settled: boolean;
  runs: Array<{
    readonly id: RunId;
    readonly status:
      | "running"
      | "completed"
      | "failed"
      | "interrupted"
      | "cancelled"
      | "rolled_back";
    readonly activeAttemptId: RunAttemptId | null;
    readonly rootNodeId: NodeId | null;
  }>;
  nodes: Array<{
    readonly id: NodeId;
    readonly parentNodeId: NodeId | null;
    readonly rootNodeId: NodeId;
    readonly kind: "root_turn" | "assistant_message" | "subagent";
  }>;
  providerTurns: Array<{
    readonly id: ProviderTurnId;
    readonly runAttemptId: RunAttemptId;
  }>;
  turnItems: Array<{
    readonly id: TurnItemId;
    readonly runId: RunId;
    readonly nodeId: NodeId | null;
    readonly providerTurnId: ProviderTurnId | null;
    readonly messageId: MessageId;
    readonly ordinal: number;
    readonly text: string;
    readonly streaming: boolean;
    readonly status: "completed" | "running";
  }>;
}

const makeTestLayer = (stateRef: Ref.Ref<MockThreadState>, threadId: ThreadId) => {
  const mockProjection = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadShell: (requestedThreadId) =>
      Effect.gen(function* () {
        if (requestedThreadId !== threadId) return null;
        const state = yield* Ref.get(stateRef);
        return {
          id: threadId,
          projectId: ProjectId.make("project:test"),
          deletedAt: null,
          settledOverride: state.settled ? "settled" : null,
          settledAt: state.settled ? DateTime.makeUnsafe("2026-12-28T00:00:00.000Z") : null,
        } as never;
      }),
    getThreadRecords: (requestedThreadId) =>
      Effect.gen(function* () {
        if (requestedThreadId !== threadId) {
          return { runs: [], nodes: [], turnItems: [], providerTurns: [] } as never;
        }
        const state = yield* Ref.get(stateRef);
        return {
          runs: state.runs,
          nodes: state.nodes,
          providerTurns: state.providerTurns,
          turnItems: state.turnItems.map((item) => ({
            type: "assistant_message",
            id: item.id,
            threadId,
            runId: item.runId,
            nodeId: item.nodeId,
            providerThreadId: null,
            providerTurnId: item.providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: item.ordinal,
            status: item.status,
            title: null,
            startedAt: null,
            completedAt: null,
            updatedAt: DateTime.makeUnsafe("2026-12-28T00:00:00.000Z"),
            messageId: item.messageId,
            text: item.text,
            streaming: item.streaming,
          })),
        } as never;
      }),
    getPendingNoteTaskCounts: () => Effect.succeed({ openTaskCount: 0, needsReviewTaskCount: 0 }),
  });

  const mockEventSink = Layer.mock(EventSink.EventSinkV2)({
    latestSequence: () => Effect.succeed(0),
    stream: () => Stream.empty,
  });

  return ThreadNotesService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        SqlitePersistenceMemory,
        ThreadCommandExecutor.layer,
        mockProjection,
        mockEventSink,
      ),
    ),
  );
};

it.effect("supports notes, tasks, unique pins, revision CAS conflicts, and summary counts", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:notes-1");
    const stateRef = yield* Ref.make<MockThreadState>({
      settled: false,
      runs: [],
      nodes: [],
      providerTurns: [],
      turnItems: [],
    });

    yield* Effect.gen(function* () {
      const service = yield* ThreadNotesService.ThreadNotesService;

      const noteId = ThreadNoteId.make("note:idempotent-1");
      const createdNote = yield* service.createForUser({
        threadId,
        id: noteId,
        kind: "note",
        body: "SQLite WAL mode enabled",
        sourceMessageId: MessageId.make("msg:10"),
      });
      assert.equal(createdNote.item.kind, "note");
      assert.equal(createdNote.summary.noteCount, 1);

      // Idempotent retry with same client-generated ID returns existing item.
      const retried = yield* service.createForUser({
        threadId,
        id: noteId,
        kind: "note",
        body: "SQLite WAL mode enabled",
      });
      assert.equal(retried.item.id, createdNote.item.id);
      assert.equal(retried.item.revision, 1);

      const createdTask = yield* service.createForUser({
        threadId,
        kind: "task",
        body: "Verify reconnect backoff",
      });
      assert.equal(createdTask.item.kind, "task");

      const pinned = yield* service.createForUser({
        threadId,
        kind: "pin",
        sourceMessageId: MessageId.make("msg:10"),
        body: "Original decision",
      });
      assert.equal(pinned.item.kind, "pin");

      const dupPinError = yield* Effect.flip(
        service.createForUser({
          threadId,
          kind: "pin",
          sourceMessageId: MessageId.make("msg:10"),
        }),
      );
      assert.instanceOf(dupPinError, ThreadNotesError);
      assert.equal(dupPinError.code, "duplicate_pin");

      const updatedTask = yield* service.updateForUser({
        threadId,
        id: createdTask.item.id,
        expectedRevision: 1,
        body: "Verify reconnect backoff on Tailscale",
      });
      assert.equal(updatedTask.item.revision, 2);

      const conflict = yield* Effect.flip(
        service.updateForUser({
          threadId,
          id: createdTask.item.id,
          expectedRevision: 1,
          body: "Stale edit",
        }),
      );
      assert.equal(conflict.code, "conflict");
      assert.equal(conflict.latestItem?.revision, 2);

      const converted = yield* service.updateForUser({
        threadId,
        id: createdTask.item.id,
        expectedRevision: 2,
        kind: "note",
      });
      assert.equal(converted.item.kind, "note");
      assert.equal(converted.summary.openTaskCount, 0);
      assert.equal(converted.summary.noteCount, 2);
    }).pipe(Effect.provide(makeTestLayer(stateRef, threadId)));
  }),
);

it.effect(
  "binds realistic distinct assistant-node replies, rejects pre-submission replies, clears on edit/cancel, and guards settled threads",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:notes-2");
      const runId = RunId.make("run:1");
      const attemptId = RunAttemptId.make("attempt:1");
      const rootNodeId = NodeId.make("node:root");
      const earlierNodeId = NodeId.make("node:assistant-1");
      const finalNodeId = NodeId.make("node:assistant-2");
      const subagentNodeId = NodeId.make("node:subagent");
      const subagentMsgNodeId = NodeId.make("node:subagent-msg");
      const providerTurnId = ProviderTurnId.make("pturn:1");

      const stateRef = yield* Ref.make<MockThreadState>({
        settled: false,
        runs: [{ id: runId, status: "running", activeAttemptId: attemptId, rootNodeId }],
        nodes: [
          { id: rootNodeId, parentNodeId: null, rootNodeId, kind: "root_turn" },
          { id: earlierNodeId, parentNodeId: rootNodeId, rootNodeId, kind: "assistant_message" },
          { id: finalNodeId, parentNodeId: rootNodeId, rootNodeId, kind: "assistant_message" },
          { id: subagentNodeId, parentNodeId: rootNodeId, rootNodeId, kind: "subagent" },
          {
            id: subagentMsgNodeId,
            parentNodeId: subagentNodeId,
            rootNodeId,
            kind: "assistant_message",
          },
        ],
        providerTurns: [{ id: providerTurnId, runAttemptId: attemptId }],
        turnItems: [
          {
            id: TurnItemId.make("ti:1"),
            runId,
            nodeId: earlierNodeId,
            providerTurnId,
            messageId: MessageId.make("msg:earlier"),
            ordinal: 1,
            text: "Starting investigation...",
            streaming: false,
            status: "completed",
          },
        ],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadNotesService.ThreadNotesService;

        // 1. Distinct provider assistant node resolves properly on run completion.
        const task1 = yield* service.createForAgent({
          threadId,
          kind: "task",
          body: "Add regression test for resume cap",
        });

        const submitted1 = yield* service.updateForAgent({
          operation: "submit_for_review",
          threadId,
          id: task1.item.id,
          expectedRevision: 1,
          activeRunId: runId,
        });
        assert.equal(submitted1.item.kind, "task");
        if (submitted1.item.kind === "task") {
          assert.equal(submitted1.item.status, "open");
          assert.deepEqual(submitted1.item.result, { runId, attemptId, messageId: null });
        }

        // 2. Editing a pending submitted task invalidates its pending submission anchor.
        const taskEditedMidRun = yield* service.createForAgent({
          threadId,
          kind: "task",
          body: "Original requirement",
        });
        const subEdited = yield* service.updateForAgent({
          operation: "submit_for_review",
          threadId,
          id: taskEditedMidRun.item.id,
          expectedRevision: 1,
          activeRunId: runId,
        });
        const updatedReq = yield* service.updateForUser({
          threadId,
          id: taskEditedMidRun.item.id,
          expectedRevision: subEdited.item.revision,
          body: "Changed requirement before run finishes",
        });
        assert.equal(updatedReq.item.kind, "task");
        if (updatedReq.item.kind === "task") {
          assert.equal(updatedReq.item.result, null);
        }

        // Final top-level reply (distinct nodeId under rootNodeId) + a subagent reply arrive.
        yield* Ref.update(stateRef, (state) => ({
          ...state,
          runs: [
            { id: runId, status: "completed" as const, activeAttemptId: attemptId, rootNodeId },
          ],
          turnItems: [
            ...state.turnItems,
            {
              id: TurnItemId.make("ti:2"),
              runId,
              nodeId: finalNodeId,
              providerTurnId,
              messageId: MessageId.make("msg:final-answer"),
              ordinal: 4,
              text: "Added the regression test and verified it passes.",
              streaming: false,
              status: "completed" as const,
            },
            {
              id: TurnItemId.make("ti:3"),
              runId,
              nodeId: subagentMsgNodeId,
              providerTurnId,
              messageId: MessageId.make("msg:subagent-reply"),
              ordinal: 5,
              text: "Subagent message must not win",
              streaming: false,
              status: "completed" as const,
            },
          ],
        }));

        yield* service.reconcileRunSubmissions(threadId, {
          id: runId,
          status: "completed",
          activeAttemptId: attemptId,
          rootNodeId,
        });

        const listed = yield* service.list(threadId);
        const resolved1 = listed.items.find((item) => item.id === task1.item.id);
        assert.equal(resolved1?.kind, "task");
        if (resolved1?.kind === "task") {
          assert.equal(resolved1.status, "needs_review");
          assert.equal(resolved1.result?.messageId, MessageId.make("msg:final-answer"));
        }

        // Edited task stayed open with null result.
        const resolvedEdited = listed.items.find((item) => item.id === taskEditedMidRun.item.id);
        if (resolvedEdited?.kind === "task") {
          assert.equal(resolvedEdited.status, "open");
          assert.equal(resolvedEdited.result, null);
        }

        // 3. Pre-submission-only run leaves task open and clears anchor (never binds earlier message).
        const run2Id = RunId.make("run:2");
        const attempt2Id = RunAttemptId.make("attempt:2");
        yield* Ref.update(stateRef, (state) => ({
          ...state,
          runs: [
            ...state.runs,
            { id: run2Id, status: "running" as const, activeAttemptId: attempt2Id, rootNodeId },
          ],
          turnItems: [
            ...state.turnItems,
            {
              id: TurnItemId.make("ti:4"),
              runId: run2Id,
              nodeId: earlierNodeId,
              providerTurnId: null,
              messageId: MessageId.make("msg:pre-only"),
              ordinal: 1,
              text: "Checking...",
              streaming: false,
              status: "completed" as const,
            },
          ],
        }));

        const taskPreOnly = yield* service.createForAgent({
          threadId,
          kind: "task",
          body: "No reply after submit",
        });
        yield* service.updateForAgent({
          operation: "submit_for_review",
          threadId,
          id: taskPreOnly.item.id,
          expectedRevision: 1,
          activeRunId: run2Id,
        });
        yield* service.reconcileRunSubmissions(threadId, {
          id: run2Id,
          status: "completed",
          activeAttemptId: attempt2Id,
          rootNodeId,
        });
        const afterPreOnly = (yield* service.list(threadId)).items.find(
          (i) => i.id === taskPreOnly.item.id,
        );
        if (afterPreOnly?.kind === "task") {
          assert.equal(afterPreOnly.status, "open");
          assert.equal(afterPreOnly.result, null);
        }

        // 4. Cancelled run clears pending anchor.
        const run3Id = RunId.make("run:3");
        const attempt3Id = RunAttemptId.make("attempt:3");
        yield* Ref.update(stateRef, (state) => ({
          ...state,
          runs: [
            ...state.runs,
            { id: run3Id, status: "running" as const, activeAttemptId: attempt3Id, rootNodeId },
          ],
        }));
        const taskCancelled = yield* service.createForAgent({
          threadId,
          kind: "task",
          body: "Cancelled run task",
        });
        yield* service.updateForAgent({
          operation: "submit_for_review",
          threadId,
          id: taskCancelled.item.id,
          expectedRevision: 1,
          activeRunId: run3Id,
        });
        yield* service.reconcileRunSubmissions(threadId, {
          id: run3Id,
          status: "cancelled",
          activeAttemptId: attempt3Id,
          rootNodeId,
        });
        const afterCancel = (yield* service.list(threadId)).items.find(
          (i) => i.id === taskCancelled.item.id,
        );
        if (afterCancel?.kind === "task") {
          assert.equal(afterCancel.status, "open");
          assert.equal(afterCancel.result, null);
        }

        // 5. Verification Undo restores needs_review with its result anchor intact; Reopen clears it.
        const beforeVerify = (yield* service.list(threadId)).items.find(
          (i) => i.id === task1.item.id,
        );
        assert.equal(beforeVerify?.kind, "task");
        if (beforeVerify?.kind === "task") {
          assert.equal(beforeVerify.status, "needs_review");
          const verified = yield* service.updateForUser({
            threadId,
            id: beforeVerify.id,
            expectedRevision: beforeVerify.revision,
            status: "done",
          });
          assert.equal(verified.item.kind, "task");
          if (verified.item.kind === "task") {
            assert.equal(verified.item.status, "done");
            assert.deepEqual(verified.item.result, beforeVerify.result);
          }

          const undone = yield* service.updateForUser({
            threadId,
            id: verified.item.id,
            expectedRevision: verified.item.revision,
            status: "needs_review",
          });
          assert.equal(undone.item.kind, "task");
          if (undone.item.kind === "task") {
            assert.equal(undone.item.status, "needs_review");
            assert.deepEqual(undone.item.result, beforeVerify.result);
          }

          const reopened = yield* service.updateForUser({
            threadId,
            id: undone.item.id,
            expectedRevision: undone.item.revision,
            status: "open",
          });
          assert.equal(reopened.item.kind, "task");
          if (reopened.item.kind === "task") {
            assert.equal(reopened.item.status, "open");
            assert.equal(reopened.item.result, null);
          }
        }

        // 6. Settling softly clears notes/tasks/pins and rejects writes; unsettling restores them.
        const countBeforeSettle = (yield* service.list(threadId)).items.length;
        assert.isAbove(countBeforeSettle, 0);

        yield* Ref.update(stateRef, (state) => ({ ...state, settled: true }));
        const whileSettled = yield* service.list(threadId);
        assert.equal(whileSettled.items.length, 0);
        assert.equal(whileSettled.summary.openTaskCount, 0);
        assert.equal(whileSettled.summary.noteCount, 0);
        assert.deepEqual(whileSettled.summary.pinnedMessageIds, []);

        const settledTaskAdd = yield* Effect.flip(
          service.createForUser({
            threadId,
            kind: "task",
            body: "Should fail on settled thread",
          }),
        );
        assert.equal(settledTaskAdd.code, "settled_thread");

        const settledNoteAdd = yield* Effect.flip(
          service.createForUser({
            threadId,
            kind: "note",
            body: "Should also fail while settled",
          }),
        );
        assert.equal(settledNoteAdd.code, "settled_thread");

        // Unsettle (or Undo settle) restores all notes and tasks cleanly.
        yield* Ref.update(stateRef, (state) => ({ ...state, settled: false }));
        const afterUnsettle = yield* service.list(threadId);
        assert.equal(afterUnsettle.items.length, countBeforeSettle);
      }).pipe(Effect.provide(makeTestLayer(stateRef, threadId)));
    }),
);
