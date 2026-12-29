import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatThreadNotesPendingSummary,
  parseThreadNoteTaskPrefix,
  partitionThreadNotes,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
  type ThreadNote,
  ThreadNoteId,
  ThreadNotesError,
  type ThreadNoteTaskItem,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CircleIcon,
  CornerDownRightIcon,
  ListTodoIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  RotateCcwIcon,
  StickyNoteIcon,
  Trash2Icon,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";

import { parseInlineMarkdown } from "../../composer-rich-text";
import { cn, randomUUID } from "../../lib/utils";
import {
  useEnvironmentSupportsThreadNotes,
  useThreadNotesItems,
  useThreadNotesMutations,
} from "../../state/threadNotes";
import { Button, InlineButton } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const isThreadNotesError = Schema.is(ThreadNotesError);
const CHECKLIST_LINE_PATTERN = /^\s*(?:[-*]\s*)?\[\s*\]\s+(.+)$/;
const LONG_NOTE_CHAR_THRESHOLD = 260;
const LONG_NOTE_LINE_THRESHOLD = 4;

type FailedCommandResult = Extract<
  AtomCommandResult<unknown, unknown>,
  { readonly _tag: "Failure" }
>;

export interface ThreadNoteMessagePreview {
  readonly role: "user" | "assistant";
  readonly preview: string;
  readonly orderIndex: number;
}

interface ConflictState {
  readonly noteId: ThreadNoteId;
  readonly latestItem: ThreadNote;
}

interface FailedCreateEntry {
  readonly id: ThreadNoteId;
  readonly kind: "note" | "task";
  readonly body: string;
  readonly reason: string;
}

export interface ThreadNotesPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isSettled?: boolean;
  readonly messagePreviewsById: ReadonlyMap<MessageId, ThreadNoteMessagePreview>;
  readonly onJumpToMessage: (messageId: MessageId) => void;
  readonly onSendToChat: (text: string) => void;
  readonly onUnsettleThread?: () => Promise<void>;
}

function extractNotesError(failure: FailedCommandResult): ThreadNotesError | null {
  const squashed = squashAtomCommandFailure(failure);
  if (isThreadNotesError(squashed)) return squashed;
  if (
    typeof squashed === "object" &&
    squashed !== null &&
    "_tag" in squashed &&
    squashed._tag === "ThreadNotesError"
  ) {
    return squashed as ThreadNotesError;
  }
  return null;
}

function pinPreviewText(text: string): string {
  const firstLine = text.split("\n").find((line) => line.trim().length > 0) ?? text;
  const trimmed = firstLine.trim();
  return trimmed.length > 140 ? `${trimmed.slice(0, 139)}…` : trimmed;
}

function isLongNote(text: string): boolean {
  if (text.length > LONG_NOTE_CHAR_THRESHOLD) return true;
  let breaks = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      breaks += 1;
      if (breaks >= LONG_NOTE_LINE_THRESHOLD) return true;
    }
  }
  return false;
}

function hasTextSelection(): boolean {
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.toString().length > 0);
}

function parsePastedChecklist(text: string): ReadonlyArray<string> | null {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length < 2) return null;
  const tasks: string[] = [];
  for (const line of lines) {
    const match = CHECKLIST_LINE_PATTERN.exec(line);
    if (!match?.[1]) return null;
    tasks.push(match[1].trim());
  }
  return tasks;
}

function formatRelativeTimestamp(iso: string): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays === 1) return "yesterday";
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

function MenuTimestampFooter(props: { readonly item: ThreadNote }) {
  const wasEdited = props.item.updatedAt !== props.item.createdAt;
  const targetIso = wasEdited ? props.item.updatedAt : props.item.createdAt;
  const relative = formatRelativeTimestamp(targetIso);
  if (!relative) return null;
  const full = new Date(targetIso).toLocaleString();
  return (
    <Tooltip>
      <TooltipTrigger
        render={<div className="px-2 py-1 text-2xs text-muted-foreground/70 select-none" />}
      >
        {wasEdited ? `Edited ${relative}` : `Created ${relative}`}
      </TooltipTrigger>
      <TooltipPopup side="left">{full}</TooltipPopup>
    </Tooltip>
  );
}

function InlineMarkdownText(props: { readonly text: string }) {
  const spans = useMemo(() => parseInlineMarkdown(props.text), [props.text]);
  return (
    <>
      {spans.map((span, index) => {
        const key = `${index}:${span.marks.join(",")}:${span.text.length}`;
        if (span.marks.length === 0) {
          return <Fragment key={key}>{span.text}</Fragment>;
        }
        let node: React.ReactNode = span.text;
        if (span.marks.includes("code")) {
          node = (
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">
              {node}
            </code>
          );
        }
        if (span.marks.includes("bold")) {
          node = <strong className="font-semibold text-foreground">{node}</strong>;
        }
        if (span.marks.includes("italic")) {
          node = <em className="italic">{node}</em>;
        }
        if (span.marks.includes("strike")) {
          node = <span className="line-through opacity-75">{node}</span>;
        }
        return <Fragment key={key}>{node}</Fragment>;
      })}
    </>
  );
}

function ConflictBanner(props: {
  readonly onUseLatest: () => void;
  readonly onKeepMine: () => void;
}) {
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 rounded-md border border-warning/30 bg-warning/8 px-2 py-1.5 text-2xs">
      <span className="text-foreground">Updated elsewhere.</span>
      <Button size="micro" variant="secondary" onClick={props.onUseLatest}>
        Use latest
      </Button>
      <Button size="micro" variant="outline" onClick={props.onKeepMine}>
        Keep mine
      </Button>
    </div>
  );
}

function AutoGrowTextarea(props: {
  readonly textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  readonly value: string;
  readonly placeholder?: string;
  readonly autoFocus?: boolean;
  readonly moveCaretToEndOnFocus?: boolean;
  readonly maxHeightPx?: number;
  readonly ariaLabel: string;
  readonly onChange: (value: string) => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  readonly onFocus?: () => void;
}) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const resolvedRef = props.textareaRef ?? internalRef;

  const syncHeight = useCallback(
    (el: HTMLTextAreaElement | null) => {
      if (!el) return;
      el.style.height = "0px";
      const nextHeight = props.maxHeightPx
        ? Math.min(el.scrollHeight, props.maxHeightPx)
        : el.scrollHeight;
      el.style.height = `${Math.max(20, nextHeight)}px`;
    },
    [props.maxHeightPx],
  );

  useLayoutEffect(() => {
    syncHeight(resolvedRef.current);
  }, [props.value, resolvedRef, syncHeight]);

  useEffect(() => {
    if (!props.autoFocus || !props.moveCaretToEndOnFocus) return;
    const el = resolvedRef.current;
    if (!el) return;
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [props.autoFocus, props.moveCaretToEndOnFocus, resolvedRef]);

  return (
    <textarea
      ref={resolvedRef}
      rows={1}
      value={props.value}
      autoFocus={props.autoFocus}
      placeholder={props.placeholder}
      aria-label={props.ariaLabel}
      onChange={(event) => {
        syncHeight(event.currentTarget);
        props.onChange(event.target.value);
      }}
      onKeyDown={props.onKeyDown}
      onPaste={props.onPaste}
      onFocus={props.onFocus}
      className="w-full resize-none overflow-y-auto bg-transparent text-sm leading-5 text-foreground outline-none placeholder:text-muted-foreground/45"
    />
  );
}

export function ThreadNotesPanel(props: ThreadNotesPanelProps) {
  const supported = useEnvironmentSupportsThreadNotes(props.environmentId);
  const {
    items: serverItems,
    isLoading,
    error,
    refresh,
  } = useThreadNotesItems(props.environmentId, props.threadId, supported);
  const { createNote, updateNote, deleteNote } = useThreadNotesMutations();

  const [draftKind, setDraftKind] = useState<"note" | "task">("note");
  const [draftBody, setDraftBody] = useState("");
  const draftBodyRef = useRef("");
  const draftTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [settledError, setSettledError] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
  const [editingId, setEditingId] = useState<ThreadNoteId | null>(null);
  const [editingRevision, setEditingRevision] = useState<number | null>(null);
  const [editingBody, setEditingBody] = useState("");
  const editingBodyRef = useRef("");
  const editSessionRef = useRef(0);
  const cancelEditPendingRef = useRef(false);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [failedCreates, setFailedCreates] = useState<ReadonlyArray<FailedCreateEntry>>([]);
  const [expandedNoteIds, setExpandedNoteIds] = useState<ReadonlySet<ThreadNoteId>>(
    () => new Set(),
  );
  const [activePinId, setActivePinId] = useState<ThreadNoteId | null>(null);
  const [highlightedTaskId, setHighlightedTaskId] = useState<ThreadNoteId | null>(null);
  const taskCursorRef = useRef(-1);
  const itemRowRefs = useRef(new Map<ThreadNoteId, HTMLDivElement>());

  // Revision-reconciled local overlays so RPCs never blink back to stale state before WS catches up.
  const [pendingCreates, setPendingCreates] = useState<ReadonlyArray<ThreadNote>>([]);
  const [reconciledItems, setReconciledItems] = useState<ReadonlyMap<ThreadNoteId, ThreadNote>>(
    () => new Map(),
  );
  const [pendingStatusOverrides, setPendingStatusOverrides] = useState<
    ReadonlyMap<ThreadNoteId, "open" | "needs_review" | "done">
  >(() => new Map());
  const [pendingDeletedIds, setPendingDeletedIds] = useState<ReadonlySet<ThreadNoteId>>(
    () => new Set(),
  );

  const items = useMemo<ReadonlyArray<ThreadNote>>(() => {
    const serverIds = new Set(serverItems.map((item) => item.id));
    const merged: Array<ThreadNote> = [];
    for (const serverItem of serverItems) {
      if (pendingDeletedIds.has(serverItem.id)) continue;
      const reconciled = reconciledItems.get(serverItem.id);
      const base =
        reconciled && reconciled.revision >= serverItem.revision ? reconciled : serverItem;
      if (base.kind === "task") {
        const overrideStatus = pendingStatusOverrides.get(base.id);
        if (overrideStatus && overrideStatus !== base.status) {
          merged.push({ ...base, status: overrideStatus });
          continue;
        }
      }
      merged.push(base);
    }
    for (const pending of pendingCreates) {
      if (!serverIds.has(pending.id) && !pendingDeletedIds.has(pending.id)) {
        const reconciled = reconciledItems.get(pending.id) ?? pending;
        merged.push(reconciled);
      }
    }
    return merged;
  }, [pendingCreates, pendingDeletedIds, pendingStatusOverrides, reconciledItems, serverItems]);

  const { pendingTasks, completedTasks, orderedPins } = useMemo(() => {
    const partitioned = partitionThreadNotes(items);
    const pinsSorted = [...partitioned.pins].sort((a, b) => {
      const posA = props.messagePreviewsById.get(a.sourceMessageId)?.orderIndex;
      const posB = props.messagePreviewsById.get(b.sourceMessageId)?.orderIndex;
      if (posA !== undefined && posB !== undefined && posA !== posB) {
        return posA - posB;
      }
      if (posA !== undefined && posB === undefined) return -1;
      if (posA === undefined && posB !== undefined) return 1;
      return a.createdAt.localeCompare(b.createdAt);
    });
    return {
      pendingTasks: partitioned.pendingTasks,
      completedTasks: partitioned.completedTasks,
      orderedPins: pinsSorted,
    };
  }, [items, props.messagePreviewsById]);

  const visibleItems = useMemo(
    () =>
      showCompleted
        ? items
        : items.filter((item) => !(item.kind === "task" && item.status === "done")),
    [items, showCompleted],
  );

  const openTaskCount = useMemo(
    () => pendingTasks.filter((task) => task.status === "open").length,
    [pendingTasks],
  );
  const needsReviewTaskCount = pendingTasks.length - openTaskCount;
  const pendingSummaryLabel = formatThreadNotesPendingSummary(openTaskCount, needsReviewTaskCount);

  const activePinIndex = useMemo(() => {
    if (activePinId === null) return -1;
    return orderedPins.findIndex((pin) => pin.id === activePinId);
  }, [activePinId, orderedPins]);

  useEffect(() => {
    if (!highlightedTaskId) return;
    const timer = window.setTimeout(() => {
      setHighlightedTaskId((current) => (current === highlightedTaskId ? null : current));
    }, 1_400);
    return () => window.clearTimeout(timer);
  }, [highlightedTaskId]);

  const showErrorToast = useCallback((title: string, failure: FailedCommandResult) => {
    const notesError = extractNotesError(failure);
    const squashed = squashAtomCommandFailure(failure);
    const description =
      notesError?.message ?? (squashed instanceof Error ? squashed.message : String(squashed));
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description,
      }),
    );
  }, []);

  const focusDraft = useCallback((kind?: "note" | "task") => {
    if (kind) setDraftKind(kind);
    window.requestAnimationFrame(() => {
      const el = draftTextareaRef.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  }, []);

  const handleDraftChange = useCallback(
    (value: string) => {
      if (draftKind === "note") {
        const rest = parseThreadNoteTaskPrefix(value);
        if (rest !== null) {
          setDraftKind("task");
          draftBodyRef.current = rest;
          setDraftBody(rest);
          return;
        }
      }
      draftBodyRef.current = value;
      setDraftBody(value);
    },
    [draftKind],
  );

  const submitCreateItem = useCallback(
    async (kindToCreate: "note" | "task", body: string, existingId?: ThreadNoteId) => {
      const id = existingId ?? ThreadNoteId.make(randomUUID());
      const now = new Date().toISOString();
      const optimisticItem: ThreadNote =
        kindToCreate === "task"
          ? {
              id,
              threadId: props.threadId,
              kind: "task",
              body,
              sourceMessageId: null,
              status: "open",
              result: null,
              createdBy: "user",
              revision: 1,
              createdAt: now,
              updatedAt: now,
            }
          : {
              id,
              threadId: props.threadId,
              kind: "note",
              body,
              sourceMessageId: null,
              createdBy: "user",
              revision: 1,
              createdAt: now,
              updatedAt: now,
            };

      setPendingCreates((current) => [
        ...current.filter((entry) => entry.id !== id),
        optimisticItem,
      ]);
      setFailedCreates((current) => current.filter((entry) => entry.id !== id));
      setSettledError(false);

      const result = await createNote({
        environmentId: props.environmentId,
        input: {
          threadId: props.threadId,
          id,
          kind: kindToCreate,
          body,
        },
      });
      if (result._tag === "Success") {
        // Keep the server item reconciled until WS delivers it so it never blinks out.
        setReconciledItems((current) => {
          const next = new Map(current);
          next.set(result.value.item.id, result.value.item);
          return next;
        });
        return true;
      }
      setPendingCreates((current) => current.filter((item) => item.id !== id));
      if (isAtomCommandInterrupted(result)) return false;
      const notesError = extractNotesError(result);
      if (notesError?.code === "settled_thread") {
        setSettledError(true);
        setFailedCreates((current) => [
          ...current,
          { id, kind: kindToCreate, body, reason: notesError.message },
        ]);
        return false;
      }
      const squashed = squashAtomCommandFailure(result);
      const reason =
        notesError?.message ?? (squashed instanceof Error ? squashed.message : String(squashed));
      setFailedCreates((current) => [...current, { id, kind: kindToCreate, body, reason }]);
      return false;
    },
    [createNote, props.environmentId, props.threadId],
  );

  const commitDraft = useCallback(() => {
    const body = draftBodyRef.current.trim();
    if (!body) return;
    const kindToCreate = draftKind;
    draftBodyRef.current = "";
    setDraftBody("");
    void submitCreateItem(kindToCreate, body);
    focusDraft(kindToCreate);
  }, [draftKind, focusDraft, submitCreateItem]);

  const runUpdate = useCallback(
    async (
      item: ThreadNote,
      patch: {
        readonly body?: string | null;
        readonly kind?: "note" | "task";
        readonly status?: "open" | "needs_review" | "done";
      },
      options?: { readonly expectedRevision?: number; readonly handleConflictInline?: boolean },
    ): Promise<ThreadNote | null> => {
      setSettledError(false);
      if (item.kind === "task" && patch.status !== undefined) {
        const nextStatus = patch.status;
        setPendingStatusOverrides((current) => {
          const next = new Map(current);
          next.set(item.id, nextStatus);
          return next;
        });
      }
      const result = await updateNote({
        environmentId: props.environmentId,
        input: {
          threadId: props.threadId,
          id: item.id,
          expectedRevision: options?.expectedRevision ?? item.revision,
          ...patch,
        },
      });
      if (item.kind === "task" && patch.status !== undefined) {
        setPendingStatusOverrides((current) => {
          if (!current.has(item.id)) return current;
          const next = new Map(current);
          next.delete(item.id);
          return next;
        });
      }
      if (result._tag === "Success") {
        setReconciledItems((current) => {
          const next = new Map(current);
          next.set(result.value.item.id, result.value.item);
          return next;
        });
        setConflict((current) => (current?.noteId === item.id ? null : current));
        return result.value.item;
      }
      if (isAtomCommandInterrupted(result)) return null;
      const notesError = extractNotesError(result);
      if (notesError?.code === "settled_thread") {
        setSettledError(true);
        return null;
      }
      if (notesError?.code === "conflict" && notesError.latestItem) {
        if (options?.handleConflictInline) {
          setConflict({
            noteId: item.id,
            latestItem: notesError.latestItem,
          });
          return null;
        }
        toastManager.add({
          type: "warning",
          title: "Updated elsewhere",
          description: "The entry changed before your update was applied.",
        });
        return null;
      }
      showErrorToast("Could not update entry", result);
      return null;
    },
    [props.environmentId, props.threadId, showErrorToast, updateNote],
  );

  const handleCompleteTask = useCallback(
    async (task: ThreadNoteTaskItem) => {
      const wasNeedsReview = task.status === "needs_review";
      const updated = await runUpdate(task, { status: "done" });
      if (!updated || showCompleted) return;
      const undoStatus =
        wasNeedsReview && updated.kind === "task" && updated.result !== null
          ? ("needs_review" as const)
          : ("open" as const);
      const toastId = toastManager.add({
        type: "info",
        title: wasNeedsReview ? "Task verified" : "Task completed",
        timeout: 5_000,
        data: {
          threadRef: { environmentId: props.environmentId, threadId: props.threadId },
          actionLayout: "inline",
          actionVariant: "outline",
        },
        actionProps: {
          children: "Undo",
          onClick: () => {
            toastManager.close(toastId);
            void runUpdate(updated, { status: undoStatus });
          },
        },
      });
    },
    [props.environmentId, props.threadId, runUpdate, showCompleted],
  );

  const runDelete = useCallback(
    async (item: ThreadNote) => {
      setPendingDeletedIds((current) => {
        const next = new Set(current);
        next.add(item.id);
        return next;
      });
      if (editingId === item.id) {
        editSessionRef.current += 1;
        setEditingId(null);
        setEditingRevision(null);
      }
      const result = await deleteNote({
        environmentId: props.environmentId,
        input: {
          threadId: props.threadId,
          id: item.id,
          expectedRevision: item.revision,
        },
      });
      if (result._tag === "Success") {
        setConflict((current) => (current?.noteId === item.id ? null : current));
        return;
      }
      setPendingDeletedIds((current) => {
        if (!current.has(item.id)) return current;
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
      if (isAtomCommandInterrupted(result)) return;
      showErrorToast("Could not delete entry", result);
    },
    [deleteNote, editingId, props.environmentId, props.threadId, showErrorToast],
  );

  const cancelEdit = useCallback(() => {
    editSessionRef.current += 1;
    cancelEditPendingRef.current = false;
    setEditingId(null);
    setEditingRevision(null);
    editingBodyRef.current = "";
    setEditingBody("");
    setConflict(null);
  }, []);

  const commitEdit = useCallback(
    async (item: ThreadNote) => {
      const session = editSessionRef.current;
      const rawBody = editingBodyRef.current;
      const trimmed = rawBody.trim();
      if (item.kind !== "pin" && trimmed.length === 0) {
        cancelEdit();
        return;
      }
      const nextBody = item.kind === "pin" ? (trimmed.length > 0 ? trimmed : null) : trimmed;
      if (nextBody === item.body) {
        cancelEdit();
        return;
      }
      const expectedRevision = editingRevision ?? item.revision;
      // Optimistically show the edited body immediately so closing the editor never flashes stale text.
      const optimisticEdited: ThreadNote =
        item.kind === "pin"
          ? { ...item, body: nextBody }
          : item.kind === "task"
            ? { ...item, body: nextBody ?? item.body }
            : { ...item, body: nextBody ?? item.body };
      setReconciledItems((current) => {
        const next = new Map(current);
        next.set(item.id, optimisticEdited);
        return next;
      });
      setEditingId(null);
      setEditingRevision(null);
      editingBodyRef.current = "";
      setEditingBody("");

      const updated = await runUpdate(
        item,
        { body: nextBody },
        {
          expectedRevision,
          handleConflictInline: true,
        },
      );
      if (!updated) {
        // Revert optimistic text if RPC failed.
        setReconciledItems((current) => {
          if (!current.has(item.id)) return current;
          const next = new Map(current);
          next.delete(item.id);
          return next;
        });
        // Only reopen the editor if no newer edit session (e.g. clicking item B) took over.
        if (editSessionRef.current === session) {
          setEditingId(item.id);
          setEditingRevision(expectedRevision);
          editingBodyRef.current = rawBody;
          setEditingBody(rawBody);
        }
      }
    },
    [cancelEdit, editingRevision, runUpdate],
  );

  const beginEdit = useCallback(
    (item: ThreadNote) => {
      if (editingId && editingId !== item.id) {
        const previous = items.find((entry) => entry.id === editingId);
        if (previous) {
          void commitEdit(previous);
        }
      }
      editSessionRef.current += 1;
      const initialBody = item.kind === "pin" ? (item.body ?? "") : item.body;
      cancelEditPendingRef.current = false;
      setEditingId(item.id);
      setEditingRevision(item.revision);
      editingBodyRef.current = initialBody;
      setEditingBody(initialBody);
      setConflict((current) => (current?.noteId === item.id ? null : current));
    },
    [commitEdit, editingId, items],
  );

  const handleEditorGroupBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>, item: ThreadNote) => {
      // Ignore focus moves within the same editor group (Save, Cancel, Use latest, Keep mine).
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      if (cancelEditPendingRef.current) {
        cancelEditPendingRef.current = false;
        return;
      }
      // Do not resubmit while an unresolved conflict banner is waiting on the user's choice.
      if (conflict?.noteId === item.id) return;
      void commitEdit(item);
    },
    [commitEdit, conflict?.noteId],
  );

  const handleDraftKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Backspace" && draftKind === "task" && draftBodyRef.current === "") {
        event.preventDefault();
        setDraftKind("note");
        return;
      }
      if (event.key === "ArrowUp" && draftBodyRef.current === "") {
        const lastEditable = visibleItems.findLast(
          (item) => item.kind === "note" || item.kind === "task",
        );
        if (lastEditable) {
          event.preventDefault();
          beginEdit(lastEditable);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (draftBodyRef.current.length > 0) {
          draftBodyRef.current = "";
          setDraftBody("");
        } else if (draftKind === "task") {
          setDraftKind("note");
        } else {
          draftTextareaRef.current?.blur();
        }
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        if (draftBodyRef.current.trim().length === 0) {
          if (draftKind === "task") {
            setDraftKind("note");
          }
          return;
        }
        commitDraft();
      }
    },
    [beginEdit, commitDraft, draftKind, visibleItems],
  );

  const handleDraftPaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const text = event.clipboardData.getData("text/plain");
      const checklistTasks = parsePastedChecklist(text);
      if (!checklistTasks || draftBodyRef.current.trim().length > 0) return;
      event.preventDefault();
      // Submit sequentially so checklist order matches the pasted lines.
      void (async () => {
        for (const taskBody of checklistTasks) {
          await submitCreateItem("task", taskBody);
        }
      })();
    },
    [submitCreateItem],
  );

  const resolveConflictUseLatest = useCallback((state: ConflictState) => {
    const latestBody =
      state.latestItem.kind === "pin" ? (state.latestItem.body ?? "") : state.latestItem.body;
    setEditingId(state.noteId);
    setEditingRevision(state.latestItem.revision);
    editingBodyRef.current = latestBody;
    setEditingBody(latestBody);
    setConflict(null);
  }, []);

  const resolveConflictKeepMine = useCallback(
    async (state: ConflictState) => {
      // Read the user's current draft so any edits made after the conflict appeared are kept.
      const currentDraft = editingBodyRef.current;
      const trimmed = currentDraft.trim();
      const nextBody =
        state.latestItem.kind === "pin" ? (trimmed.length > 0 ? trimmed : null) : trimmed;
      if (state.latestItem.kind !== "pin" && (!nextBody || nextBody.length === 0)) {
        setConflict(null);
        return;
      }
      const updated = await runUpdate(
        state.latestItem,
        { body: nextBody },
        { handleConflictInline: true },
      );
      if (updated) {
        editSessionRef.current += 1;
        setEditingId(null);
        setEditingRevision(null);
        editingBodyRef.current = "";
        setEditingBody("");
      }
    },
    [runUpdate],
  );

  const handleStepPin = useCallback(
    (delta: -1 | 1) => {
      if (orderedPins.length === 0) return;
      const baseIndex = activePinIndex === -1 ? (delta > 0 ? -1 : 0) : activePinIndex;
      const nextIndex = (baseIndex + delta + orderedPins.length) % orderedPins.length;
      const target = orderedPins[nextIndex];
      if (!target) return;
      setActivePinId(target.id);
      props.onJumpToMessage(target.sourceMessageId);
    },
    [activePinIndex, orderedPins, props],
  );

  const handleJumpNextPendingTask = useCallback(() => {
    if (pendingTasks.length === 0) return;
    taskCursorRef.current = (taskCursorRef.current + 1) % pendingTasks.length;
    const task = pendingTasks[taskCursorRef.current];
    if (!task) return;
    const el = itemRowRefs.current.get(task.id);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
      setHighlightedTaskId(task.id);
    }
  }, [pendingTasks]);

  const handleCanvasClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return;
      if (hasTextSelection()) return;
      if (props.isSettled) return;
      focusDraft();
    },
    [focusDraft, props.isSettled],
  );

  const toggleNoteExpanded = useCallback((id: ThreadNoteId) => {
    setExpandedNoteIds((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  if (!supported) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
        Thread Notes is not supported by this server version.
      </div>
    );
  }

  const showTopBar =
    !props.isSettled &&
    (pendingTasks.length > 0 || orderedPins.length > 0 || completedTasks.length > 0);
  const isCompletelyEmpty =
    !isLoading && error === null && items.length === 0 && failedCreates.length === 0;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {showTopBar ? (
        <div className="flex h-8 shrink-0 items-center justify-between gap-2 px-4">
          <div className="min-w-0">
            {pendingSummaryLabel ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={handleJumpNextPendingTask}
                      className="truncate text-2xs font-medium tabular-nums text-muted-foreground transition-colors hover:text-foreground"
                    />
                  }
                >
                  {pendingSummaryLabel}
                </TooltipTrigger>
                <TooltipPopup side="bottom">
                  Unfinished tasks hold settlement. Click to cycle pending tasks.
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {orderedPins.length > 0 ? (
              <div className="flex items-center gap-0.5 text-2xs tabular-nums text-muted-foreground">
                <PinIcon className="mr-0.5 size-3 text-muted-foreground/70" aria-hidden="true" />
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label="Previous pin"
                  onClick={() => handleStepPin(-1)}
                >
                  <ChevronLeftIcon />
                </Button>
                <span className="px-0.5">
                  {activePinIndex >= 0
                    ? `${activePinIndex + 1}/${orderedPins.length}`
                    : `${orderedPins.length}`}
                </span>
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label="Next pin"
                  onClick={() => handleStepPin(1)}
                >
                  <ChevronRightIcon />
                </Button>
              </div>
            ) : null}

            <Menu>
              <MenuTrigger
                render={<Button size="icon-xs" variant="ghost-muted" aria-label="Notes options" />}
              >
                <MoreHorizontalIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                {completedTasks.length > 0 ? (
                  <>
                    <MenuCheckboxItem
                      checked={showCompleted}
                      onCheckedChange={(checked) => setShowCompleted(Boolean(checked))}
                    >
                      Show completed ({completedTasks.length})
                    </MenuCheckboxItem>
                    <MenuSeparator />
                  </>
                ) : null}
                <MenuItem onClick={() => focusDraft("task")}>
                  <ListTodoIcon className="size-3.5" />
                  New task
                </MenuItem>
                <MenuItem onClick={() => focusDraft("note")}>
                  <StickyNoteIcon className="size-3.5" />
                  New note
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        </div>
      ) : null}

      <ScrollArea className="min-h-0 flex-1">
        <div
          className="flex min-h-full flex-col gap-0.5 px-2 pt-2 pb-20"
          onClick={handleCanvasClick}
        >
          {isLoading ? (
            <div className="flex items-center gap-2 px-4 py-4 text-xs text-muted-foreground">
              <Spinner />
              <span>Loading notes…</span>
            </div>
          ) : null}

          {error !== null ? (
            <div className="mx-2 mb-2 flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs">
              <span className="text-foreground">{error}</span>
              <Button size="xs" variant="outline" onClick={refresh}>
                Retry
              </Button>
            </div>
          ) : null}

          {props.isSettled ? (
            <div className="flex flex-col items-start gap-2 px-4 py-6">
              <p className="text-sm leading-5 text-muted-foreground">
                Notes are cleared while this thread is settled.
              </p>
              {props.onUnsettleThread ? (
                <Button size="xs" variant="outline" onClick={() => void props.onUnsettleThread?.()}>
                  Unsettle thread
                </Button>
              ) : null}
            </div>
          ) : null}

          {!props.isSettled &&
            visibleItems.map((item) => {
              const isEditing = editingId === item.id;
              const itemConflict = conflict?.noteId === item.id ? conflict : null;

              if (item.kind === "pin") {
                const preview = props.messagePreviewsById.get(item.sourceMessageId);
                const displayText =
                  item.body?.trim() ||
                  (preview?.preview ? pinPreviewText(preview.preview) : "Pinned message");
                return (
                  <div
                    key={item.id}
                    className="group/row flex min-h-8 items-start gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-accent/55 focus-within:bg-accent/55"
                  >
                    <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
                      <PinIcon className="size-3.5" aria-hidden="true" />
                    </span>

                    <div className="min-w-0 flex-1">
                      {isEditing ? (
                        <div
                          className="flex flex-col gap-1.5"
                          onBlur={(event) => handleEditorGroupBlur(event, item)}
                        >
                          <input
                            type="text"
                            value={editingBody}
                            onChange={(event) => {
                              editingBodyRef.current = event.target.value;
                              setEditingBody(event.target.value);
                            }}
                            onKeyDown={(event) => {
                              if (event.nativeEvent.isComposing) return;
                              if (event.key === "Escape") {
                                event.preventDefault();
                                cancelEditPendingRef.current = true;
                                cancelEdit();
                              } else if (event.key === "Enter") {
                                event.preventDefault();
                                void commitEdit(item);
                              }
                            }}
                            placeholder="Add a short label…"
                            aria-label="Pin label"
                            autoFocus
                            className="w-full bg-transparent text-sm leading-5 text-foreground outline-none placeholder:text-muted-foreground/50"
                          />
                          <div className="flex items-center gap-1.5">
                            <Button size="micro" onClick={() => void commitEdit(item)}>
                              Save
                            </Button>
                            <Button
                              size="micro"
                              variant="ghost"
                              onMouseDown={(event) => {
                                event.preventDefault();
                                cancelEditPendingRef.current = true;
                              }}
                              onClick={cancelEdit}
                            >
                              Cancel
                            </Button>
                          </div>
                          {itemConflict ? (
                            <ConflictBanner
                              onUseLatest={() => resolveConflictUseLatest(itemConflict)}
                              onKeepMine={() => void resolveConflictKeepMine(itemConflict)}
                            />
                          ) : null}
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setActivePinId(item.id);
                              props.onJumpToMessage(item.sourceMessageId);
                            }}
                            className="line-clamp-2 w-full cursor-pointer text-left text-sm leading-5 text-foreground/90 transition-colors hover:text-foreground"
                          >
                            {displayText}
                          </button>
                          {itemConflict ? (
                            <ConflictBanner
                              onUseLatest={() => resolveConflictUseLatest(itemConflict)}
                              onKeepMine={() => void resolveConflictKeepMine(itemConflict)}
                            />
                          ) : null}
                        </>
                      )}
                    </div>

                    <div className="shrink-0 opacity-0 transition-opacity pointer-coarse:opacity-100 group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-popup-open]]:opacity-100">
                      <Menu>
                        <MenuTrigger
                          render={
                            <Button size="icon-xs" variant="ghost-muted" aria-label="Pin actions" />
                          }
                        >
                          <MoreHorizontalIcon />
                        </MenuTrigger>
                        <MenuPopup align="end">
                          <MenuItem onClick={() => beginEdit(item)}>
                            <PencilIcon className="size-3.5" />
                            Edit label
                          </MenuItem>
                          <MenuItem
                            onClick={() => {
                              setActivePinId(item.id);
                              props.onJumpToMessage(item.sourceMessageId);
                            }}
                          >
                            <ArrowUpRightIcon className="size-3.5" />
                            Jump to message
                          </MenuItem>
                          <MenuSeparator />
                          <MenuItem variant="destructive" onClick={() => void runDelete(item)}>
                            <Trash2Icon className="size-3.5" />
                            Unpin
                          </MenuItem>
                          <MenuSeparator />
                          <MenuTimestampFooter item={item} />
                        </MenuPopup>
                      </Menu>
                    </div>
                  </div>
                );
              }

              if (item.kind === "task") {
                const isDone = item.status === "done";
                const isNeedsReview = item.status === "needs_review";
                const isFinishing =
                  item.status === "open" && item.result !== null && item.result.messageId === null;
                const resultMessageId = item.result?.messageId ?? null;
                const isHighlighted = highlightedTaskId === item.id;

                return (
                  <div
                    key={item.id}
                    ref={(node) => {
                      if (node) {
                        itemRowRefs.current.set(item.id, node);
                      } else {
                        itemRowRefs.current.delete(item.id);
                      }
                    }}
                    className={cn(
                      "group/row flex min-h-8 items-start gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-accent/55 focus-within:bg-accent/55",
                      isHighlighted && "bg-primary/10 ring-1 ring-inset ring-primary/35",
                    )}
                  >
                    <span className="flex size-5 shrink-0 items-center justify-center">
                      {isNeedsReview ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                onClick={() => void handleCompleteTask(item)}
                                aria-label="Verify and complete task"
                                className="flex size-5 cursor-pointer items-center justify-center rounded-full text-warning transition-colors hover:bg-warning/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              />
                            }
                          >
                            <CircleDotIcon className="size-3.5" />
                          </TooltipTrigger>
                          <TooltipPopup side="top">Verify and complete</TooltipPopup>
                        </Tooltip>
                      ) : isDone ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                onClick={() => void runUpdate(item, { status: "open" })}
                                aria-label="Reopen task"
                                className="flex size-5 cursor-pointer items-center justify-center rounded-full text-muted-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              />
                            }
                          >
                            <CheckCircle2Icon className="size-3.5" />
                          </TooltipTrigger>
                          <TooltipPopup side="top">Reopen task</TooltipPopup>
                        </Tooltip>
                      ) : (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                onClick={() => void handleCompleteTask(item)}
                                aria-label="Complete task"
                                className="flex size-5 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              />
                            }
                          >
                            <CircleIcon className="size-3.5" />
                          </TooltipTrigger>
                          <TooltipPopup side="top">Complete task</TooltipPopup>
                        </Tooltip>
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      {isEditing ? (
                        <div
                          className="flex flex-col gap-1.5"
                          onBlur={(event) => handleEditorGroupBlur(event, item)}
                        >
                          <AutoGrowTextarea
                            value={editingBody}
                            autoFocus
                            moveCaretToEndOnFocus
                            ariaLabel="Edit task"
                            onChange={(value) => {
                              editingBodyRef.current = value;
                              setEditingBody(value);
                            }}
                            onKeyDown={(event) => {
                              if (event.nativeEvent.isComposing) return;
                              if (event.key === "Escape") {
                                event.preventDefault();
                                cancelEditPendingRef.current = true;
                                cancelEdit();
                              } else if (
                                event.key === "Enter" &&
                                (event.metaKey || event.ctrlKey)
                              ) {
                                event.preventDefault();
                                void commitEdit(item);
                              }
                            }}
                          />
                          {isNeedsReview ? (
                            <p className="text-2xs text-muted-foreground">
                              Editing will reopen this task and clear its result link.
                            </p>
                          ) : null}
                          <div className="flex items-center gap-1.5">
                            <Button size="micro" onClick={() => void commitEdit(item)}>
                              Save
                            </Button>
                            <Button
                              size="micro"
                              variant="ghost"
                              onMouseDown={(event) => {
                                event.preventDefault();
                                cancelEditPendingRef.current = true;
                              }}
                              onClick={cancelEdit}
                            >
                              Cancel
                            </Button>
                          </div>
                          {itemConflict ? (
                            <ConflictBanner
                              onUseLatest={() => resolveConflictUseLatest(itemConflict)}
                              onKeepMine={() => void resolveConflictKeepMine(itemConflict)}
                            />
                          ) : null}
                        </div>
                      ) : (
                        <>
                          <div
                            role="button"
                            tabIndex={0}
                            onClick={() => {
                              if (hasTextSelection()) return;
                              beginEdit(item);
                            }}
                            onKeyDown={(event) => {
                              if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                beginEdit(item);
                              }
                            }}
                            className={cn(
                              "cursor-text text-sm leading-5 whitespace-pre-wrap wrap-anywhere",
                              isDone ? "text-muted-foreground line-through" : "text-foreground/90",
                            )}
                          >
                            <InlineMarkdownText text={item.body} />
                          </div>

                          {isFinishing ? (
                            <p className="mt-0.5 text-2xs text-muted-foreground">Finishing…</p>
                          ) : null}

                          {isNeedsReview ? (
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
                              <span>Ready to verify</span>
                              {resultMessageId !== null ? (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <InlineButton
                                    tone="muted"
                                    onClick={() => props.onJumpToMessage(resultMessageId)}
                                  >
                                    <ArrowUpRightIcon className="size-3" />
                                    Jump to result
                                  </InlineButton>
                                </>
                              ) : (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>Result unavailable</span>
                                </>
                              )}
                            </div>
                          ) : null}

                          {itemConflict ? (
                            <ConflictBanner
                              onUseLatest={() => resolveConflictUseLatest(itemConflict)}
                              onKeepMine={() => void resolveConflictKeepMine(itemConflict)}
                            />
                          ) : null}
                        </>
                      )}
                    </div>

                    <div className="shrink-0 opacity-0 transition-opacity pointer-coarse:opacity-100 group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-popup-open]]:opacity-100">
                      <Menu>
                        <MenuTrigger
                          render={
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              aria-label="Task actions"
                            />
                          }
                        >
                          <MoreHorizontalIcon />
                        </MenuTrigger>
                        <MenuPopup align="end">
                          <MenuItem onClick={() => beginEdit(item)}>
                            <PencilIcon className="size-3.5" />
                            Edit
                          </MenuItem>
                          {item.sourceMessageId ? (
                            <MenuItem onClick={() => props.onJumpToMessage(item.sourceMessageId!)}>
                              <ArrowUpRightIcon className="size-3.5" />
                              Jump to source
                            </MenuItem>
                          ) : null}
                          <MenuItem onClick={() => props.onSendToChat(item.body)}>
                            <CornerDownRightIcon className="size-3.5" />
                            Add to chat
                          </MenuItem>
                          {isNeedsReview || isDone ? (
                            <MenuItem onClick={() => void runUpdate(item, { status: "open" })}>
                              <RotateCcwIcon className="size-3.5" />
                              Reopen
                            </MenuItem>
                          ) : null}
                          <MenuItem onClick={() => void runUpdate(item, { kind: "note" })}>
                            <StickyNoteIcon className="size-3.5" />
                            Convert to note
                          </MenuItem>
                          <MenuSeparator />
                          <MenuItem variant="destructive" onClick={() => void runDelete(item)}>
                            <Trash2Icon className="size-3.5" />
                            Delete
                          </MenuItem>
                          <MenuSeparator />
                          <MenuTimestampFooter item={item} />
                        </MenuPopup>
                      </Menu>
                    </div>
                  </div>
                );
              }

              // Plain note row: empty gutter aligns prose to the exact same text column.
              const collapsible = isLongNote(item.body);
              const expanded = expandedNoteIds.has(item.id);

              return (
                <div
                  key={item.id}
                  className="group/row flex min-h-8 items-start gap-2 rounded-lg px-2 py-2 transition-colors hover:bg-accent/55 focus-within:bg-accent/55"
                >
                  <span className="size-5 shrink-0" aria-hidden="true" />

                  <div className="min-w-0 flex-1">
                    {isEditing ? (
                      <div
                        className="flex flex-col gap-1.5"
                        onBlur={(event) => handleEditorGroupBlur(event, item)}
                      >
                        <AutoGrowTextarea
                          value={editingBody}
                          autoFocus
                          moveCaretToEndOnFocus
                          ariaLabel="Edit note"
                          onChange={(value) => {
                            editingBodyRef.current = value;
                            setEditingBody(value);
                          }}
                          onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === "Escape") {
                              event.preventDefault();
                              cancelEditPendingRef.current = true;
                              cancelEdit();
                            } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                              event.preventDefault();
                              void commitEdit(item);
                            }
                          }}
                        />
                        <div className="flex items-center gap-1.5">
                          <Button size="micro" onClick={() => void commitEdit(item)}>
                            Save
                          </Button>
                          <Button
                            size="micro"
                            variant="ghost"
                            onMouseDown={(event) => {
                              event.preventDefault();
                              cancelEditPendingRef.current = true;
                            }}
                            onClick={cancelEdit}
                          >
                            Cancel
                          </Button>
                        </div>
                        {itemConflict ? (
                          <ConflictBanner
                            onUseLatest={() => resolveConflictUseLatest(itemConflict)}
                            onKeepMine={() => void resolveConflictKeepMine(itemConflict)}
                          />
                        ) : null}
                      </div>
                    ) : (
                      <>
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => {
                            if (hasTextSelection()) return;
                            beginEdit(item);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              beginEdit(item);
                            }
                          }}
                          className={cn(
                            "cursor-text text-sm leading-5 whitespace-pre-wrap wrap-anywhere text-foreground/90",
                            collapsible && !expanded && "line-clamp-4",
                          )}
                        >
                          <InlineMarkdownText text={item.body} />
                        </div>
                        {collapsible ? (
                          <div className="mt-1 text-2xs">
                            <InlineButton tone="muted" onClick={() => toggleNoteExpanded(item.id)}>
                              {expanded ? "Show less" : "Show more"}
                            </InlineButton>
                          </div>
                        ) : null}
                        {itemConflict ? (
                          <ConflictBanner
                            onUseLatest={() => resolveConflictUseLatest(itemConflict)}
                            onKeepMine={() => void resolveConflictKeepMine(itemConflict)}
                          />
                        ) : null}
                      </>
                    )}
                  </div>

                  <div className="shrink-0 opacity-0 transition-opacity pointer-coarse:opacity-100 group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-popup-open]]:opacity-100">
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button size="icon-xs" variant="ghost-muted" aria-label="Note actions" />
                        }
                      >
                        <MoreHorizontalIcon />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuItem onClick={() => beginEdit(item)}>
                          <PencilIcon className="size-3.5" />
                          Edit
                        </MenuItem>
                        {item.sourceMessageId ? (
                          <MenuItem onClick={() => props.onJumpToMessage(item.sourceMessageId!)}>
                            <ArrowUpRightIcon className="size-3.5" />
                            Jump to source
                          </MenuItem>
                        ) : null}
                        <MenuItem onClick={() => props.onSendToChat(item.body)}>
                          <CornerDownRightIcon className="size-3.5" />
                          Add to chat
                        </MenuItem>
                        <MenuItem onClick={() => void runUpdate(item, { kind: "task" })}>
                          <ListTodoIcon className="size-3.5" />
                          Make task
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem variant="destructive" onClick={() => void runDelete(item)}>
                          <Trash2Icon className="size-3.5" />
                          Delete
                        </MenuItem>
                        <MenuSeparator />
                        <MenuTimestampFooter item={item} />
                      </MenuPopup>
                    </Menu>
                  </div>
                </div>
              );
            })}

          {/* Preserved failed creates with Retry so multi-entry / offline pastes never lose data */}
          {failedCreates.map((entry) => (
            <div
              key={entry.id}
              className="mx-2 my-1 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-2.5 py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-foreground">{entry.body}</p>
                <p className="mt-0.5 text-2xs text-muted-foreground">{entry.reason}</p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  size="micro"
                  variant="secondary"
                  onClick={() => void submitCreateItem(entry.kind, entry.body, entry.id)}
                >
                  Retry
                </Button>
                <Button
                  size="micro"
                  variant="ghost"
                  onClick={() =>
                    setFailedCreates((current) => current.filter((item) => item.id !== entry.id))
                  }
                >
                  Dismiss
                </Button>
              </div>
            </div>
          ))}

          {/* Open inline canvas draft row — no bottom box, no Add button */}
          {!props.isSettled ? (
            <>
              <div className="group/draft mt-1 flex min-h-8 items-start gap-2 rounded-lg px-2 py-1.5">
                <span className="flex size-5 shrink-0 items-center justify-center">
                  <button
                    type="button"
                    onClick={() => focusDraft(draftKind === "task" ? "note" : "task")}
                    aria-label={
                      draftKind === "task" ? "Switch draft to note" : "Switch draft to task"
                    }
                    className={cn(
                      "flex size-5 cursor-pointer items-center justify-center transition-opacity",
                      draftKind === "task"
                        ? "text-muted-foreground hover:text-foreground"
                        : "text-muted-foreground/35 opacity-0 hover:text-muted-foreground group-hover/draft:opacity-100 group-focus-within/draft:opacity-100 pointer-coarse:opacity-100",
                    )}
                  >
                    <CircleIcon className="size-3.5" />
                  </button>
                </span>

                <div className="min-w-0 flex-1">
                  <AutoGrowTextarea
                    textareaRef={draftTextareaRef}
                    value={draftBody}
                    placeholder={draftKind === "task" ? "New task…" : "Write a note…"}
                    ariaLabel={draftKind === "task" ? "New task" : "Write a note"}
                    maxHeightPx={140}
                    onChange={handleDraftChange}
                    onKeyDown={handleDraftKeyDown}
                    onPaste={handleDraftPaste}
                  />

                  {isCompletelyEmpty && draftBody.length === 0 && draftKind === "note" ? (
                    <p className="mt-1 text-2xs text-muted-foreground/55">
                      Type [] then Space for a task. Your agent can read these when needed.
                    </p>
                  ) : null}

                  {settledError ? (
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-2xs text-warning">
                      <span>Unsettle this thread to edit notes or tasks.</span>
                      {props.onUnsettleThread ? (
                        <Button
                          size="micro"
                          variant="warning-outline"
                          onClick={() => {
                            setSettledError(false);
                            void props.onUnsettleThread?.();
                          }}
                        >
                          Unsettle
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>

              {/* Open click target below entries so clicking anywhere focuses the notebook cursor */}
              <div className="min-h-24 flex-1 cursor-text" onClick={handleCanvasClick} />
            </>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
