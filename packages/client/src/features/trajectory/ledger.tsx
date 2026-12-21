import type { TrajectoryRecord, TrajectoryRequest } from '@workspace/protocol/host';
import { Button } from '@workspace/ui/components/button';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableRow,
} from '@workspace/ui/components/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@workspace/ui/components/tooltip';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { type RefObject, useRef } from 'react';
import type { TrajectorySnapshot } from './contract.js';
import type { LedgerRow } from './ledger-rows.js';
import type { TimeRange, TimelineSpan } from './timeline-spans.js';
import { trajectoryRowHeight } from './frame.js';
import { TrajectoryLoading } from './loading.js';
import { payloadText, recordTitle, resultText, statusLabels } from './records.js';
import { trajectoryRoles } from './roles.js';
import { useTrajectoryLedgerController } from './use-ledger-virtualizer.js';

export type TrajectorySelection = {
  request: TrajectoryRequest;
  record?: TrajectoryRecord;
  modelRequest?: boolean;
};

const rowControlHover = 'hover:bg-transparent dark:hover:bg-transparent';
// Paint the translucent border over the base surface, outside the row's hover color.
const turnDivider =
  '[&>td]:relative [&>td]:after:pointer-events-none [&>td]:after:absolute [&>td]:after:inset-x-0 [&>td]:after:top-0 [&>td]:after:h-0.5 [&>td]:after:border-t-2 [&>td]:after:border-border [&>td]:after:bg-background';

export function TrajectoryLedger({
  phase,
  loading,
  rows,
  inert,
  term,
  selected,
  pendingRevealRef,
  actionsRef,
  hasEarlier,
  loadingEarlier,
  selectedKey,
  modelRequestSelected,
  selectedTurnId,
  range,
  spans,
  select,
  onBackgroundClick,
  toggleCalls,
  toggleTurn,
  onLoadEarlier,
}: {
  phase?: TrajectorySnapshot['phase'];
  loading: boolean;
  rows: readonly LedgerRow[];
  inert: boolean;
  term: string;
  selected: unknown;
  pendingRevealRef: RefObject<string | null>;
  actionsRef: RefObject<{ pauseFollow: () => void; scrollToTop: () => void } | null>;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  selectedKey?: string;
  modelRequestSelected?: boolean;
  selectedTurnId?: string;
  range?: TimeRange;
  spans: ReadonlyMap<string, TimelineSpan>;
  select: (selection: TrajectorySelection, trigger?: HTMLElement, reveal?: boolean) => void;
  onBackgroundClick: () => void;
  toggleCalls: (id: string) => void;
  toggleTurn: (id: string) => void;
  onLoadEarlier: () => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const {
    virtualItems: rawVirtualItems,
    totalSize,
    scrollMargin,
    measureElement,
    measureEarlierRow,
    pauseFollow,
    onScroll,
  } = useTrajectoryLedgerController({
    rows,
    hasEarlier,
    term,
    selected,
    viewportRef,
    pendingRevealRef,
    actionsRef,
  });
  const virtualItems = rawVirtualItems.filter((item) => item.index < rows.length);
  const paddingTop =
    virtualItems.length > 0 ? Math.max(0, virtualItems[0].start - scrollMargin) : 0;
  const paddingBottom =
    virtualItems.length > 0
      ? Math.max(0, totalSize - (virtualItems[virtualItems.length - 1].end - scrollMargin))
      : 0;

  return (
    <div
      ref={viewportRef}
      inert={inert}
      aria-label="Trajectory records"
      className="[container-type:inline-size] h-full overflow-auto overscroll-contain pb-[var(--conversation-composer-clearance,0px)]"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onBackgroundClick();
        }
      }}
      onScroll={onScroll}
    >
      {loading && <TrajectoryLoading />}
      {phase === 'unavailable' && (
        <p role="status" className="px-2 py-1 text-xs text-muted-foreground">
          History unavailable
        </p>
      )}
      <Table className="table-fixed text-xs [&_tr:has(+tr[data-turn-start])]:border-b-0">
        <TableCaption className="sr-only">Trajectory records</TableCaption>
        <colgroup>
          <col className="w-14 @max-[620px]:w-12" />
          <col className="w-22 @max-[620px]:w-6" />
          <col />
        </colgroup>
        <TableBody>
          {hasEarlier && (
            <TableRow ref={measureEarlierRow}>
              <TableCell colSpan={3} className="px-2 py-1">
                <Button
                  variant="ghost"
                  size="xs"
                  className="touch-target"
                  onClick={() => {
                    pauseFollow();
                    onLoadEarlier();
                  }}
                  disabled={loadingEarlier}
                >
                  Load earlier records
                </Button>
              </TableCell>
            </TableRow>
          )}
          {paddingTop > 0 && (
            <tr aria-hidden="true" style={{ height: `${paddingTop}px` }}>
              <td colSpan={3} className="border-0 p-0" />
            </tr>
          )}
          {virtualItems.map((virtualRow) => {
            const item = rows[virtualRow.index];
            if (item.kind === 'collapsed-calls') {
              const label = `${item.count} ${item.allowSingular && item.count === 1 ? 'tool call' : 'tool calls'}`;
              return (
                <CollapsedRows
                  key={item.key}
                  index={virtualRow.index}
                  measureRef={measureElement}
                  label={label}
                  onExpand={() => toggleCalls(item.groupKey)}
                />
              );
            }
            if (item.kind === 'hidden-records') {
              return (
                <CollapsedRows
                  key={item.key}
                  index={virtualRow.index}
                  measureRef={measureElement}
                  label={`${item.count} more records`}
                  onExpand={() => toggleTurn(item.requestId)}
                />
              );
            }
            if (item.kind === 'empty-turn') {
              return (
                <TableRow key={item.key} ref={measureElement} data-index={virtualRow.index}>
                  <TableCell className="px-2 py-1">Turn {item.turnNumber}</TableCell>
                  <TableCell colSpan={2}>{statusLabels[item.request.status]}</TableCell>
                </TableRow>
              );
            }
            return (
              <TrajectoryRecordRow
                key={item.key}
                index={virtualRow.index}
                measureRef={measureElement}
                item={item}
                selectedKey={selectedKey}
                modelRequestSelected={modelRequestSelected}
                turnSelected={selectedTurnId === item.request.id}
                range={range}
                spans={spans}
                select={select}
                toggleCalls={toggleCalls}
                toggleTurn={() => toggleTurn(item.request.id)}
              />
            );
          })}
          {paddingBottom > 0 && (
            <tr aria-hidden="true" style={{ height: `${paddingBottom}px` }}>
              <td colSpan={3} className="border-0 p-0" />
            </tr>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function TrajectoryRecordRow({
  index,
  measureRef,
  item,
  selectedKey,
  modelRequestSelected,
  turnSelected,
  range,
  spans,
  select,
  toggleCalls,
  toggleTurn,
}: {
  index: number;
  measureRef: (node: HTMLTableRowElement | null) => void;
  item: Extract<LedgerRow, { kind: 'record' }>;
  selectedKey?: string;
  modelRequestSelected?: boolean;
  turnSelected: boolean;
  range?: TimeRange;
  spans: ReadonlyMap<string, TimelineSpan>;
  select: (selection: TrajectorySelection, trigger?: HTMLElement, reveal?: boolean) => void;
  toggleCalls: (id: string) => void;
  toggleTurn: () => void;
}) {
  const {
    request,
    record,
    recordKey: key,
    turnNumber: number,
    turnStart,
    canFoldTurn,
    hiddenTurnRecords: hidden,
    hasCalls,
    canFoldCalls,
    callsFolded,
  } = item;
  const span = spans.get(key);
  const outside = span && range && (span.end < range[0] || span.start > range[1]);

  const role = trajectoryRoles[record.kind];
  const tool = record.kind === 'tool' ? record : undefined;
  const failed =
    (record.kind === 'assistant' || record.kind === 'tool' || record.kind === 'compaction') &&
    record.status === 'failed';
  const output = tool?.error ?? resultText(tool?.output);
  const selected = selectedKey === key && !modelRequestSelected;
  const requestSelected = selectedKey === key && Boolean(modelRequestSelected);
  const requestNumber = span?.requestNumber;
  const userAttachmentSummary =
    record.kind === 'user' && record.attachments?.length
      ? record.attachments.map((att) => att.filename ?? att.mimeType).join(', ')
      : undefined;
  const description =
    record.kind === 'tool'
      ? (output ?? payloadText(record.input))
      : record.text || userAttachmentSummary;
  const labelTitle = tool ? `${role.label} ${tool.name}` : role.label;
  const labelDetail = description?.slice(0, 160) || recordTitle(record);
  const recordLabel = `${labelTitle}${failed ? ', failed' : ''}: ${labelDetail}`;

  return (
    <TableRow
      ref={measureRef}
      data-index={index}
      tabIndex={0}
      aria-label={recordLabel}
      data-record-key={key}
      data-state={selected ? 'selected' : undefined}
      data-turn-start={turnStart || undefined}
      data-timeline-focus={outside ? 'outside' : undefined}
      className={`${trajectoryRowHeight} focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${turnStart ? turnDivider : ''} ${outside && !selected && !requestSelected ? 'opacity-40 focus-within:opacity-100' : ''}`}
      onClick={(event) => {
        if (window.getSelection()?.isCollapsed === false) {
          return;
        }
        select({ request, record }, event.currentTarget);
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) {
          return;
        }
        event.preventDefault();
        select({ request, record }, event.currentTarget);
      }}
    >
      <TableCell
        className={`relative px-0 py-1 text-center ${selected || failed ? 'before:pointer-events-none before:absolute before:inset-y-0 before:start-0 before:w-0.5' : ''} ${selected ? 'before:bg-ring' : failed ? 'before:bg-destructive' : ''}`}
      >
        {turnStart && (
          <Button
            variant="ghost"
            size="xs"
            className={`touch-target max-w-full px-1 text-muted-foreground tabular-nums aria-pressed:bg-accent ${rowControlHover}`}
            aria-label={`Turn ${number}`}
            aria-pressed={turnSelected}
            onClick={(event) => {
              event.stopPropagation();
              select({ request }, event.currentTarget);
            }}
          >
            <span className="@max-[620px]:hidden">Turn {number}</span>
            <span className="hidden @max-[620px]:inline">#{number}</span>
          </Button>
        )}
        {requestNumber !== undefined && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="touch-target"
                  aria-label={`Request #${requestNumber}`}
                  aria-pressed={requestSelected}
                  onClick={(event) => {
                    event.stopPropagation();
                    select({ request, record, modelRequest: true }, event.currentTarget);
                  }}
                >
                  <span
                    aria-hidden="true"
                    className={`size-1.5 rounded-full ${requestSelected ? 'bg-ring' : 'bg-muted-foreground'}`}
                  />
                </Button>
              }
            />
            <TooltipContent side="right">Request #{requestNumber}</TooltipContent>
          </Tooltip>
        )}
      </TableCell>
      <TableCell className="px-1 py-1">
        <div className="flex min-w-0 items-center justify-end @max-[620px]:justify-center">
          <span
            className={`truncate rounded-sm px-1 py-0.5 font-medium uppercase @max-[620px]:hidden ${role.tag}`}
          >
            {role.label}
          </span>
          <role.icon
            aria-hidden="true"
            className={`hidden size-4 shrink-0 rounded-sm @max-[620px]:block ${role.tag}`}
          />
        </div>
      </TableCell>
      <TableCell className="min-w-0 px-2 py-1">
        <div className="flex min-w-0 items-center gap-2 px-1">
          {tool ? (
            <>
              <span className="shrink-0 font-mono font-medium">{tool.name}</span>
              <span className="max-w-2/5 min-w-0 shrink-0 truncate font-mono text-muted-foreground">
                {payloadText(tool.input)}
              </span>
              {output && (
                <>
                  <span aria-hidden="true" className="shrink-0 text-muted-foreground">
                    →
                  </span>
                  <span
                    className={`min-w-0 truncate font-mono ${failed ? 'text-destructive' : 'text-muted-foreground'}`}
                  >
                    {output}
                  </span>
                </>
              )}
            </>
          ) : (
            <span className="min-w-0 truncate">
              {record.kind !== 'tool' &&
                (record.text ||
                  userAttachmentSummary ||
                  (record.kind === 'assistant' && record.status !== 'completed'
                    ? statusLabels[record.status]
                    : 'Tool call only'))}
            </span>
          )}
          {turnStart && canFoldTurn && (
            <FoldButton
              label={`Turn ${number} records`}
              expanded={hidden === 0}
              onToggle={toggleTurn}
            />
          )}
          {hasCalls && canFoldCalls && (
            <FoldButton
              label="Tool calls"
              expanded={!callsFolded}
              onToggle={() => toggleCalls(key)}
            />
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}

function FoldButton({
  label,
  expanded,
  onToggle,
}: {
  label: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      className="ml-auto touch-target"
      aria-label={label}
      aria-expanded={expanded}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      {expanded ? <ChevronDown /> : <ChevronRight />}
    </Button>
  );
}

function CollapsedRows({
  index,
  measureRef,
  label,
  onExpand,
}: {
  index: number;
  measureRef: (node: HTMLTableRowElement | null) => void;
  label: string;
  onExpand: () => void;
}) {
  return (
    <TableRow ref={measureRef} data-index={index}>
      <TableCell />
      <TableCell />
      <TableCell className="px-2 py-1">
        <Button
          size="xs"
          variant="ghost"
          className="touch-target text-muted-foreground"
          aria-expanded={false}
          onClick={onExpand}
        >
          <ChevronRight />
          {label}
        </Button>
      </TableCell>
    </TableRow>
  );
}
