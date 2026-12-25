import type { Logger } from '../core/Logger.js';

/** Commits d'un push : nombre total et première ligne des derniers messages (du plus récent au plus ancien). */
export interface PushCommits {
  readonly count: number;
  readonly messages: readonly string[];
}

export type PullRequestAction = 'opened' | 'closed' | 'merged';
export type IssueAction = 'opened' | 'closed';

interface BaseEvent {
  /** Dépôt `propriétaire/nom`. */
  readonly repo: string;
  readonly createdAt: Date;
}

export interface PushEvent extends BaseEvent {
  readonly kind: 'push';
  readonly branch: string;
  /** `undefined` si le détail n'a pas pu être obtenu (l'API Events ne le donne plus). */
  readonly commits: PushCommits | undefined;
}

export interface PullRequestEvent extends BaseEvent {
  readonly kind: 'pull_request';
  readonly action: PullRequestAction;
  readonly number: number;
  /** `undefined` si le titre n'a pas pu être obtenu (l'API Events ne le donne plus). */
  readonly title: string | undefined;
  readonly url: string;
}

export interface IssueEvent extends BaseEvent {
  readonly kind: 'issue';
  readonly action: IssueAction;
  readonly number: number;
  readonly title: string;
  readonly url: string;
}

export interface CreateEvent extends BaseEvent {
  readonly kind: 'create';
  readonly refType: 'repository' | 'branch';
  readonly ref: string | undefined;
}

/** Événement GitHub retenu pour le récap ; les autres types sont ignorés. */
/** Push dont `head` est le SHA nul : la branche a été supprimée (aucun commit à lire). */
export interface BranchDeletedEvent extends BaseEvent {
  readonly kind: 'branch_deleted';
  readonly branch: string;
}

export type GitHubEvent =
  PushEvent | PullRequestEvent | IssueEvent | CreateEvent | BranchDeletedEvent;

export interface GitHubClient {
  /**
   * Événements du compte depuis `since`, du plus récent au plus ancien.
   * Lève `GitHubError` si l'API est indisponible (code HTTP, `timeout`, `network`, `invalid-response`).
   */
  listEventsSince(since: Date): Promise<GitHubEvent[]>;
}

/** Erreur de l'API GitHub. Le message ne contient que le code : jamais l'URL, les en-têtes ni le jeton. */
export class GitHubError extends Error {
  public override readonly name = 'GitHubError';
  public readonly code: string;

  public constructor(code: string) {
    super(`GitHub indisponible (${code})`);
    this.code = code;
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface GitHubRestClientDeps {
  readonly username: string;
  readonly token: string;
  readonly logger: Logger;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
}

const API = 'https://api.github.com';
const PER_PAGE = 100;
const MAX_PAGES = 3;
/** Plafond d'appels d'enrichissement par récap (compare pour les pushes, pulls pour les PR). */
export const MAX_ENRICHED = 10;
const MESSAGES_PER_PUSH = 3;
/** `propriétaire/nom` ; les segments `.` et `..` sont refusés (ils changeraient le chemin de l'URL). */
const REPO = /^(?!\.\.?\/)[A-Za-z0-9_.-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{7,40}$/;
const NULL_SHA = /^0+$/;

/**
 * Client REST de l'API GitHub, en lecture seule. Le jeton ne passe que dans l'en-tête Authorization.
 * L'API Events ne donne plus les commits d'un push ni le titre d'une PR : ils sont lus ensuite
 * (`compare` et `pulls`, au plus `MAX_ENRICHED` de chaque) ; un échec garde l'événement sans détail.
 */
export class GitHubRestClient implements GitHubClient {
  private readonly username: string;
  private readonly token: string;
  private readonly logger: Logger;
  private readonly fetch: FetchLike;
  private readonly timeoutMs: number;

  public constructor(deps: GitHubRestClientDeps) {
    this.username = deps.username;
    this.token = deps.token;
    this.logger = deps.logger;
    this.fetch = deps.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = deps.timeoutMs ?? 10_000;
  }

  public async listEventsSince(since: Date): Promise<GitHubEvent[]> {
    const raw: { event: Record<string, unknown>; createdAt: Date }[] = [];
    const user = encodeURIComponent(this.username);
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = await this.get(
        `/users/${user}/events?per_page=${String(PER_PAGE)}&page=${String(page)}`,
      );
      if (!Array.isArray(body)) throw new GitHubError('invalid-response');
      let leftWindow = false;
      for (const item of body as unknown[]) {
        if (!isRecord(item)) continue;
        const createdAt = new Date(str(item, 'created_at') ?? '');
        if (Number.isNaN(createdAt.getTime())) continue;
        if (createdAt < since) {
          leftWindow = true;
          continue;
        }
        raw.push({ event: item, createdAt });
      }
      if (leftWindow || body.length < PER_PAGE) break;
    }

    const parsed = raw.flatMap(({ event, createdAt }) => {
      const result = parseEvent(event, createdAt);
      return result === undefined ? [] : [result];
    });
    return this.enrich(parsed);
  }

  private async enrich(parsed: Parsed[]): Promise<GitHubEvent[]> {
    let pushes = 0;
    let pulls = 0;
    const tasks = parsed.map(({ event, range }) => {
      if (event.kind === 'push' && range !== undefined && pushes < MAX_ENRICHED) {
        pushes++;
        return this.enrichPush(event, range);
      }
      if (
        event.kind === 'pull_request' &&
        event.title === undefined &&
        REPO.test(event.repo) &&
        pulls < MAX_ENRICHED
      ) {
        pulls++;
        return this.enrichPullRequest(event);
      }
      return Promise.resolve(event);
    });
    return Promise.all(tasks);
  }

  private async enrichPush(event: PushEvent, range: Range): Promise<GitHubEvent> {
    try {
      const body = await this.get(`/repos/${event.repo}/compare/${range.before}...${range.head}`);
      if (!isRecord(body)) throw new GitHubError('invalid-response');
      const count = num(body, 'total_commits');
      const list = Array.isArray(body.commits) ? (body.commits as unknown[]) : [];
      if (count === undefined) throw new GitHubError('invalid-response');
      const messages = list
        .slice(-MESSAGES_PER_PUSH)
        .reverse()
        .flatMap((c) => {
          const commit = isRecord(c) && isRecord(c.commit) ? c.commit : undefined;
          const message = commit && str(commit, 'message');
          const first = message?.split('\n', 1)[0]?.trim();
          return first ? [first] : [];
        });
      return { ...event, commits: { count, messages } };
    } catch (error) {
      this.warnEnrichment('compare', error);
      return event;
    }
  }

  private async enrichPullRequest(event: PullRequestEvent): Promise<GitHubEvent> {
    if (!REPO.test(event.repo)) return event;
    try {
      const body = await this.get(`/repos/${event.repo}/pulls/${String(event.number)}`);
      const title = isRecord(body) ? str(body, 'title') : undefined;
      if (title === undefined || !isRecord(body)) throw new GitHubError('invalid-response');
      const merged = event.action === 'closed' && str(body, 'merged_at') !== undefined;
      return { ...event, title, action: merged ? 'merged' : event.action };
    } catch (error) {
      this.warnEnrichment('pull', error);
      return event;
    }
  }

  /** Avertissement sans URL ni dépôt (il peut être privé) ni jeton : seulement le type d'appel et le code. */
  private warnEnrichment(call: 'compare' | 'pull', error: unknown): void {
    const code = error instanceof GitHubError ? error.code : 'erreur';
    this.logger.warn('détail GitHub indisponible, ligne courte', { call, code });
  }

  /** GET authentifié. Toute erreur devient une `GitHubError` dont le message ne contient que le code. */
  private async get(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetch(`${API}${path}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'discord-assistant',
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // L'erreur d'origine (et sa cause) n'est jamais propagée : elle pourrait citer la requête.
      const name = error instanceof Error ? error.name : '';
      throw new GitHubError(
        name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
      );
    }
    if (!response.ok) throw new GitHubError(String(response.status));
    try {
      const body: unknown = await response.json();
      return body;
    } catch {
      throw new GitHubError('invalid-response');
    }
  }
}

/** Bornes d'un push pour `compare`, validées avant d'entrer dans une URL. */
interface Range {
  readonly before: string;
  readonly head: string;
}

interface Parsed {
  readonly event: GitHubEvent;
  readonly range: Range | undefined;
}

/** Convertit un événement brut ; `undefined` pour un type ignoré ou un contenu inattendu. */
function parseEvent(raw: Record<string, unknown>, createdAt: Date): Parsed | undefined {
  const event = parseKnownEvent(raw, createdAt);
  if (event === undefined) return undefined;
  if (event.kind !== 'push' || event.commits !== undefined) return { event, range: undefined };
  const payload = raw.payload as Record<string, unknown>;
  const before = str(payload, 'before');
  const head = str(payload, 'head');
  const valid =
    REPO.test(event.repo) &&
    before !== undefined &&
    head !== undefined &&
    SHA.test(before) &&
    SHA.test(head) &&
    !NULL_SHA.test(before);
  return { event, range: valid ? { before, head } : undefined };
}

function parseKnownEvent(raw: Record<string, unknown>, createdAt: Date): GitHubEvent | undefined {
  const repoObj = isRecord(raw.repo) ? raw.repo : undefined;
  const repo = repoObj && str(repoObj, 'name');
  const payload = isRecord(raw.payload) ? raw.payload : undefined;
  if (repo === undefined || payload === undefined) return undefined;

  switch (raw.type) {
    case 'PushEvent': {
      const ref = str(payload, 'ref');
      if (ref === undefined) return undefined;
      const branch = ref.replace(/^refs\/heads\//, '');
      const head = str(payload, 'head');
      if (head !== undefined && NULL_SHA.test(head)) {
        return { kind: 'branch_deleted', repo, createdAt, branch };
      }
      // Ancien format (avant l'allègement de l'API Events) : commits et size encore présents.
      const size = num(payload, 'size');
      const legacy = Array.isArray(payload.commits) ? (payload.commits as unknown[]) : undefined;
      if (size !== undefined && legacy !== undefined) {
        const messages = legacy
          .slice(-MESSAGES_PER_PUSH)
          .reverse()
          .flatMap((c) => {
            const message = isRecord(c) ? str(c, 'message') : undefined;
            const first = message?.split('\n', 1)[0]?.trim();
            return first ? [first] : [];
          });
        return { kind: 'push', repo, createdAt, branch, commits: { count: size, messages } };
      }
      return { kind: 'push', repo, createdAt, branch, commits: undefined };
    }
    case 'PullRequestEvent': {
      const pr = isRecord(payload.pull_request) ? payload.pull_request : undefined;
      const number = num(payload, 'number') ?? (pr && num(pr, 'number'));
      const rawAction = str(payload, 'action');
      if (number === undefined || pr === undefined) return undefined;
      const action: PullRequestAction | undefined =
        rawAction === 'merged' || (rawAction === 'closed' && pr.merged === true)
          ? 'merged'
          : rawAction === 'opened' || rawAction === 'closed'
            ? rawAction
            : undefined;
      if (action === undefined) return undefined;
      const htmlUrl = str(pr, 'html_url');
      return {
        kind: 'pull_request',
        repo,
        createdAt,
        action,
        number,
        title: str(pr, 'title'),
        url: githubUrl(htmlUrl) ?? `https://github.com/${repo}/pull/${String(number)}`,
      };
    }
    case 'IssuesEvent': {
      const issue = isRecord(payload.issue) ? payload.issue : undefined;
      const action = str(payload, 'action');
      if (issue === undefined || (action !== 'opened' && action !== 'closed')) return undefined;
      const number = num(issue, 'number');
      const title = str(issue, 'title');
      if (number === undefined || title === undefined) return undefined;
      return {
        kind: 'issue',
        repo,
        createdAt,
        action,
        number,
        title,
        url:
          githubUrl(str(issue, 'html_url')) ??
          `https://github.com/${repo}/issues/${String(number)}`,
      };
    }
    case 'CreateEvent': {
      const refType = str(payload, 'ref_type');
      if (refType !== 'repository' && refType !== 'branch') return undefined;
      return { kind: 'create', repo, createdAt, refType, ref: str(payload, 'ref') };
    }
    default:
      return undefined;
  }
}

/** Garde un lien seulement s'il pointe vers github.com en https. */
function githubUrl(url: string | undefined): string | undefined {
  return url?.startsWith('https://github.com/') ? url : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function num(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}
