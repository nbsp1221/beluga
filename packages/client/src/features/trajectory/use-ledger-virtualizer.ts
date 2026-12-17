import {
  type VirtualItem,
  Virtualizer,
  elementScroll,
  observeElementOffset,
  observeElementRect,
} from '@tanstack/react-virtual';
import { type RefObject, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { createStore } from '../../state/store.js';
import type { LedgerRow } from './ledger-rows.js';

interface VirtualSnapshot {
  items: readonly VirtualItem[];
  totalSize: number;
}

const initialRect = { width: 800, height: 600 };

const observeViewportRect: typeof observeElementRect = (instance, cb) =>
  observeElementRect(instance, (rect) => {
    cb(
      rect.height > 0
        ? rect
        : { width: rect.width || initialRect.width, height: initialRect.height },
    );
  });

function readSnapshot(instance: Virtualizer<HTMLDivElement, HTMLTableRowElement>): VirtualSnapshot {
  return {
    items: instance.getVirtualItems(),
    totalSize: instance.getTotalSize(),
  };
}

function sameSnapshot(left: VirtualSnapshot, right: VirtualSnapshot) {
  if (left.totalSize !== right.totalSize || left.items.length !== right.items.length) {
    return false;
  }
  for (let i = 0; i < left.items.length; i += 1) {
    const a = left.items[i];
    const b = right.items[i];
    if (a.key !== b.key || a.index !== b.index || a.start !== b.start || a.end !== b.end) {
      return false;
    }
  }
  return true;
}

export function useLedgerVirtualizer({
  rows,
  rowHeight,
  viewportRef,
  scrollToRowRef,
}: {
  rows: readonly LedgerRow[];
  rowHeight: number;
  viewportRef: RefObject<HTMLDivElement | null>;
  scrollToRowRef: RefObject<((index: number, align: 'auto' | 'end') => void) | null>;
}): VirtualSnapshot {
  const [controller] = useState(() => {
    let publish!: (next: VirtualSnapshot) => void;
    let getSnapshot!: () => VirtualSnapshot;
    const instance = new Virtualizer<HTMLDivElement, HTMLTableRowElement>({
      count: rows.length,
      getScrollElement: () => null,
      estimateSize: () => rowHeight,
      overscan: 12,
      getItemKey: (index) => rows[index].key,
      observeElementRect: observeViewportRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      initialRect,
      onChange: (current) => {
        const next = readSnapshot(current);
        if (!sameSnapshot(getSnapshot(), next)) {
          publish(next);
        }
      },
    });
    const store = createStore<VirtualSnapshot>(readSnapshot(instance));
    publish = store.publish;
    getSnapshot = store.getSnapshot;
    return { instance, store };
  });

  useLayoutEffect(() => {
    const { instance, store } = controller;
    instance.setOptions({
      count: rows.length,
      getScrollElement: () => viewportRef.current,
      estimateSize: () => rowHeight,
      overscan: 12,
      getItemKey: (index) => rows[index].key,
      observeElementRect: observeViewportRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      initialRect,
      onChange: (current) => {
        const next = readSnapshot(current);
        if (!sameSnapshot(store.getSnapshot(), next)) {
          store.publish(next);
        }
      },
    });
    instance._willUpdate();
    const next = readSnapshot(instance);
    if (!sameSnapshot(store.getSnapshot(), next)) {
      store.publish(next);
    }
    scrollToRowRef.current = (index, align) => {
      instance.scrollToIndex(index, { align });
    };
  }, [controller, rowHeight, rows, scrollToRowRef, viewportRef]);

  useEffect(() => {
    const { instance, store } = controller;
    const cleanup = instance._didMount();
    instance._willUpdate();
    const next = readSnapshot(instance);
    if (!sameSnapshot(store.getSnapshot(), next)) {
      store.publish(next);
    }
    return () => {
      cleanup();
      scrollToRowRef.current = null;
    };
  }, [controller, scrollToRowRef]);

  return useSyncExternalStore(controller.store.subscribe, controller.store.getSnapshot);
}
