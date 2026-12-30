import { errorCode, type Logger } from '../core/Logger.js';
import { GitHubError, GitHubHttp, type FetchLike } from './GitHubHttp.js';
import { REPO } from './githubPatterns.js';

/** PR ouverte d'un dépôt du compte. `title` vient de GitHub : à échapper avant affichage. */
export interface OpenPullRequest {
  /** `propriétaire/nom`, validé par {@link REPO}. */
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly draft: boolean;
  readonly createdAt: Date;
}

export interface OpenPullRequests {
  readonly pullRequests: OpenPullRequest[];
  /** La recherche avait plus de résultats que la page lue (une seule recherche par appel). */
  readonly truncated: boolean;
}

/** État de la CI de la tête : `none` s'il n'y a ni check-run ni statut. */
export type CiState = 'success' | 'failure' | 'pending' | 'none';

export interface PullRequestStatus {
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  /** Check-runs et statuts combinés : un échec l'emporte, puis l'attente, puis le succès. */
  readonly ci: CiState;
  /** Au moins un relecteur dont la dernière relecture demande des changements. */
  readonly changesRequested: boolean;
  /** Au moins une relecture (hors simples commentaires) a été soumise. */
  readonly reviewed: boolean;
  readonly openedAt: Date;
}

/** PR fusionnée ou fermée sur une période. `title` et `body` viennent de GitHub. */
export interface ClosedPullRequest {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  /** Login GitHub de l'auteur (`dependabot[bot]` pour Dependabot) ; `undefined` s'il manque. */
  readonly author: string | undefined;
  readonly merged: boolean;
  readonly createdAt: Date;
  readonly closedAt: Date;
  /** Description de la PR (marqueur d'agent), `''` si vide. */
  readonly body: string;
  /**
   * Commits dont la date de committer est postérieure à la première relecture (même définition
   * que `reviewed` : approbation ou changements demandés ; ni un simple commentaire ni une
   * relecture rejetée ne comptent) ; `0` sans relecture ; `undefined` si le détail n'a pas pu
   * être lu ou si la PR dépasse {@link MAX_DETAILED}. Approximation : l'API ne donne pas la date de push.
   * Après un rebase, tous les commits réécrits prennent une date de committer récente : le chiffre
   * est alors surestimé.
   */
  readonly commitsAfterFirstReview: number | undefined;
  /**
   * Commits dont la date de committer est postérieure à l'ouverture de la PR : les corrections
   * poussées pendant la relecture, y compris quand elle se fait hors de GitHub. Les commits de
   * fusion (deux parents, « Update branch ») ne comptent pas. Mêmes cas `undefined` et même
   * approximation (rebase) que `commitsAfterFirstReview`.
   */
  readonly commitsAfterOpen: number | undefined;
}

export interface ClosedPullRequests {
  readonly pullRequests: ClosedPullRequest[];
  readonly truncated: boolean;
}

export interface PullRequestClient {
  /** PR ouvertes des dépôts de `username` : une seule recherche `is:pr is:open user:<login>`. */
  listOpenPullRequests(): Promise<OpenPullRequests>;
  /** CI de la tête, relectures et date d'ouverture. Lève `GitHubError('invalid-repo')` si besoin. */
  getPullRequestStatus(repo: string, number: number): Promise<PullRequestStatus>;
  /**
   * PR fusionnées ou fermées dans `[from, to[` : une seule recherche, puis le détail de chacune.
   * `details: false` s'en tient à la recherche : les nombres de commits sont `undefined`.
   */
  listPullRequestsClosedBetween(
    from: Date,
    to: Date,
    options?: { readonly details?: boolean },
  ): Promise<ClosedPullRequests>;
}

export interface GitHubPullRequestClientDeps {
  readonly username: string;
  readonly token: string;
  readonly logger: Logger;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
}

const PER_PAGE = 100;
/** Pages lues au plus pour une liste paginée (check-runs, relectures, commits). Jamais pour la recherche. */
const MAX_PAGES = 3;
/** PR fermées dont on lit relectures et commits, au plus, par appel. */
export const MAX_DETAILED = 10;
const SHA = /^[0-9a-f]{40}$/;
/** Login GitHub : rien qui puisse ajouter un qualificatif à la recherche. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPOS_PREFIX = 'https://api.github.com/repos/';

/** États lus pour le dernier verdict d'un relecteur : pas `COMMENTED` ni `PENDING`. */
const VERDICTS = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

const FAILED_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
]);

/**
 * PR et CI des dépôts du compte, en lecture seule, sur `GitHubHttp`. Chaque segment venu de
 * l'extérieur (`repo`, numéro, SHA) est validé puis encodé. Permissions du jeton fine-grained :
 * Pull requests, Checks et Commit statuses en lecture (en plus de Metadata).
 */
export class GitHubPullRequestClient implements PullRequestClient {
  private readonly username: string;
  private readonly logger: Logger;
  private readonly http: GitHubHttp;

  public constructor(deps: GitHubPullRequestClientDeps) {
    this.username = deps.username;
    this.logger = deps.logger;
    this.http = new GitHubHttp({ token: deps.token, fetch: deps.fetch, timeoutMs: deps.timeoutMs });
  }

  public async listOpenPullRequests(): Promise<OpenPullRequests> {
    const { items, truncated } = await this.search(`is:pr is:open user:${this.login()}`);
    const pullRequests = items.flatMap((item) => {
      const base = searchItem(item);
      if (base === undefined) return [];
      return [{ ...base, draft: item.draft === true }];
    });
    return { pullRequests, truncated };
  }

  public async getPullRequestStatus(repo: string, number: number): Promise<PullRequestStatus> {
    const path = pullPath(repo, number);
    const pull = await this.http.get(path);
    if (!isRecord(pull) || !isRecord(pull.head)) throw new GitHubError('invalid-response');
    const headSha = str(pull.head, 'sha');
    const openedAt = date(pull, 'created_at');
    if (headSha === undefined || !SHA.test(headSha) || openedAt === undefined) {
      throw new GitHubError('invalid-response');
    }
    const commit = `${repoPath(repo)}/commits/${encodeURIComponent(headSha)}`;
    const [checkRuns, combined, reviews] = await Promise.all([
      this.pages(`${commit}/check-runs`, (body) => (isRecord(body) ? body.check_runs : undefined)),
      this.http.get(`${commit}/status?per_page=${String(PER_PAGE)}`),
      this.pages(`${path}/reviews`, (body) => body),
    ]);
    const verdicts = latestVerdicts(reviews);
    return {
      repo,
      number,
      headSha,
      ci: worst(checkRunsState(checkRuns), combinedState(combined)),
      changesRequested: [...verdicts.values()].includes('CHANGES_REQUESTED'),
      reviewed: verdicts.size > 0,
      openedAt,
    };
  }

  public async listPullRequestsClosedBetween(
    from: Date,
    to: Date,
    { details = true }: { readonly details?: boolean } = {},
  ): Promise<ClosedPullRequests> {
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
      throw new GitHubError('invalid-range');
    }
    // La recherche est à la seconde : borne basse arrondie en dessous, haute au-dessus, puis
    // filtrage exact sur `[from, to[` ci-dessous.
    const range = `${isoSeconds(from)}..${isoSeconds(new Date(Math.ceil(to.getTime() / 1000) * 1000))}`;
    const { items, truncated } = await this.search(`is:pr user:${this.login()} closed:${range}`);
    const found = items.flatMap((item) => {
      const base = searchItem(item);
      const closedAt = date(item, 'closed_at');
      if (base === undefined || closedAt === undefined || closedAt < from || closedAt >= to) {
        return [];
      }
      const mergedAt = isRecord(item.pull_request)
        ? str(item.pull_request, 'merged_at')
        : undefined;
      return [
        {
          repo: base.repo,
          number: base.number,
          title: base.title,
          url: base.url,
          author: isRecord(item.user) ? str(item.user, 'login') : undefined,
          merged: mergedAt !== undefined,
          createdAt: base.createdAt,
          closedAt,
          body: str(item, 'body') ?? '',
        },
      ];
    });
    const pullRequests = await Promise.all(
      found.map(async (pr, i) => ({
        ...pr,
        ...(details && i < MAX_DETAILED
          ? await this.commitCounts(pr.repo, pr.number, pr.createdAt)
          : { commitsAfterFirstReview: undefined, commitsAfterOpen: undefined }),
      })),
    );
    return { pullRequests, truncated };
  }

  /** Commits après la première relecture et après l'ouverture (relectures, puis commits). */
  private async commitCounts(
    repo: string,
    number: number,
    openedAt: Date,
  ): Promise<{
    commitsAfterFirstReview: number | undefined;
    commitsAfterOpen: number | undefined;
  }> {
    try {
      const path = pullPath(repo, number);
      // L'une après l'autre : au plus une requête en vol par PR détaillée.
      const reviews = await this.pages(`${path}/reviews`, (body) => body);
      const commits = await this.pages(`${path}/commits`, (body) => body);
      const dated = commits.flatMap((c) => {
        const commit = isRecord(c) && isRecord(c.commit) ? c.commit : undefined;
        const committer = commit && isRecord(commit.committer) ? commit.committer : undefined;
        const at = committer && date(committer, 'date');
        // Deux parents ou plus : un commit de fusion (« Update branch »), pas une correction.
        const merge = isRecord(c) && Array.isArray(c.parents) && c.parents.length > 1;
        return at === undefined ? [] : [{ at, merge }];
      });
      const dates = dated.map((c) => c.at);
      const first = firstReviewAt(reviews);
      return {
        commitsAfterFirstReview: first === undefined ? 0 : dates.filter((at) => at > first).length,
        commitsAfterOpen: dated.filter((c) => !c.merge && c.at > openedAt).length,
      };
    } catch (error) {
      // Ni dépôt (il peut être privé), ni URL, ni en-têtes : le code seulement.
      this.logger.warn('détail de PR indisponible', {
        call: 'pull-detail',
        code: errorCode(error) ?? 'erreur',
      });
      return { commitsAfterFirstReview: undefined, commitsAfterOpen: undefined };
    }
  }

  /** Une seule requête de recherche (quota : 30 par minute), jamais de page suivante. */
  private async search(
    query: string,
  ): Promise<{ items: Record<string, unknown>[]; truncated: boolean }> {
    const body = await this.http.get(
      `/search/issues?q=${encodeURIComponent(query)}&per_page=${String(PER_PAGE)}`,
    );
    if (!isRecord(body) || !Array.isArray(body.items)) throw new GitHubError('invalid-response');
    const items = (body.items as unknown[]).filter(isRecord);
    const total = typeof body.total_count === 'number' ? body.total_count : items.length;
    return { items, truncated: total > items.length || body.incomplete_results === true };
  }

  /** Concatène au plus {@link MAX_PAGES} pages ; s'arrête à la première page incomplète. */
  private async pages(path: string, extract: (body: unknown) => unknown): Promise<unknown[]> {
    const all: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const list = extract(
        await this.http.get(`${path}?per_page=${String(PER_PAGE)}&page=${String(page)}`),
      );
      if (!Array.isArray(list)) throw new GitHubError('invalid-response');
      all.push(...(list as unknown[]));
      if (list.length < PER_PAGE) break;
    }
    return all;
  }

  private login(): string {
    if (!LOGIN.test(this.username)) throw new GitHubError('invalid-username');
    return this.username;
  }
}

/** `/repos/<propriétaire>/<nom>` après validation par {@link REPO}, chaque segment encodé. */
function repoPath(repo: string): string {
  if (!REPO.test(repo)) throw new GitHubError('invalid-repo');
  const [owner = '', name = ''] = repo.split('/');
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function pullPath(repo: string, number: number): string {
  if (!Number.isSafeInteger(number) || number < 1) throw new GitHubError('invalid-number');
  return `${repoPath(repo)}/pulls/${String(number)}`;
}

/** Champs communs d'un résultat de recherche, ou `undefined` si le dépôt ou un champ est invalide. */
function searchItem(
  item: Record<string, unknown>,
): { repo: string; number: number; title: string; url: string; createdAt: Date } | undefined {
  const repoUrl = str(item, 'repository_url');
  const repo = repoUrl?.startsWith(REPOS_PREFIX) ? repoUrl.slice(REPOS_PREFIX.length) : undefined;
  // `repo` vient de l'API : validé avant d'entrer dans une URL.
  if (repo === undefined || !REPO.test(repo)) return undefined;
  const number = item.number;
  const title = str(item, 'title');
  const url = str(item, 'html_url');
  const createdAt = date(item, 'created_at');
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return undefined;
  if (title === undefined || url === undefined || createdAt === undefined) return undefined;
  if (!url.startsWith('https://github.com/')) return undefined;
  return { repo, number, title, url, createdAt };
}

function checkRunsState(runs: unknown[]): CiState {
  let state: CiState = 'none';
  for (const run of runs) {
    if (!isRecord(run)) continue;
    if (str(run, 'status') !== 'completed') state = worst(state, 'pending');
    else if (FAILED_CONCLUSIONS.has(str(run, 'conclusion') ?? '')) return 'failure';
    else state = worst(state, 'success');
  }
  return state;
}

function combinedState(body: unknown): CiState {
  if (!isRecord(body)) throw new GitHubError('invalid-response');
  const statuses = Array.isArray(body.statuses) ? body.statuses : [];
  const total = typeof body.total_count === 'number' ? body.total_count : statuses.length;
  // Sans aucun statut, GitHub répond `pending` : ce n'est pas une attente.
  if (total === 0) return 'none';
  const state = str(body, 'state');
  if (state === 'failure' || state === 'error') return 'failure';
  if (state === 'pending') return 'pending';
  if (state === 'success') return 'success';
  throw new GitHubError('invalid-response');
}

const RANK: Record<CiState, number> = { none: 0, success: 1, pending: 2, failure: 3 };

function worst(a: CiState, b: CiState): CiState {
  return RANK[a] >= RANK[b] ? a : b;
}

/** Dernier verdict de chaque relecteur (`APPROVED`, `CHANGES_REQUESTED`, `DISMISSED`) ; commentaires ignorés. */
function latestVerdicts(reviews: unknown[]): Map<string, string> {
  const verdicts = new Map<string, string>();
  for (const review of reviews) {
    if (!isRecord(review) || !isRecord(review.user)) continue;
    const login = str(review.user, 'login');
    const state = str(review, 'state');
    if (login === undefined || state === undefined) continue;
    if (VERDICTS.has(state)) {
      verdicts.set(login, state);
    }
  }
  for (const [login, state] of verdicts) if (state === 'DISMISSED') verdicts.delete(login);
  return verdicts;
}

/** Première approbation ou demande de changements ; une relecture rejetée (`DISMISSED`) ne compte pas. */
function firstReviewAt(reviews: unknown[]): Date | undefined {
  let first: Date | undefined;
  for (const review of reviews) {
    if (!isRecord(review)) continue;
    const state = str(review, 'state');
    if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED') continue;
    const at = date(review, 'submitted_at');
    if (at !== undefined && (first === undefined || at < first)) first = at;
  }
  return first;
}

/** `2026-01-01T00:00:00Z` : format accepté par le qualificatif `closed:` de la recherche. */
function isoSeconds(value: Date): string {
  return value.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function date(record: Record<string, unknown>, key: string): Date | undefined {
  const value = str(record, key);
  if (value === undefined) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}
