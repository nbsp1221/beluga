import type { TrajectoryRecord, TrajectoryRequest } from '@workspace/protocol/host';
import { Button } from '@workspace/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@workspace/ui/components/dropdown-menu';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@workspace/ui/components/resizable';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableRow,
} from '@workspace/ui/components/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@workspace/ui/components/tooltip';
import { readPreference, writePreference } from '@workspace/ui/lib/browser-storage';
import { ChevronDown, ChevronRight, Ellipsis, X } from 'lucide-react';
import {
  type ComponentProps,
  type Ref,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { TrajectoryClient, TrajectorySnapshot } from './contract.js';
import { TrajectoryToolbar, trajectoryRowHeight } from './frame.js';
import { TrajectoryInspector } from './inspector.js';
import { type LedgerRow, buildLedgerRows, callGroup } from './ledger-rows.js';
import { TrajectoryLoading } from './loading.js';
import {
  isSummaryRequest,
  matchesRecord,
  payloadText,
  recordKey,
  recordTitle,
  resultText,
  statusLabels,
} from './records.js';
import { trajectoryRoles } from './roles.js';
import { type TimeRange, type TimelineSpan, timelineSpans } from './timeline-spans.js';
import { TrajectoryTimeline } from './timeline.js';
import { useLedgerVirtualizer } from './use-ledger-virtualizer.js';

const empty: TrajectorySnapshot['requests'] = [];
const durationStorageKey = 'beluga.trajectory.duration';
const defaultInspectorWidth = '38%';
const inspectorWidthStepPx = 24;
const rowControlHover = 'hover:bg-transparent dark:hover:bg-transparent';
// Paint the translucent border over the base surface, outside the row's hover color.
const turnDivider =
  '[&>td]:relative [&>td]:after:pointer-events-none [&>td]:after:absolute [&>td]:after:inset-x-0 [&>td]:after:top-0 [&>td]:after:h-0.5 [&>td]:after:border-t-2 [&>td]:after:border-border [&>td]:after:bg-background';

type Selection = {
  request: TrajectoryRequest;
  record?: TrajectoryRecord;
  modelRequest?: boolean;
};

function matchingSpanKeys(spans: readonly TimelineSpan[], term: string) {
  if (!term) {
    return undefined;
  }
  return new Set(
    spans.flatMap(({ key, record, request, turnIndex, requestNumber }) => {
      if (
        !matchesRecord(record, term) &&
        !`turn ${turnIndex + 1}`.includes(term) &&
        !(requestNumber && `request #${requestNumber}`.includes(term))
      ) {
        return [];
      }
      return record.kind === 'tool' && record.modelRequestId
        ? [key, `${request.id}/${record.modelRequestId}`]
        : [key];
    }),
  );
}

function toggle(set: ReadonlySet<string>, id: string) {
  const next = new Set(set);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return next;
}

export function TrajectoryView({
  sessionId,
  loadModelInput,
  snapshot,
  query,
  term,
  invalidSearch,
  onSearch,
  onLoadEarlier,
}: {
  sessionId: string;
  snapshot?: TrajectorySnapshot;
  loadModelInput?: TrajectoryClient['loadModelInput'];
  query: string;
  term: string;
  invalidSearch: boolean;
  onSearch: (query: string) => void;
  onLoadEarlier: () => void;
}) {
  const requests = snapshot?.requests ?? empty;

  const [duration, setDuration] = useState(() => readPreference(durationStorageKey) === 'true');
  const [foldedTurns, setFoldedTurns] = useState<ReadonlySet<string>>(() => new Set());
  const [foldedCalls, setFoldedCalls] = useState<ReadonlySet<string>>(() => new Set());
  const [range, setRange] = useState<TimeRange>();
  const [selected, setSelected] = useState<{
    requestId: string;
    recordId?: string;
    modelRequest?: boolean;
    revealForTerm?: string;
  }>();
  const [tab, setTab] = useState('Summary');
  const { surface, narrow } = useTrajectoryWidth();
  const viewportRef = useRef<HTMLDivElement>(null);
  const inspectorHeadingRef = useRef<HTMLSpanElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const pendingRevealRef = useRef<string | null>(null);
  const followTailRef = useRef(true);
  const prependHeightRef = useRef<number | null>(null);
  const panelRef = useRef<InspectorPanelHandle>(null);

  const visible = useMemo(() => requests.map(({ request }) => request), [requests]);
  const visibleCallGroups = visible.flatMap((request) =>
    request.records.flatMap((record) =>
      record.kind === 'tool' ? [callGroup(request, record)] : [],
    ),
  );
  const allTurnsFolded =
    visible.length > 0 && visible.every((request) => foldedTurns.has(request.id));
  const allCallsFolded =
    visibleCallGroups.length > 0 && visibleCallGroups.every((group) => foldedCalls.has(group));
  const spans = useMemo(
    () => timelineSpans(visible, duration, 0, requests),
    [visible, duration, requests],
  );

  const spanByKey = useMemo(() => new Map(spans.map((span) => [span.key, span])), [spans]);

  const selectedTurn = requests.find(({ request }) => request.id === selected?.requestId);
  const selectedRequest = selectedTurn?.request;
  const selectedRecord = selectedRequest?.records.find(({ id }) => id === selected?.recordId);
  const selectedKey =
    selectedRequest && selectedRecord ? recordKey(selectedRequest, selectedRecord) : undefined;
  const revealedKey = selected?.revealForTerm === term ? selectedKey : undefined;
  const matches = useMemo(() => {
    const keys = matchingSpanKeys(spans, term);
    if (keys && revealedKey) {
      keys.add(revealedKey);
    }
    return keys;
  }, [spans, term, revealedKey]);
  const selectedModelNumber =
    selected?.modelRequest && selectedKey ? spanByKey.get(selectedKey)?.requestNumber : undefined;
  const inspectorOpen = Boolean(selectedRequest);
  const ledgerRows = useMemo(
    () =>
      buildLedgerRows({
        turns: requests,
        hasEarlier: Boolean(snapshot?.before),
        term,
        foldedTurns,
        foldedCalls,
        matches,
      }),
    [requests, snapshot?.before, term, foldedTurns, foldedCalls, matches],
  );
  const scrollToRowRef = useRef<((index: number, align: 'auto' | 'end') => void) | null>(null);

  useTrajectoryScroll({
    viewportRef,
    scrollToRowRef,
    pendingRevealRef,
    prependHeightRef,
    followTailRef,
    ledgerRows,
    term,
    selected,
    narrow,
  });

  useLayoutEffect(() => {
    if (inspectorOpen) {
      inspectorHeadingRef.current?.focus({ preventScroll: true });
    }
  }, [inspectorOpen, narrow]);

  function select(
    { request, record, modelRequest }: Selection,
    trigger?: HTMLElement,
    reveal = false,
  ) {
    if (trigger) {
      lastTriggerRef.current = trigger;
    }
    if (record && reveal && !isSummaryRequest(record)) {
      followTailRef.current = false;
      pendingRevealRef.current = recordKey(request, record);
      setFoldedTurns((current) => new Set([...current].filter((id) => id !== request.id)));
      if (record.kind === 'tool') {
        setFoldedCalls(
          (current) => new Set([...current].filter((id) => id !== callGroup(request, record))),
        );
      }
    }
    const recordId = record?.id;
    setSelected((current) => {
      const alreadyRevealed =
        current?.requestId === request.id &&
        current.recordId === recordId &&
        current.revealForTerm === term;
      return {
        requestId: request.id,
        recordId,
        modelRequest,
        revealForTerm: reveal || alreadyRevealed ? term : undefined,
      };
    });
  }

  function close(restore: boolean) {
    pendingRevealRef.current = null;
    setSelected(undefined);
    if (restore) {
      requestAnimationFrame(() => {
        const trigger = lastTriggerRef.current;
        if (trigger?.isConnected && trigger.getClientRects().length) {
          trigger.focus();
        } else {
          searchRef.current?.focus();
        }
      });
    }
  }

  function timelineSelect(key: string) {
    const span = spanByKey.get(key);
    if (span) {
      select(span, searchRef.current ?? undefined, true);
    }
  }

  function selectInInspector(selection: Selection) {
    select(selection, undefined, true);
    inspectorHeadingRef.current?.focus({ preventScroll: true });
  }

  const inspector = selectedRequest && (
    <TrajectoryDetails
      sessionId={sessionId}
      request={selectedRequest}
      record={selectedRecord}
      turnNumber={selectedTurn.turn}
      requestNumber={selectedModelNumber}
      modelRequest={selected?.modelRequest === true}
      step={selectedKey ? spanByKey.get(selectedKey)?.step : undefined}
      narrow={narrow}
      heading={inspectorHeadingRef}
      panel={panelRef}
      loadModelInput={loadModelInput}
      tab={tab}
      onTab={setTab}
      onClose={() => close(true)}
      onSelect={selectInInspector}
    />
  );

  const phase = snapshot?.phase;
  return (
    <section ref={surface} aria-label="Trajectory" className="flex h-full min-h-0 min-w-0 flex-col">
      <TrajectoryToolbar
        controls={{
          duration,
          turnsFolded: allTurnsFolded,
          callsFolded: allCallsFolded,
          hasTurns: visible.length > 0,
          hasCalls: visibleCallGroups.length > 0,
          search: searchRef,
          query,
          invalidSearch,
          toggleDuration: () => {
            setDuration(!duration);
            setRange(undefined);
            writePreference(durationStorageKey, String(!duration));
          },
          toggleTurns: () =>
            setFoldedTurns(new Set(allTurnsFolded ? [] : visible.map(({ id }) => id))),
          toggleCalls: () => setFoldedCalls(new Set(allCallsFolded ? [] : visibleCallGroups)),
          onSearch: (value) => {
            pendingRevealRef.current = null;
            followTailRef.current = false;
            if (viewportRef.current && value.trim()) {
              viewportRef.current.scrollTop = 0;
            }
            onSearch(value);
          },
        }}
      />
      <TrajectoryTimeline
        key={String(duration)}
        spans={spans}
        selected={selectedKey}
        matches={matches}
        range={range}
        onRange={setRange}
        onSelect={timelineSelect}
      />
      {matches?.size === 0 && (
        <span className="sr-only" role="status">
          No matching records.
        </span>
      )}
      {phase === 'reconnecting' && (
        <span className="px-2 py-1 text-xs text-muted-foreground" role="status">
          Reconnecting…
        </span>
      )}
      <div className="relative min-h-0 flex-1">
        <ResizablePanelGroup orientation="horizontal">
          <ResizablePanel id="trajectory-ledger" minSize={narrow ? 0 : '280px'}>
            <div
              ref={viewportRef}
              inert={narrow && inspectorOpen}
              aria-label="Trajectory records"
              className="[container-type:inline-size] h-full overflow-auto overscroll-contain pb-[var(--conversation-composer-clearance,0px)]"
              onClick={(event) => {
                if (event.target === event.currentTarget) {
                  close(false);
                  setRange(undefined);
                }
              }}
              onScroll={(event) => {
                const list = event.currentTarget;
                followTailRef.current =
                  !term && list.scrollHeight - list.clientHeight - list.scrollTop <= 8;
              }}
            >
              <TrajectoryLedger
                phase={phase}
                loading={phase === 'loading' && requests.length === 0}
                rows={ledgerRows}
                narrow={narrow}
                viewportRef={viewportRef}
                scrollToRowRef={scrollToRowRef}
                loadingEarlier={Boolean(snapshot?.loadingEarlier)}
                selectedKey={selectedKey}
                modelRequestSelected={selected?.modelRequest}
                selectedTurnId={selectedRecord ? undefined : selectedRequest?.id}
                range={range}
                spans={spanByKey}
                select={select}
                toggleCalls={(id) => setFoldedCalls((current) => toggle(current, id))}
                toggleTurn={(id) => setFoldedTurns((current) => toggle(current, id))}
                onLoadEarlier={() => {
                  prependHeightRef.current = viewportRef.current?.scrollHeight ?? null;
                  followTailRef.current = false;
                  onLoadEarlier();
                }}
              />
            </div>
          </ResizablePanel>
          {!narrow && inspector && (
            <>
              <ResizableHandle aria-label="Resize event details" />
              <ResizablePanel
                id="trajectory-details"
                panelRef={panelRef}
                defaultSize={defaultInspectorWidth}
                minSize="320px"
                maxSize="440px"
              >
                {inspector}
              </ResizablePanel>
            </>
          )}
        </ResizablePanelGroup>
        {narrow && inspector}
      </div>
    </section>
  );
}

function useTrajectoryScroll({
  viewportRef,
  scrollToRowRef,
  pendingRevealRef,
  prependHeightRef,
  followTailRef,
  ledgerRows,
  term,
  selected,
  narrow,
}: {
  viewportRef: RefObject<HTMLDivElement | null>;
  scrollToRowRef: RefObject<((index: number, align: 'auto' | 'end') => void) | null>;
  pendingRevealRef: RefObject<string | null>;
  prependHeightRef: RefObject<number | null>;
  followTailRef: RefObject<boolean>;
  ledgerRows: readonly LedgerRow[];
  term: string;
  selected: unknown;
  narrow: boolean;
}) {
  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element?.clientHeight) {
      return;
    }

    // Reveal an explicit selection before applying automatic scroll rules.
    const reveal = pendingRevealRef.current;
    if (reveal) {
      const targetIndex = ledgerRows.findIndex(
        (row) => row.kind === 'record' && row.recordKey === reveal,
      );
      if (targetIndex >= 0) {
        scrollToRowRef.current?.(targetIndex, 'auto');
        pendingRevealRef.current = null;
        return;
      }
    }

    if (prependHeightRef.current !== null) {
      element.scrollTop += element.scrollHeight - prependHeightRef.current;
      prependHeightRef.current = null;
    } else if (followTailRef.current && !term) {
      element.scrollTop = element.scrollHeight;
    }
  }, [
    followTailRef,
    ledgerRows,
    narrow,
    pendingRevealRef,
    prependHeightRef,
    scrollToRowRef,
    selected,
    term,
    viewportRef,
  ]);
}

function useTrajectoryWidth() {
  const surfaceRef = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(true);
  useEffect(() => {
    const target = surfaceRef.current;
    if (!target) {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries.at(0);
      if (entry && entry.contentRect.width > 0) {
        setNarrow(entry.contentRect.width < 760);
      }
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  return { surface: surfaceRef, narrow };
}

type InspectorPanelHandle =
  NonNullable<ComponentProps<typeof ResizablePanel>['panelRef']> extends Ref<infer Handle>
    ? Handle
    : never;

function TrajectoryDetails({
  sessionId,
  request,
  record,
  turnNumber,
  requestNumber,
  modelRequest,
  step,
  narrow,
  heading,
  panel,
  loadModelInput,
  tab,
  onTab,
  onClose,
  onSelect,
}: {
  sessionId: string;
  request: TrajectoryRequest;
  record?: TrajectoryRecord;
  turnNumber: number;
  requestNumber?: number;
  modelRequest: boolean;
  step?: number;
  narrow: boolean;
  heading: Ref<HTMLSpanElement>;
  panel: RefObject<InspectorPanelHandle | null>;
  loadModelInput?: TrajectoryClient['loadModelInput'];
  tab: string;
  onTab: (tab: string) => void;
  onClose: () => void;
  onSelect: (selection: Selection) => void;
}) {
  function adjustWidth(pixels: number) {
    const inspector = panel.current;
    if (inspector) {
      inspector.resize(`${inspector.getSize().inPixels + pixels}px`);
    }
  }

  return (
    <aside
      aria-label="Event details"
      className={`flex h-full min-h-0 min-w-0 flex-col bg-background ${narrow ? 'absolute inset-y-0 right-0 z-[5] w-11/12 max-w-105 border-l shadow-lg' : ''}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex min-h-10 shrink-0 items-center gap-2 border-b px-3">
        <span ref={heading} tabIndex={-1} className="min-w-0 flex-1 truncate text-xs font-medium">
          {requestNumber !== undefined && <>Request #{requestNumber} · </>}
          {modelRequest && requestNumber === undefined && <>Summary request · </>}
          {record && !modelRequest && (
            <>
              <span
                className={`mr-2 rounded-sm px-1 py-0.5 uppercase ${trajectoryRoles[record.kind].tag}`}
              >
                {trajectoryRoles[record.kind].label}
              </span>
              {record.kind === 'tool' && <>{record.name} · </>}
            </>
          )}
          Turn {turnNumber}
          {requestNumber === undefined && Boolean(step) && <> · Step {step}</>}
        </span>
        {!narrow && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button size="icon-xs" variant="ghost" aria-label="Inspector width" />}
            >
              <Ellipsis />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => adjustWidth(-inspectorWidthStepPx)}>
                Narrower
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => adjustWidth(inspectorWidthStepPx)}>
                Wider
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => panel.current?.resize(defaultInspectorWidth)}>
                Reset width
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <Button
          variant="ghost"
          size="icon-xs"
          className="touch-target shrink-0"
          aria-label="Close details"
          onClick={() => onClose()}
        >
          <X />
        </Button>
      </div>
      <TrajectoryInspector
        sessionId={sessionId}
        loadModelInput={loadModelInput}
        record={record}
        request={request}
        modelRequest={modelRequest}
        activeTab={tab}
        onTab={onTab}
        onTurn={() => onSelect({ request })}
        onRecord={(record) => onSelect({ request, record })}
        onModelRequest={(record) => onSelect({ request, record, modelRequest: true })}
      />
    </aside>
  );
}

function TrajectoryLedger({
  phase,
  loading,
  rows,
  narrow,
  viewportRef,
  scrollToRowRef,
  loadingEarlier,
  selectedKey,
  modelRequestSelected,
  selectedTurnId,
  range,
  spans,
  select,
  toggleCalls,
  toggleTurn,
  onLoadEarlier,
}: {
  phase?: TrajectorySnapshot['phase'];
  loading: boolean;
  rows: readonly LedgerRow[];
  narrow: boolean;
  viewportRef: RefObject<HTMLDivElement | null>;
  scrollToRowRef: RefObject<((index: number, align: 'auto' | 'end') => void) | null>;
  loadingEarlier: boolean;
  selectedKey?: string;
  modelRequestSelected?: boolean;
  selectedTurnId?: string;
  range?: TimeRange;
  spans: ReadonlyMap<string, TimelineSpan>;
  select: (selection: Selection, trigger?: HTMLElement, reveal?: boolean) => void;
  toggleCalls: (id: string) => void;
  toggleTurn: (id: string) => void;
  onLoadEarlier: () => void;
}) {
  const { items: rawVirtualItems, totalSize } = useLedgerVirtualizer({
    rows,
    rowHeight: narrow ? 52 : 32,
    viewportRef,
    scrollToRowRef,
  });
  const virtualItems = rawVirtualItems.filter((item) => item.index < rows.length);
  const paddingTop = virtualItems.length > 0 ? virtualItems[0].start : 0;
  const paddingBottom =
    virtualItems.length > 0
      ? Math.max(0, totalSize - virtualItems[virtualItems.length - 1].end)
      : 0;

  return (
    <>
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
          {paddingTop > 0 && (
            <tr aria-hidden="true" style={{ height: `${paddingTop}px` }}>
              <td colSpan={3} className="border-0 p-0" />
            </tr>
          )}
          {virtualItems.map((virtualRow) => {
            const item = rows[virtualRow.index];
            if (item.kind === 'earlier') {
              return (
                <TableRow key={item.key}>
                  <TableCell colSpan={3} className="px-2 py-1">
                    <Button
                      variant="ghost"
                      size="xs"
                      className="touch-target"
                      onClick={onLoadEarlier}
                      disabled={loadingEarlier}
                    >
                      Load earlier records
                    </Button>
                  </TableCell>
                </TableRow>
              );
            }
            if (item.kind === 'collapsed-calls') {
              const label = `${item.count} ${item.allowSingular && item.count === 1 ? 'tool call' : 'tool calls'}`;
              return (
                <CollapsedRows
                  key={item.key}
                  label={label}
                  onExpand={() => toggleCalls(item.groupKey)}
                />
              );
            }
            if (item.kind === 'hidden-records') {
              return (
                <CollapsedRows
                  key={item.key}
                  label={`${item.count} more records`}
                  onExpand={() => toggleTurn(item.requestId)}
                />
              );
            }
            if (item.kind === 'empty-turn') {
              return (
                <TableRow key={item.key}>
                  <TableCell className="px-2 py-1">Turn {item.turnNumber}</TableCell>
                  <TableCell colSpan={2}>{statusLabels[item.request.status]}</TableCell>
                </TableRow>
              );
            }
            return (
              <TrajectoryRecordRow
                key={item.key}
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
    </>
  );
}

function TrajectoryRecordRow({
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
  item: Extract<LedgerRow, { kind: 'record' }>;
  selectedKey?: string;
  modelRequestSelected?: boolean;
  turnSelected: boolean;
  range?: TimeRange;
  spans: ReadonlyMap<string, TimelineSpan>;
  select: (selection: Selection, trigger?: HTMLElement, reveal?: boolean) => void;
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

function CollapsedRows({ label, onExpand }: { label: string; onExpand: () => void }) {
  return (
    <TableRow>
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
