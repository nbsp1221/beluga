import { DatabaseSync } from 'node:sqlite';
import type { Plugin } from '@workspace/runtime';
import { CONVERSATION_PATH } from '@workspace/protocol/host';
import { Hono } from 'hono';
import '../http/contract.js';
import '../workspace/services.js';
import './contract.js';
import { observeFlueTrajectory } from './flue-recorder.js';
import { mountTrajectoryRoutes } from './http.js';
import { createTrajectoryStore } from './store.js';

const trajectoryRoutePattern = new RegExp(
  `^${CONVERSATION_PATH.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/]+/(?:usage|trajectory(?:/[^/]+/[^/]+)?)$`,
);

export function createTrajectoryHost(databasePath: string): Plugin {
  return {
    id: 'trajectory',
    requires: ['apiRoutes', 'sessionExists', 'workspaceCatalog'],
    provides: ['trajectory'],
    setup(context) {
      const apiRoutes = context.get('apiRoutes');
      const sessionExists = context.get('sessionExists');
      const catalog = context.get('workspaceCatalog');
      const db = new DatabaseSync(databasePath);
      context.onDispose(() => db.close());
      const store = createTrajectoryStore(db);

      let contextWindow: (providerId: string, modelId: string) => number | undefined = () =>
        undefined;

      // Flue reconciles unfinished submissions during startup.
      const observation = observeFlueTrajectory(store, {
        ownsSession: sessionExists,
        selection: (id) => catalog.contextModel(id),
        contextWindow: (provider, model) => contextWindow(provider, model),
        reportFailure: (error) => reportFailure('activity', error),
      });
      context.onDispose(observation.dispose);

      const app = new Hono();
      mountTrajectoryRoutes(app, sessionExists, store, (id) => catalog.contextModel(id));
      context.onDispose(
        apiRoutes.register({
          id: 'trajectory',
          match: (pathname) => trajectoryRoutePattern.test(pathname),
          fetch: app.fetch,
        }),
      );

      context.provide('trajectory', {
        observeProvider: observation.observeProvider,
        bindModelContext(lookup) {
          contextWindow = lookup;
        },
        recordAcceptedInput(sessionId, submissionId, text, attachments) {
          const recordId = `input:${submissionId}`;
          try {
            // A retry with the same receipt keeps the original record.
            if (!store.get(sessionId, submissionId, recordId)) {
              store.put(sessionId, submissionId, {
                id: recordId,
                kind: 'user',
                text,
                ...(attachments?.length ? { attachments: [...attachments] } : {}),
                timestamp: new Date().toISOString(),
              });
            }
          } catch (error) {
            reportFailure('input', error);
          }
        },
        deleteSession(sessionId) {
          try {
            store.deleteSession(sessionId);
          } catch (error) {
            reportFailure('activity', error);
          }
        },
      });
    },
  };
}

function reportFailure(kind: 'activity' | 'input', error: unknown) {
  console.error(
    `Could not record Trajectory ${kind}`,
    error instanceof Error ? error.name : 'Unknown error',
  );
}
