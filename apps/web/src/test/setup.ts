import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { configurePreferenceStorage } from '@workspace/ui/lib/browser-storage';
import { afterEach, beforeEach, vi } from 'vitest';

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
});

afterEach(() => {
  cleanup();
  configurePreferenceStorage(undefined);
  localStorage.clear();
  vi.unstubAllGlobals();
});
