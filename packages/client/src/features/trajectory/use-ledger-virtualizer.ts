import {
  type ScrollToOptions,
  type VirtualItem,
  observeElementRect,
  useVirtualizer,
} from '@tanstack/react-virtual';
import { type RefObject, useEffect, useRef } from 'react';
import type { LedgerRow } from './ledger-rows.js';

const initialRect = { width: 800, height: 600 };

const observeViewportRect: typeof observeElementRect = (instance, cb) =>
  observeElementRect(instance, (rect) => {
    cb(
      rect.height > 0
        ? rect
        : { width: rect.width || initialRect.width, height: initialRect.height },
    );
  });

export interface LedgerVirtualizerResult {
  items: readonly VirtualItem[];
  totalSize: number;
  measureElement: (node: HTMLTableRowElement | null) => void;
  scrollToIndex: (
    index: number,
    options?: { align?: 'auto' | 'start' | 'center' | 'end'; behavior?: ScrollBehavior },
  ) => void;
  scrollToOffset: (offset: number, options?: ScrollToOptions) => void;
  scrollToEnd: (options?: { behavior?: ScrollBehavior }) => void;
  isAtEnd: (threshold?: number) => boolean;
}

export function useLedgerVirtualizer({
  rows,
  rowHeight,
  scrollMargin,
  anchorTo,
  followOnAppend,
  viewportRef,
}: {
  rows: readonly LedgerRow[];
  rowHeight: number;
  scrollMargin: number;
  anchorTo: 'start' | 'end';
  followOnAppend: boolean;
  viewportRef: RefObject<HTMLDivElement | null>;
}): LedgerVirtualizerResult {
  'use no memo';
  // TanStack Virtual exposes an imperative instance; isolate it in a `'use no memo'` hook.
  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLTableRowElement>({
    count: rows.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => rowHeight,
    measureElement: (element) => element.getBoundingClientRect().height || rowHeight,
    overscan: 12,
    getItemKey: (index) => rows[index].key,
    observeElementRect: observeViewportRect,
    initialRect,
    scrollMargin,
    anchorTo,
    followOnAppend,
    scrollEndThreshold: 8,
  });

  const previousRowHeightRef = useRef(rowHeight);
  useEffect(() => {
    if (previousRowHeightRef.current !== rowHeight) {
      previousRowHeightRef.current = rowHeight;
      virtualizer.measure();
    }
  }, [rowHeight, virtualizer]);

  return {
    items: virtualizer.getVirtualItems(),
    totalSize: virtualizer.getTotalSize(),
    measureElement: virtualizer.measureElement,
    scrollToIndex: virtualizer.scrollToIndex,
    scrollToOffset: virtualizer.scrollToOffset,
    scrollToEnd: virtualizer.scrollToEnd,
    isAtEnd: virtualizer.isAtEnd,
  };
}
