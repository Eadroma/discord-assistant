import type { CiState, OpenPullRequest } from '../services/PullRequestClient.js';
import { escapeMarkdown } from './markdown.js';

/** PR ouverte et, si elle a pu être lue, l'état de sa CI et de ses relectures. */
export interface PendingPr {
  readonly pr: OpenPullRequest;
  readonly status:
    | { readonly ci: CiState; readonly reviewed: boolean; readonly changesRequested: boolean }
    | undefined;
}

export const NO_PENDING_PRS = 'Aucune PR ouverte.';
export const PENDING_PRS_TITLE = 'PR ouvertes';
export const PENDING_PRS_UNAVAILABLE =
  'GitHub est indisponible pour le moment. Réessaie plus tard.';
/** Lignes affichées au plus, puis « et N autres ». */
export const MAX_PENDING_LINES = 15;
/** Longueur maximale de la description d'un embed Discord. */
export const EMBED_DESCRIPTION_LIMIT = 4096;
const MAX_TITLE = 80;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Lien affiché : github.com en https, sans caractère qui sortirait du lien Markdown. */
export const SAFE_URL = /^https:\/\/github\.com\/(?!.*\.\.)[A-Za-z0-9_.\-/]+$/;

const CI_LABEL: Readonly<Record<CiState, string>> = {
  success: 'CI verte',
  failure: 'CI rouge',
  pending: 'CI en cours',
  none: 'sans CI',
};

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** PR de la plus ancienne à la plus récente (copie). */
export function sortPendingPrs<T extends { readonly pr: OpenPullRequest }>(prs: readonly T[]): T[] {
  return [...prs].sort(
    (a, b) =>
      a.pr.createdAt.getTime() - b.pr.createdAt.getTime() ||
      a.pr.repo.localeCompare(b.pr.repo) ||
      a.pr.number - b.pr.number,
  );
}

/** Ancienneté courte : « 3 j » à partir d'un jour, sinon « 5 h », et « < 1 h ». */
export function formatAge(since: Date, now: Date): string {
  const ms = Math.max(0, now.getTime() - since.getTime());
  if (ms >= DAY_MS) return `${String(Math.floor(ms / DAY_MS))} j`;
  if (ms >= HOUR_MS) return `${String(Math.floor(ms / HOUR_MS))} h`;
  return '< 1 h';
}

/**
 * Description de l'embed de `/pr` : une ligne par PR (de la plus ancienne à la plus récente),
 * `MAX_PENDING_LINES` au plus, puis « et N autres ». `total` compte toutes les PR ouvertes (les
 * lignes non détaillées comprises). Ne dépasse jamais {@link EMBED_DESCRIPTION_LIMIT}.
 */
export function formatPendingPrs(
  prs: readonly PendingPr[],
  options: { readonly now: Date; readonly total?: number; readonly truncated?: boolean },
): string {
  const total = Math.max(options.total ?? prs.length, prs.length);
  if (total === 0) return NO_PENDING_PRS;
  const lines = sortPendingPrs(prs)
    .slice(0, MAX_PENDING_LINES)
    .map((item) => line(item, options.now));
  const footer = (shown: number): string[] => {
    const rest = total - shown;
    const notes: string[] = [];
    if (rest > 0) notes.push(`et ${String(rest)} ${rest > 1 ? 'autres' : 'autre'}`);
    if (options.truncated === true) notes.push('liste incomplète (limite de la recherche GitHub)');
    return notes;
  };
  // Garde-fou : on retire des lignes (comptées dans « et N autres ») plutôt que de dépasser.
  while (
    lines.length > 0 &&
    [...lines, ...footer(lines.length)].join('\n').length > EMBED_DESCRIPTION_LIMIT
  ) {
    lines.pop();
  }
  return [...lines, ...footer(lines.length)].join('\n');
}

function line({ pr, status }: PendingPr, now: Date): string {
  const url = SAFE_URL.test(pr.url)
    ? pr.url
    : `https://github.com/${pr.repo}/pull/${String(pr.number)}`;
  const text = `${pr.repo}#${String(pr.number)} ${pr.title}`;
  const parts = [
    `[${safeText(text)}](${url})`,
    ...(pr.draft ? ['brouillon'] : []),
    status === undefined ? 'CI inconnue' : CI_LABEL[status.ci],
    reviews(status),
    formatAge(pr.createdAt, now),
  ];
  return `- ${parts.join(' · ')}`;
}

function reviews(status: PendingPr['status']): string {
  if (status === undefined) return 'relectures inconnues';
  if (status.changesRequested) return 'changements demandés';
  return status.reviewed ? 'relue' : 'pas de relecture';
}

/**
 * Texte venu d'un auteur de PR : une seule ligne, coupé à `MAX_TITLE` graphèmes, Markdown et
 * mentions échappés, et `://` coupé par une espace sans chasse (aucun lien créé).
 */
function safeText(value: string): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  const parts = Array.from(graphemes.segment(oneLine), (g) => g.segment);
  const short = parts.length > MAX_TITLE ? `${parts.slice(0, MAX_TITLE - 1).join('')}…` : oneLine;
  return escapeMarkdown(short).replace(/:\/\//g, ':\u200b//');
}
