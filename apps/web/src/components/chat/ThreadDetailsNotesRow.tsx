import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ChevronRightIcon, StickyNoteIcon } from "lucide-react";

import {
  formatThreadNotesSummaryLabel,
  useEnvironmentSupportsThreadNotes,
  useThreadNotesSummary,
} from "../../state/threadNotes";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
} from "./threadDetailsPanelStyles";

export function ThreadDetailsNotesRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly density: "full" | "compact" | "essential";
  readonly onOpenNotes: () => void;
}) {
  const supported = useEnvironmentSupportsThreadNotes(props.environmentId);
  const { summary } = useThreadNotesSummary(props.environmentId, props.threadId, supported);

  if (!supported) return null;

  const label = formatThreadNotesSummaryLabel(summary);
  const isEmpty = label.length === 0;

  // Hide empty Notes row when space is constrained, but always surface pending work or saved notes.
  if (props.density !== "full" && isEmpty) {
    return null;
  }

  return (
    <ThreadDetailsSection
      headingId="thread-details-notes-heading"
      title="Notes"
      showHeading={false}
      separated={props.density === "full"}
    >
      <ThreadDetailsControl part="row" onClick={props.onOpenNotes} aria-label="Open thread notes">
        <StickyNoteIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className="min-w-0 flex-1 truncate text-left">Notes</span>
        {label ? (
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{label}</span>
        ) : null}
        <ChevronRightIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
      </ThreadDetailsControl>
    </ThreadDetailsSection>
  );
}
