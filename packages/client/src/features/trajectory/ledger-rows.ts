import type { TrajectoryRecord, TrajectoryRequest } from '@workspace/protocol/host';
import type { TrajectorySnapshot } from './contract.js';
import { isSummaryRequest, recordKey } from './records.js';

const noFolds: ReadonlySet<string> = new Set();

export function callGroup(
  request: TrajectoryRequest,
  record: Extract<TrajectoryRecord, { kind: 'tool' }>,
) {
  return `${request.id}/${record.modelRequestId ?? 'tools'}`;
}

export type LedgerRow =
  | { kind: 'earlier'; key: string }
  | {
      kind: 'record';
      key: string;
      recordKey: string;
      request: TrajectoryRequest;
      record: TrajectoryRecord;
      turnNumber: number;
      turnStart: boolean;
      canFoldTurn: boolean;
      hiddenTurnRecords: number;
      hasCalls: boolean;
      canFoldCalls: boolean;
      callsFolded: boolean;
    }
  | {
      kind: 'collapsed-calls';
      key: string;
      groupKey: string;
      count: number;
      allowSingular: boolean;
    }
  | {
      kind: 'hidden-records';
      key: string;
      requestId: string;
      count: number;
    }
  | {
      kind: 'empty-turn';
      key: string;
      request: TrajectoryRequest;
      turnNumber: number;
    };

export function buildLedgerRows({
  turns,
  hasEarlier,
  term,
  foldedTurns,
  foldedCalls,
  matches,
}: {
  turns: TrajectorySnapshot['requests'];
  hasEarlier: boolean;
  term: string;
  foldedTurns: ReadonlySet<string>;
  foldedCalls: ReadonlySet<string>;
  matches?: ReadonlySet<string>;
}): LedgerRow[] {
  const rows: LedgerRow[] = [];
  if (hasEarlier) {
    rows.push({ kind: 'earlier', key: 'earlier' });
  }

  for (const turn of turns) {
    const { request, turn: turnNumber } = turn;
    const folded = foldedTurns.has(request.id) && !term;
    const source = request.records.filter(
      (record) =>
        !isSummaryRequest(record) && (!matches || matches.has(recordKey(request, record))),
    );
    if (matches && !source.length) {
      continue;
    }

    const initialPrompt = source[0]?.kind === 'system' && source[0].initial;
    const records = folded ? source.slice(0, initialPrompt ? 2 : 1) : source;
    const hidden = source.length - records.length;
    const canFoldTurn = !term && source.length > (initialPrompt ? 2 : 1);
    const canFoldCalls = !term && !folded;
    const activeFoldedCalls = term || folded ? noFolds : foldedCalls;

    const callCounts = new Map<string, number>();
    for (const record of records) {
      if (record.kind !== 'tool') {
        continue;
      }
      const group = callGroup(request, record);
      callCounts.set(group, (callCounts.get(group) ?? 0) + 1);
    }

    const firstRecord = records.at(0);
    const firstTurnRow = firstRecord?.kind === 'system' && firstRecord.initial ? 1 : 0;

    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (record.kind === 'tool' && activeFoldedCalls.has(callGroup(request, record))) {
        continue;
      }
      const key = recordKey(request, record);
      const hasCalls = record.kind === 'assistant' && callCounts.has(key);
      const callsFolded = activeFoldedCalls.has(key);
      rows.push({
        kind: 'record',
        key,
        recordKey: key,
        request,
        record,
        turnNumber,
        turnStart: index === firstTurnRow,
        canFoldTurn,
        hiddenTurnRecords: hidden,
        hasCalls,
        canFoldCalls,
        callsFolded,
      });

      const collapsedCalls = callsFolded ? callCounts.get(key) : undefined;
      if (collapsedCalls) {
        rows.push({
          kind: 'collapsed-calls',
          key: `${key}:collapsed-calls`,
          groupKey: key,
          count: collapsedCalls,
          allowSingular: true,
        });
      }
    }

    if (hidden > 0) {
      rows.push({
        kind: 'hidden-records',
        key: `${request.id}:hidden-records`,
        requestId: request.id,
        count: hidden,
      });
    }

    const ungroupedCallsKey = `${request.id}/tools`;
    const ungroupedCalls = activeFoldedCalls.has(ungroupedCallsKey)
      ? callCounts.get(ungroupedCallsKey)
      : undefined;
    if (ungroupedCalls) {
      rows.push({
        kind: 'collapsed-calls',
        key: `${request.id}:ungrouped-calls`,
        groupKey: ungroupedCallsKey,
        count: ungroupedCalls,
        allowSingular: false,
      });
    }

    if (request.records.length === 0) {
      rows.push({
        kind: 'empty-turn',
        key: `${request.id}:empty`,
        request,
        turnNumber,
      });
    }
  }

  return rows;
}
