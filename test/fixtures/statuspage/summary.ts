import { readFileSync } from 'node:fs';
import type { StatusFetch, StatusService } from '../../../src/services/StatusPageClient.js';

/**
 * Extraits réduits des vrais `summary.json` publics (relevés le 2026-12-26) : quelques composants,
 * sans incident. Les tests ajoutent les incidents avec {@link incident}.
 */
export function summary(
  service: StatusService,
  incidents: unknown[] = [],
): Record<string, unknown> {
  const url = new URL(`./${service}-summary.json`, import.meta.url);
  const body = JSON.parse(readFileSync(url, 'utf8')) as Record<string, unknown>;
  return { ...body, incidents };
}

/** Incident au format Statuspage (forme d'un incident public de githubstatus.com, valeurs factices). */
export function incident(
  id: string,
  components: { id: string; group_id?: string | null }[],
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    name: `Incident ${id}`,
    status: 'investigating',
    impact: 'minor',
    shortlink: `https://stspg.io/${id}`,
    created_at: '2026-12-26T10:00:00.000Z',
    components: components.map((c) => ({
      id: c.id,
      name: 'Composant',
      status: 'degraded_performance',
      group_id: c.group_id ?? null,
    })),
    ...fields,
  };
}

export const SUMMARY_URLS: Readonly<Record<StatusService, string>> = {
  github: 'https://www.githubstatus.com/api/v2/summary.json',
  discord: 'https://discordstatus.com/api/v2/summary.json',
  vercel: 'https://www.vercel-status.com/api/v2/summary.json',
};

/** `fetch` simulé : chaque service répond ce que `pages` contient (corps JSON, `Response` ou erreur). */
export function fakeStatusFetch(pages: Partial<Record<StatusService, unknown>>): {
  fetch: StatusFetch;
  calls: { url: string; init: RequestInit }[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: StatusFetch = (url, init) => {
    calls.push({ url, init });
    const service = (Object.keys(SUMMARY_URLS) as StatusService[]).find(
      (s) => SUMMARY_URLS[s] === url,
    );
    if (service === undefined) return Promise.reject(new TypeError('URL inattendue'));
    const page = pages[service] ?? summary(service);
    if (page instanceof Error) return Promise.reject(page);
    if (page instanceof Response) return Promise.resolve(page.clone());
    return Promise.resolve(new Response(JSON.stringify(page), { status: 200 }));
  };
  return { fetch, calls };
}
