import type { LegendListRef } from "@legendapp/list/react";
import type { MessageId, RunId } from "@t3tools/contracts";
import { useEffect, useRef, type RefObject } from "react";

import type { TimelineEntry } from "../../session-logic";
import { toastManager } from "../ui/toast";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import type { CitationHistoryPage } from "./useAssistantCitationTarget";

export interface MessageJumpRequest {
  readonly messageId: MessageId;
  readonly key: string;
}

const MAX_HISTORY_PAGES = 30;
const TARGET_TOP_OFFSET_PX = 96;
const MAX_WAIT_FOR_TARGET_MS = 700;

function findJumpTargetElement(viewport: HTMLElement, messageId: MessageId): HTMLElement | null {
  for (const el of viewport.querySelectorAll<HTMLElement>("[data-message-jump-id]")) {
    if (el.dataset.messageJumpId === messageId) return el;
  }
  return null;
}

function findScrollContainer(viewport: HTMLElement): HTMLElement | null {
  if (viewport.scrollHeight > viewport.clientHeight + 1) {
    const overflowY = window.getComputedStyle(viewport).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
      return viewport;
    }
  }
  for (const child of viewport.querySelectorAll<HTMLElement>("*")) {
    if (child.scrollHeight > child.clientHeight + 1) {
      const overflowY = window.getComputedStyle(child).overflowY;
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        return child;
      }
    }
  }
  return null;
}

/**
 * Scroll the virtualized timeline cleanly to any user or assistant message,
 * paging older history and expanding collapsed runs when needed.
 */
export function useMessageJumpTarget({
  request,
  entries,
  rows,
  listRef,
  viewport,
  historyLoading,
  loadEarlier,
  onExpandTurn,
  onManualNavigation,
}: {
  request: MessageJumpRequest | null;
  entries: ReadonlyArray<TimelineEntry>;
  rows: ReadonlyArray<MessagesTimelineRow>;
  listRef: RefObject<LegendListRef | null>;
  viewport: HTMLElement | null;
  historyLoading: boolean;
  loadEarlier: CitationHistoryPage | null;
  onExpandTurn: (runId: RunId) => void;
  onManualNavigation: () => void;
}) {
  const stateRef = useRef<{
    key: string;
    messageId: MessageId;
    requestedPages: Set<string>;
    expandedRuns: Set<RunId>;
    scrolling: boolean;
    done: boolean;
    dismissed: boolean;
    rafId: number | null;
  } | null>(null);

  useEffect(() => {
    if (!request) {
      if (stateRef.current?.rafId != null) {
        window.cancelAnimationFrame(stateRef.current.rafId);
      }
      stateRef.current = null;
      return;
    }

    if (stateRef.current?.key !== request.key) {
      if (stateRef.current?.rafId != null) {
        window.cancelAnimationFrame(stateRef.current.rafId);
      }
      stateRef.current = {
        key: request.key,
        messageId: request.messageId,
        requestedPages: new Set(),
        expandedRuns: new Set(),
        scrolling: false,
        done: false,
        dismissed: false,
        rafId: null,
      };
      onManualNavigation();
    }

    if (!viewport || historyLoading) return;
    const active = stateRef.current;
    if (!active || active.done || active.dismissed || active.scrolling) return;

    const fail = (title: string, description: string) => {
      active.done = true;
      toastManager.add({ type: "warning", title, description });
    };

    const source = entries.find(
      (entry) => entry.kind === "message" && entry.message.id === active.messageId,
    );

    if (!source) {
      if (loadEarlier) {
        if (loadEarlier.loading) return;
        const cursor = loadEarlier.cursor ?? entries[0]?.id ?? "first";
        if (active.requestedPages.has(cursor) || active.requestedPages.size >= MAX_HISTORY_PAGES) {
          fail(
            "Message is further back in history",
            "Load earlier turns, then click the link again.",
          );
          return;
        }
        active.requestedPages.add(cursor);
        loadEarlier.onLoadEarlier();
        return;
      }
      fail(
        "Target message is unavailable",
        "It may have been reverted or removed from this thread.",
      );
      return;
    }

    const rowIndex = rows.findIndex(
      (row) => row.kind === "message" && row.message.id === active.messageId,
    );
    if (rowIndex < 0) {
      const runId = source.kind === "message" ? source.message.runId : null;
      if (runId && !active.expandedRuns.has(runId)) {
        active.expandedRuns.add(runId);
        onExpandTurn(runId);
        return;
      }
      fail("Target message is hidden", "Expand the turn in the timeline to view this message.");
      return;
    }

    if (!listRef.current) return;
    active.scrolling = true;
    onManualNavigation();

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const existingEl = findJumpTargetElement(viewport, active.messageId);
    if (!existingEl) {
      listRef.current.scrollToIndex({
        index: rowIndex,
        animated: false,
        viewPosition: 0.12,
      });
    }

    const startedAt = performance.now();

    const alignTarget = () => {
      active.rafId = null;
      if (active.dismissed || stateRef.current?.key !== active.key) return;
      const targetEl = findJumpTargetElement(viewport, active.messageId);
      const elapsed = performance.now() - startedAt;

      if (!targetEl) {
        if (elapsed < MAX_WAIT_FOR_TARGET_MS) {
          active.rafId = window.requestAnimationFrame(alignTarget);
          return;
        }
        active.done = true;
        active.scrolling = false;
        return;
      }

      const scroller = findScrollContainer(viewport);
      if (scroller) {
        const scrollerRect = scroller.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        const desiredTop = scrollerRect.top + TARGET_TOP_OFFSET_PX;
        const delta = targetRect.top - desiredTop;
        if (Math.abs(delta) > 8) {
          scroller.scrollTo({
            top: Math.max(0, scroller.scrollTop + delta),
            behavior: prefersReducedMotion ? "auto" : "smooth",
          });
        }
      }

      active.done = true;
      active.scrolling = false;
    };

    active.rafId = window.requestAnimationFrame(alignTarget);
  }, [
    entries,
    historyLoading,
    listRef,
    loadEarlier,
    onExpandTurn,
    onManualNavigation,
    request,
    rows,
    viewport,
  ]);

  // Cancel in-flight pagination/scroll if the user starts manually navigating.
  useEffect(() => {
    if (!request || !viewport) return;
    const cancel = () => {
      const active = stateRef.current;
      if (!active || active.key !== request.key || active.done || active.dismissed) return;
      if (active.rafId != null) {
        window.cancelAnimationFrame(active.rafId);
        active.rafId = null;
      }
      active.dismissed = true;
      active.scrolling = false;
      active.done = true;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        cancel();
      } else if (
        viewport.contains(event.target as Node) &&
        ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)
      ) {
        cancel();
      }
    };
    viewport.addEventListener("wheel", cancel, { passive: true });
    viewport.addEventListener("touchmove", cancel, { passive: true });
    viewport.addEventListener("pointerdown", cancel, { passive: true });
    document.addEventListener("keydown", onKeyDown);
    return () => {
      viewport.removeEventListener("wheel", cancel);
      viewport.removeEventListener("touchmove", cancel);
      viewport.removeEventListener("pointerdown", cancel);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [request, viewport]);
}
