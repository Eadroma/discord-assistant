import type { FetchLike } from '../../src/services/GitHubClient.js';

export interface FetchCall {
  readonly url: string;
  readonly method: string;
  readonly redirect: RequestInit['redirect'];
  readonly hasSignal: boolean;
}

/** Réponse simulée : un statut, ou une erreur levée par `fetch` (`timeout`, `network`). */
export type FakeAnswer = number | 'timeout' | 'network';

/**
 * `fetch` simulé : `answer(url, method)` décide de la réponse. Garde chaque appel et dit si le
 * corps d'une réponse a été annulé.
 */
export function fakeFetch(answer: (url: string, method: string) => FakeAnswer) {
  const calls: FetchCall[] = [];
  const cancelled: string[] = [];
  const fetch: FetchLike = (url, init) => {
    const method = init.method ?? 'GET';
    calls.push({ url, method, redirect: init.redirect, hasSignal: init.signal != null });
    const result = answer(url, method);
    if (result === 'timeout') {
      return Promise.reject(new DOMException('délai dépassé', 'TimeoutError'));
    }
    if (result === 'network') return Promise.reject(new TypeError('fetch failed'));
    const body = new ReadableStream({
      cancel: () => {
        cancelled.push(`${method} ${url}`);
      },
    });
    const nullBody = method === 'HEAD' || result === 204 || result === 304;
    return Promise.resolve(new Response(nullBody ? null : body, { status: result }));
  };
  return { fetch, calls, cancelled };
}
