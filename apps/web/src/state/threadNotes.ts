import {
  EMPTY_THREAD_NOTES_SUMMARY,
  formatThreadNotesPendingSummary,
  type EnvironmentId,
  type ThreadId,
  type ThreadNote,
  type ThreadNotesSummary,
} from "@t3tools/contracts";

import { useServerConfigs } from "./entities";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

const EMPTY_THREAD_NOTES: ReadonlyArray<ThreadNote> = [];

export function useEnvironmentSupportsThreadNotes(
  environmentId: EnvironmentId | null | undefined,
): boolean {
  const configs = useServerConfigs();
  if (!environmentId) return false;
  return configs.get(environmentId)?.environment.capabilities.threadNotes === true;
}

export function useThreadNotesSummary(
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId | null | undefined,
  enabled: boolean,
): {
  readonly summary: ThreadNotesSummary;
  readonly isLoading: boolean;
} {
  const query = useEnvironmentQuery(
    enabled && environmentId && threadId
      ? serverEnvironment.threadNotesSummaryLive({
          environmentId,
          input: { threadId, view: "summary" },
        })
      : null,
  );
  return {
    summary: query.data ?? EMPTY_THREAD_NOTES_SUMMARY,
    isLoading: query.isPending && query.data === null,
  };
}

export function useThreadNotesItems(
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId | null | undefined,
  enabled: boolean,
): {
  readonly items: ReadonlyArray<ThreadNote>;
  readonly summary: ThreadNotesSummary;
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const query = useEnvironmentQuery(
    enabled && environmentId && threadId
      ? serverEnvironment.threadNotesItemsLive({
          environmentId,
          input: { threadId, view: "items" },
        })
      : null,
  );
  return {
    items: query.data?.items ?? EMPTY_THREAD_NOTES,
    summary: query.data?.summary ?? EMPTY_THREAD_NOTES_SUMMARY,
    isLoading: query.isPending && query.data === null,
    error: query.error,
    refresh: query.refresh,
  };
}

export function useThreadNotesMutations() {
  const listNotes = useAtomCommand(serverEnvironment.listThreadNotes, {
    label: "thread notes list",
  });
  const createNote = useAtomCommand(serverEnvironment.createThreadNote, {
    label: "thread notes create",
  });
  const updateNote = useAtomCommand(serverEnvironment.updateThreadNote, {
    label: "thread notes update",
  });
  const deleteNote = useAtomCommand(serverEnvironment.deleteThreadNote, {
    label: "thread notes delete",
  });
  return { listNotes, createNote, updateNote, deleteNote };
}

export function formatThreadNotesSummaryLabel(summary: ThreadNotesSummary): string {
  const pending = formatThreadNotesPendingSummary(
    summary.openTaskCount,
    summary.needsReviewTaskCount,
  );
  if (pending.length > 0) return pending;
  const savedCount = summary.noteCount + summary.pinCount;
  if (savedCount > 0) {
    return `${savedCount} saved`;
  }
  if (summary.completedTaskCount > 0) {
    return `${summary.completedTaskCount} done`;
  }
  return "";
}

export function threadNotesPendingCount(summary: ThreadNotesSummary): number {
  return summary.openTaskCount + summary.needsReviewTaskCount;
}
