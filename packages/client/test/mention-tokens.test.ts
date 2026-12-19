import assert from 'node:assert/strict';
import { expect, test, vi } from 'vitest';
import {
  applyMentionReplacement,
  findMentionToken,
} from '../src/features/conversation/composer/mention-suggestions.js';
import {
  getBusySendBehavior,
  setBusySendBehavior,
  subscribeBusySendBehavior,
} from '../src/features/conversation/data/busy-send-preference.js';

test('detects @ mention tokens at start or after whitespace and ignores email addresses', () => {
  expect(findMentionToken('@', 1)).toEqual({ start: 0, end: 1, query: '' });
  expect(findMentionToken('@src/app', 8)).toEqual({ start: 0, end: 8, query: 'src/app' });
  expect(findMentionToken('Check @comp and fix', 11)).toEqual({
    start: 6,
    end: 11,
    query: 'comp',
  });
  expect(findMentionToken('Line 1\n@README', 14)).toEqual({
    start: 7,
    end: 14,
    query: 'README',
  });
  expect(findMentionToken('Email user@example.com', 22)).toBeNull();
  expect(findMentionToken('Check @src/app.ts ', 18)).toBeNull();
});

test('replaces @ mention token with relative path and trailing slash for directories', () => {
  const fileToken = findMentionToken('Review @comp', 12);
  assert(fileToken);
  expect(
    applyMentionReplacement('Review @comp', fileToken, {
      path: 'src/composer.tsx',
      kind: 'file',
    }),
  ).toEqual({
    nextText: 'Review @src/composer.tsx ',
    nextCaret: 25,
  });

  const dirToken = findMentionToken('Inspect @pack now', 13);
  assert(dirToken);
  expect(
    applyMentionReplacement('Inspect @pack now', dirToken, {
      path: 'packages/client',
      kind: 'directory',
    }),
  ).toEqual({
    nextText: 'Inspect @packages/client/ now',
    nextCaret: 26,
  });

  const newlineToken = findMentionToken('@ma\nnext', 3);
  assert(newlineToken);
  expect(
    applyMentionReplacement('@ma\nnext', newlineToken, {
      path: 'main.ts',
      kind: 'file',
    }),
  ).toEqual({
    nextText: '@main.ts\nnext',
    nextCaret: 8,
  });
});

test('stores busy-send behavior preference and notifies subscribers', () => {
  const listener = vi.fn();
  const unsubscribe = subscribeBusySendBehavior(listener);
  try {
    setBusySendBehavior('queue');
    expect(getBusySendBehavior()).toBe('queue');

    setBusySendBehavior('stop-and-send');
    expect(getBusySendBehavior()).toBe('stop-and-send');
    expect(listener).toHaveBeenCalledTimes(1);

    setBusySendBehavior('stop-and-send');
    expect(listener).toHaveBeenCalledTimes(1);

    setBusySendBehavior('queue');
    expect(getBusySendBehavior()).toBe('queue');
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
    setBusySendBehavior('queue');
  }
});
