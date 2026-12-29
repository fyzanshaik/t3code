import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  formatThreadNotesPendingSummary,
  parseThreadNoteTaskPrefix,
  partitionThreadNotes,
  ThreadId,
  ThreadNoteId,
  ThreadNotesError,
  type ThreadNote,
} from "@t3tools/contracts";
import type { StaticScreenProps } from "@react-navigation/native";
import * as Schema from "effect/Schema";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

type ThreadNotesRouteScreenProps = StaticScreenProps<{
  environmentId: string;
  threadId: string;
}>;

const isThreadNotesError = Schema.is(ThreadNotesError);

export function ThreadNotesRouteScreen(props: ThreadNotesRouteScreenProps) {
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const supported = serverConfigs.get(environmentId)?.environment.capabilities.threadNotes === true;

  const notesQuery = useEnvironmentQuery(
    supported
      ? serverEnvironment.threadNotesItemsLive({
          environmentId,
          input: { threadId, view: "items" },
        })
      : null,
  );
  const createNote = useAtomCommand(serverEnvironment.createThreadNote, {
    label: "mobile thread notes create",
  });
  const updateNote = useAtomCommand(serverEnvironment.updateThreadNote, {
    label: "mobile thread notes update",
  });
  const deleteNote = useAtomCommand(serverEnvironment.deleteThreadNote, {
    label: "mobile thread notes delete",
  });

  const [draftKind, setDraftKind] = useState<"note" | "task">("note");
  const [draft, setDraft] = useState("");
  const draftRef = useRef("");
  const [submitting, setSubmitting] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);

  const items = notesQuery.data?.items ?? [];
  const { pendingTasks, completedTasks } = useMemo(() => partitionThreadNotes(items), [items]);
  const visibleItems = useMemo(
    () =>
      showCompleted
        ? items
        : items.filter((item) => !(item.kind === "task" && item.status === "done")),
    [items, showCompleted],
  );

  const openTaskCount = pendingTasks.filter((task) => task.status === "open").length;
  const needsReviewTaskCount = pendingTasks.length - openTaskCount;
  const pendingSummary = formatThreadNotesPendingSummary(openTaskCount, needsReviewTaskCount);

  const handleDraftChange = useCallback(
    (value: string) => {
      if (draftKind === "note") {
        const rest = parseThreadNoteTaskPrefix(value);
        if (rest !== null) {
          setDraftKind("task");
          draftRef.current = rest;
          setDraft(rest);
          return;
        }
      }
      draftRef.current = value;
      setDraft(value);
    },
    [draftKind],
  );

  const handleAdd = useCallback(async () => {
    const submittedText = draftRef.current;
    const body = submittedText.trim();
    if (!body || submitting) return;
    setSubmitting(true);
    try {
      const result = await createNote({
        environmentId,
        input: {
          threadId,
          id: ThreadNoteId.make(uuidv4()),
          kind: draftKind,
          body,
        },
      });
      if (result._tag === "Success") {
        if (draftRef.current === submittedText) {
          draftRef.current = "";
          setDraft("");
        }
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      const squashed = squashAtomCommandFailure(result);
      if (isThreadNotesError(squashed) && squashed.code === "settled_thread") {
        Alert.alert("Thread is settled", "Unsettle this thread before editing notes or tasks.");
        return;
      }
      Alert.alert(
        "Could not save",
        squashed instanceof Error ? squashed.message : "Failed to create entry.",
      );
    } finally {
      setSubmitting(false);
    }
  }, [createNote, draftKind, environmentId, submitting, threadId]);

  const handleUpdate = useCallback(
    async (
      item: ThreadNote,
      patch: {
        readonly status?: "open" | "needs_review" | "done";
        readonly kind?: "note" | "task";
      },
    ) => {
      const result = await updateNote({
        environmentId,
        input: {
          threadId,
          id: item.id,
          expectedRevision: item.revision,
          ...patch,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const squashed = squashAtomCommandFailure(result);
        Alert.alert(
          "Could not update",
          squashed instanceof Error ? squashed.message : "Failed to update entry.",
        );
      }
    },
    [environmentId, threadId, updateNote],
  );

  const handleDelete = useCallback(
    async (item: ThreadNote) => {
      const result = await deleteNote({
        environmentId,
        input: {
          threadId,
          id: item.id,
          expectedRevision: item.revision,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Alert.alert(
          "Could not delete",
          error instanceof Error ? error.message : "Failed to delete entry.",
        );
      }
    },
    [deleteNote, environmentId, threadId],
  );

  const openItemActions = useCallback(
    (item: ThreadNote) => {
      if (item.kind === "pin") {
        if (Platform.OS === "ios") {
          ActionSheetIOS.showActionSheetWithOptions(
            {
              title: item.body?.trim() || "Pinned message",
              options: ["Cancel", "Unpin"],
              cancelButtonIndex: 0,
              destructiveButtonIndex: 1,
            },
            (index) => {
              if (index === 1) void handleDelete(item);
            },
          );
          return;
        }
        Alert.alert("Pinned message", item.body?.trim() || "Pinned message", [
          { text: "Cancel", style: "cancel" },
          { text: "Unpin", style: "destructive", onPress: () => void handleDelete(item) },
        ]);
        return;
      }

      if (item.kind === "task") {
        const canReopen = item.status === "needs_review" || item.status === "done";
        if (Platform.OS === "ios") {
          const options = canReopen
            ? ["Cancel", "Reopen", "Convert to note", "Delete"]
            : ["Cancel", "Convert to note", "Delete"];
          ActionSheetIOS.showActionSheetWithOptions(
            {
              title: item.body,
              options,
              cancelButtonIndex: 0,
              destructiveButtonIndex: options.length - 1,
            },
            (index) => {
              if (canReopen) {
                if (index === 1) void handleUpdate(item, { status: "open" });
                else if (index === 2) void handleUpdate(item, { kind: "note" });
                else if (index === 3) void handleDelete(item);
              } else {
                if (index === 1) void handleUpdate(item, { kind: "note" });
                else if (index === 2) void handleDelete(item);
              }
            },
          );
          return;
        }
        // Android Alert supports at most 3 buttons; keep Cancel safe and never make Delete the positive action.
        Alert.alert("Task actions", item.body, [
          { text: "Cancel", style: "cancel" },
          {
            text: canReopen ? "Reopen" : "Convert to note",
            onPress: () =>
              void handleUpdate(item, canReopen ? { status: "open" } : { kind: "note" }),
          },
          { text: "Delete", style: "destructive", onPress: () => void handleDelete(item) },
        ]);
        return;
      }

      if (Platform.OS === "ios") {
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title: item.body,
            options: ["Cancel", "Make task", "Delete"],
            cancelButtonIndex: 0,
            destructiveButtonIndex: 2,
          },
          (index) => {
            if (index === 1) void handleUpdate(item, { kind: "task" });
            else if (index === 2) void handleDelete(item);
          },
        );
        return;
      }
      Alert.alert("Note actions", item.body, [
        { text: "Cancel", style: "cancel" },
        { text: "Make task", onPress: () => void handleUpdate(item, { kind: "task" }) },
        { text: "Delete", style: "destructive", onPress: () => void handleDelete(item) },
      ]);
    },
    [handleDelete, handleUpdate],
  );

  if (!supported) {
    return (
      <View className="flex-1 items-center justify-center bg-background p-6">
        <EmptyState
          title="Thread Notes unavailable"
          detail="Update this environment's T3 Code server to use Thread Notes."
        />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      className="flex-1 bg-background"
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      {pendingSummary || completedTasks.length > 0 ? (
        <View className="flex-row items-center justify-between px-4 pt-3 pb-1">
          <Text className="text-xs text-muted-foreground">{pendingSummary}</Text>
          {completedTasks.length > 0 ? (
            <Pressable hitSlop={10} onPress={() => setShowCompleted((prev) => !prev)}>
              <Text className="text-xs text-muted-foreground">
                {showCompleted ? "Hide" : "Show"} completed ({completedTasks.length})
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-1 px-4 pt-2"
        contentContainerStyle={{ paddingBottom: Math.max(24, insets.bottom + 16) }}
      >
        {notesQuery.isPending && notesQuery.data === null ? (
          <View className="items-center justify-center py-8">
            <ActivityIndicator />
          </View>
        ) : notesQuery.error !== null ? (
          <EmptyState
            title="Could not load notes"
            detail={notesQuery.error}
            actionLabel="Retry"
            onAction={notesQuery.refresh}
          />
        ) : null}

        {visibleItems.map((item) => {
          if (item.kind === "pin") {
            return (
              <View key={item.id} className="min-h-11 flex-row items-start gap-2.5 py-2">
                <Text className="w-5 text-center text-sm text-muted-foreground">⌖</Text>
                <Text className="flex-1 text-sm leading-5 text-foreground">
                  {item.body?.trim() || "Pinned message"}
                </Text>
                <Pressable
                  hitSlop={12}
                  onPress={() => openItemActions(item)}
                  accessibilityLabel="Pin actions"
                >
                  <Text className="px-1 text-sm text-muted-foreground">⋯</Text>
                </Pressable>
              </View>
            );
          }

          if (item.kind === "task") {
            const isDone = item.status === "done";
            const isNeedsReview = item.status === "needs_review";
            const isFinishing =
              item.status === "open" && item.result !== null && item.result.messageId === null;

            return (
              <View key={item.id} className="min-h-11 flex-row items-start gap-2.5 py-2">
                <Pressable
                  hitSlop={12}
                  onPress={() => void handleUpdate(item, { status: isDone ? "open" : "done" })}
                  accessibilityLabel={
                    isNeedsReview
                      ? "Verify and complete task"
                      : isDone
                        ? "Reopen task"
                        : "Complete task"
                  }
                >
                  <Text
                    className={
                      isNeedsReview
                        ? "w-5 text-center text-sm text-warning"
                        : "w-5 text-center text-sm text-muted-foreground"
                    }
                  >
                    {isNeedsReview ? "◉" : isDone ? "✓" : "○"}
                  </Text>
                </Pressable>

                <View className="flex-1 gap-0.5">
                  <Text
                    className={
                      isDone
                        ? "text-sm leading-5 text-muted-foreground line-through"
                        : "text-sm leading-5 text-foreground"
                    }
                  >
                    {item.body}
                  </Text>
                  {isFinishing ? (
                    <Text className="text-xs text-muted-foreground">Finishing…</Text>
                  ) : isNeedsReview ? (
                    <Text className="text-xs text-muted-foreground">
                      Ready to verify · tap circle to complete
                    </Text>
                  ) : null}
                </View>

                <Pressable
                  hitSlop={12}
                  onPress={() => openItemActions(item)}
                  accessibilityLabel="Task actions"
                >
                  <Text className="px-1 text-sm text-muted-foreground">⋯</Text>
                </Pressable>
              </View>
            );
          }

          return (
            <View key={item.id} className="min-h-11 flex-row items-start gap-2.5 py-2">
              <View className="w-5" />
              <Text className="flex-1 text-sm leading-5 text-foreground">{item.body}</Text>
              <Pressable
                hitSlop={12}
                onPress={() => openItemActions(item)}
                accessibilityLabel="Note actions"
              >
                <Text className="px-1 text-sm text-muted-foreground">⋯</Text>
              </Pressable>
            </View>
          );
        })}

        {/* Inline open notebook line */}
        <View className="mt-1 min-h-11 flex-row items-start gap-2.5 py-2">
          <Pressable
            hitSlop={12}
            onPress={() => setDraftKind((kind) => (kind === "task" ? "note" : "task"))}
            accessibilityLabel={draftKind === "task" ? "Switch to note" : "Switch to task"}
          >
            <Text className="w-5 text-center text-sm text-muted-foreground">
              {draftKind === "task" ? "○" : " "}
            </Text>
          </Pressable>
          <View className="flex-1">
            <AppTextInput
              value={draft}
              onChangeText={handleDraftChange}
              onSubmitEditing={() => void handleAdd()}
              returnKeyType="done"
              placeholder={draftKind === "task" ? "New task…" : "Write a note…"}
              className="p-0 text-sm leading-5 text-foreground"
            />
            {items.length === 0 && draft.length === 0 && draftKind === "note" ? (
              <Text className="mt-1 text-xs text-muted-foreground">
                Type [] then Space for a task. Your agent can read these when needed.
              </Text>
            ) : null}
          </View>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
