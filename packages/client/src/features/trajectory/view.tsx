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
import { readPreference, writePreference } from '@workspace/ui/lib/browser-storage';
import { Ellipsis, X } from 'lucide-react';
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
import { TrajectoryToolbar } from './frame.js';
import { TrajectoryInspector } from './inspector.js';
import { buildLedgerRows, callGroup } from './ledger-rows.js';
import { TrajectoryLedger, type TrajectorySelection } from './ledger.js';
import { isSummaryRequest, matchesRecord, recordKey } from './records.js';
import { trajectoryRoles } from './roles.js';
import { type TimeRange, type TimelineSpan, timelineSpans } from './timeline-spans.js';
import { TrajectoryTimeline } from './timeline.js';

const empty: TrajectorySnapshot['requests'] = [];
const durationStorageKey = 'beluga.trajectory.duration';
const defaultInspectorWidth = '38%';
const inspectorWidthStepPx = 24;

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
  const inspectorHeadingRef = useRef<HTMLSpanElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const pendingRevealRef = useRef<string | null>(null);
  const ledgerActionsRef = useRef<{ pauseFollow: () => void; scrollToTop: () => void } | null>(
    null,
  );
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
  const hasEarlier = Boolean(snapshot?.before);
  const ledgerRows = useMemo(
    () =>
      buildLedgerRows({
        turns: requests,
        term,
        foldedTurns,
        foldedCalls,
        matches,
      }),
    [requests, term, foldedTurns, foldedCalls, matches],
  );

  useLayoutEffect(() => {
    if (inspectorOpen) {
      inspectorHeadingRef.current?.focus({ preventScroll: true });
    }
  }, [inspectorOpen, narrow]);

  function select(
    { request, record, modelRequest }: TrajectorySelection,
    trigger?: HTMLElement,
    reveal = false,
  ) {
    if (trigger) {
      lastTriggerRef.current = trigger;
    }
    if (record && reveal && !isSummaryRequest(record)) {
      ledgerActionsRef.current?.pauseFollow();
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

  function selectInInspector(selection: TrajectorySelection) {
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
            ledgerActionsRef.current?.pauseFollow();
            if (value.trim()) {
              ledgerActionsRef.current?.scrollToTop();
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
            <TrajectoryLedger
              phase={phase}
              loading={phase === 'loading' && requests.length === 0}
              rows={ledgerRows}
              inert={narrow && inspectorOpen}
              term={term}
              selected={selected}
              pendingRevealRef={pendingRevealRef}
              actionsRef={ledgerActionsRef}
              hasEarlier={hasEarlier}
              loadingEarlier={Boolean(snapshot?.loadingEarlier)}
              selectedKey={selectedKey}
              modelRequestSelected={selected?.modelRequest}
              selectedTurnId={selectedRecord ? undefined : selectedRequest?.id}
              range={range}
              spans={spanByKey}
              select={select}
              onBackgroundClick={() => {
                close(false);
                setRange(undefined);
              }}
              toggleCalls={(id) => setFoldedCalls((current) => toggle(current, id))}
              toggleTurn={(id) => setFoldedTurns((current) => toggle(current, id))}
              onLoadEarlier={onLoadEarlier}
            />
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
  onSelect: (selection: TrajectorySelection) => void;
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
