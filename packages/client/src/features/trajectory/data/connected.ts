import { QueryClient, QueryObserver } from '@tanstack/query-core';
import {
  CONVERSATION_PATH,
  type TrajectoryPage,
  trajectoryModelInputResponseSchema,
  trajectoryPageSchema,
  trajectorySearchSchema,
} from '@workspace/protocol/host';
import type { TrajectoryClient, TrajectorySnapshot } from '../contract.js';
import { createStore } from '../../../state/store.js';

export function createConnectedTrajectory(
  signal: AbortSignal,
  fetchHost: typeof fetch,
  queryClient: QueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  }),
): TrajectoryClient {
  const store = createStore(new Map<string, TrajectorySnapshot>());
  const earlier = new Map<string, () => Promise<void>>();
  const observedQueries = new Map<string, string>();
  return {
    getSnapshot: (id) => store.getSnapshot().get(id),
    subscribe: store.subscribe,
    async loadModelInput(id, submissionId, modelId, requestSignal) {
      const path = [id, 'trajectory', submissionId, modelId].map(encodeURIComponent).join('/');
      const response = await fetchHost(`${CONVERSATION_PATH}/${path}`, {
        signal: AbortSignal.any([signal, requestSignal]),
      });
      if (!response.ok) {
        throw new Error('Model input unavailable');
      }
      return trajectoryModelInputResponseSchema.parse(await response.json());
    },
    loadEarlier(id) {
      void earlier.get(id)?.();
    },
    observe(id, input) {
      const search = trajectorySearchSchema.safeParse(input);
      if (!search.success) {
        return () => {};
      }
      const query = search.data;
      const controller = new AbortController();
      const stopSignal = AbortSignal.any([signal, controller.signal]);

      const stopped = () => stopSignal.aborted;

      let etag: string | null = null;
      let latestPage: TrajectoryPage | undefined;
      let lastPublishedPage: TrajectoryPage | undefined;
      let hasLoaded = observedQueries.get(id) === query;
      let loadingEarlier = false;
      const path = `${CONVERSATION_PATH}/${encodeURIComponent(id)}/trajectory`;

      function update(nextSnapshot: TrajectorySnapshot) {
        const next = new Map(store.getSnapshot());
        next.set(id, nextSnapshot);
        store.publish(next);
      }

      const snapshot = () =>
        store.getSnapshot().get(id) ?? { phase: 'loading', before: null, requests: [] };

      const endpoint = (before?: number) => {
        const params = new URLSearchParams({ q: query });
        if (before !== undefined) {
          params.set('before', String(before));
        }
        return path + '?' + params.toString();
      };

      if (!hasLoaded) {
        observedQueries.delete(id);
        update({ phase: 'loading', before: null, requests: [] });
      }

      const queryKey = ['trajectory', id, query] as const;
      const observer = new QueryObserver<TrajectoryPage>(queryClient, {
        queryKey,
        staleTime: 0,
        retry: false,
        refetchOnWindowFocus: false,
        refetchIntervalInBackground: false,
        notifyOnChangeProps: ['data', 'status', 'error', 'fetchStatus'],
        refetchInterval: (q) =>
          q.state.data?.requests.some(({ request }) => request.status === 'in-progress')
            ? 750
            : 1500,
        queryFn: async ({ signal: querySignal }) => {
          const response = await fetchHost(endpoint(), {
            signal: AbortSignal.any([stopSignal, querySignal]),
            ...(etag ? { headers: { 'If-None-Match': etag } } : {}),
          });
          if (response.status === 304 && latestPage) {
            return latestPage;
          }
          if (!response.ok) {
            throw new Error('Trajectory history unavailable');
          }
          const page = trajectoryPageSchema.parse(await response.json());
          etag = response.headers.get('ETag');
          latestPage = page;
          return page;
        },
      });

      async function loadEarlier() {
        const { before, requests } = snapshot();
        if (!before || loadingEarlier || stopped()) {
          return;
        }
        const firstId = requests[0]?.request.id;

        const samePage = (current: TrajectorySnapshot) =>
          current.before === before && current.requests[0]?.request.id === firstId;

        loadingEarlier = true;
        update({ ...snapshot(), loadingEarlier: true });
        try {
          const response = await fetchHost(endpoint(before), { signal: stopSignal });
          if (!response.ok) {
            throw new Error('Earlier Trajectory records unavailable');
          }
          const page = trajectoryPageSchema.parse(await response.json());
          const current = snapshot();
          if (!stopped() && samePage(current)) {
            const latestFailed = observer.getCurrentResult().status === 'error';
            update({
              ...current,
              phase: latestFailed ? 'reconnecting' : 'live',
              before: page.before,
              requests: [...page.requests, ...current.requests],
            });
          }
        } catch {
          const current = snapshot();
          if (!stopped() && samePage(current)) {
            update({ ...current, phase: 'reconnecting' });
          }
        } finally {
          loadingEarlier = false;
          if (!stopped()) {
            update({ ...snapshot(), loadingEarlier: false });
          }
        }
      }

      earlier.set(id, loadEarlier);

      const unsubscribe = observer.subscribe((result) => {
        if (stopped() || result.fetchStatus === 'fetching') {
          return;
        }
        const current = snapshot();
        if (result.status === 'error') {
          const nextPhase = hasLoaded ? 'reconnecting' : 'unavailable';
          if (current.phase !== nextPhase) {
            update({ ...current, phase: nextPhase });
          }
          return;
        }
        if (result.status !== 'success') {
          return;
        }
        const page = result.data;
        if (
          current.phase === 'live' &&
          Boolean(current.loadingEarlier) === loadingEarlier &&
          page === lastPublishedPage
        ) {
          return;
        }
        hasLoaded = true;
        observedQueries.set(id, query);
        lastPublishedPage = page;
        const first = page.requests.at(0)?.turn;
        const overlaps = page.requests.some(({ request }) =>
          current.requests.some((cached) => cached.request.id === request.id),
        );
        const older =
          first === undefined || page.before === null || !overlaps
            ? []
            : current.requests.filter(({ turn }) => turn < first);
        update({
          phase: 'live',
          before: older.length ? current.before : page.before,
          requests: [...older, ...page.requests],
          loadingEarlier,
        });
      });

      return () => {
        const ownsSession = earlier.get(id) === loadEarlier;
        const wasLoadingEarlier = loadingEarlier;
        unsubscribe();
        observer.destroy();
        controller.abort();
        if (ownsSession) {
          earlier.delete(id);
          if (wasLoadingEarlier) {
            const current = snapshot();
            if (current.loadingEarlier) {
              update({ ...current, loadingEarlier: false });
            }
          }
        }
      };
    },
  };
}
