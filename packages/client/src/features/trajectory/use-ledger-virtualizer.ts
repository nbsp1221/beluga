import {
  type ScrollToOptions,
  type VirtualItem,
  observeElementRect,
  useVirtualizer,
} from '@tanstack/react-virtual';
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LedgerRow } from './ledger-rows.js';

const initialRect = { width: 800, height: 600 };
const compactViewportQuery = '(max-width: 767.98px)';
const desktopRowEstimatePx = 32.5;
const compactRowEstimatePx = 52.5;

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

function useCompactViewport() {
  const [compact, setCompact] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(compactViewportQuery).matches
      : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia(compactViewportQuery);

    const update = () => setCompact(media.matches);

    media.addEventListener('change', update);

    return () => media.removeEventListener('change', update);
  }, []);

  return compact;
}

export function useTrajectoryLedgerController({
  rows,
  hasEarlier,
  term,
  selected,
  viewportRef,
  pendingRevealRef,
  actionsRef,
}: {
  rows: readonly LedgerRow[];
  hasEarlier: boolean;
  term: string;
  selected: unknown;
  viewportRef: RefObject<HTMLDivElement | null>;
  pendingRevealRef: RefObject<string | null>;
  actionsRef: RefObject<{ pauseFollow: () => void; scrollToTop: () => void } | null>;
}) {
  const [followEnabled, setFollowEnabled] = useState(true);
  const [earlierHeight, setEarlierHeight] = useState<number | null>(null);
  const [viewportVisible, setViewportVisible] = useState(false);
  const compactViewport = useCompactViewport();
  const initialTailAppliedRef = useRef(false);
  const previousTermRef = useRef(term);

  const rowEstimate = compactViewport ? compactRowEstimatePx : desktopRowEstimatePx;
  const scrollMargin = hasEarlier ? (earlierHeight ?? rowEstimate) : 0;
  const {
    items: virtualItems,
    totalSize,
    measureElement,
    scrollToIndex,
    scrollToOffset,
    scrollToEnd,
    isAtEnd,
  } = useLedgerVirtualizer({
    rows,
    rowHeight: rowEstimate,
    scrollMargin,
    anchorTo: 'end',
    followOnAppend: !term && followEnabled,
    viewportRef,
  });

  const measureEarlierRow = useCallback((node: HTMLTableRowElement | null) => {
    const height = node?.getBoundingClientRect().height;
    if (height && height > 0) {
      setEarlierHeight((current) =>
        current !== null && Math.abs(current - height) < 0.25 ? current : height,
      );
    }
  }, []);

  useEffect(() => {
    const target = viewportRef.current;
    if (!target) {
      return;
    }

    const syncVisibility = () => setViewportVisible(target.clientHeight > 0);

    syncVisibility();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(syncVisibility);
    observer.observe(target);

    return () => observer.disconnect();
  }, [viewportRef]);

  useLayoutEffect(() => {
    actionsRef.current = {
      pauseFollow: () => setFollowEnabled(false),
      scrollToTop: () => scrollToOffset(0),
    };

    return () => {
      actionsRef.current = null;
    };
  }, [actionsRef, scrollToOffset]);

  useLayoutEffect(() => {
    if (previousTermRef.current !== term) {
      previousTermRef.current = term;
      if (term && viewportRef.current?.clientHeight) {
        scrollToOffset(0);
      }
    }
  }, [scrollToOffset, term, viewportRef]);

  useLayoutEffect(() => {
    if (initialTailAppliedRef.current || rows.length === 0) {
      return;
    }
    if (!viewportRef.current?.clientHeight) {
      return;
    }
    initialTailAppliedRef.current = true;
    if (!term && !pendingRevealRef.current) {
      scrollToEnd({ behavior: 'auto' });
    }
  }, [pendingRevealRef, rows.length, scrollToEnd, term, viewportRef, viewportVisible]);

  useLayoutEffect(() => {
    const reveal = pendingRevealRef.current;
    if (!reveal || !viewportRef.current?.clientHeight) {
      return;
    }
    const targetIndex = rows.findIndex((row) => row.kind === 'record' && row.recordKey === reveal);
    if (targetIndex >= 0) {
      scrollToIndex(targetIndex, { align: 'auto', behavior: 'auto' });
      pendingRevealRef.current = null;
    }
  }, [pendingRevealRef, rows, scrollToIndex, selected, viewportRef, viewportVisible]);

  return {
    virtualItems,
    totalSize,
    scrollMargin,
    measureElement,
    measureEarlierRow,
    pauseFollow: () => setFollowEnabled(false),
    onScroll: () => {
      if (!term && !followEnabled && isAtEnd(8)) {
        setFollowEnabled(true);
      }
    },
  };
}
