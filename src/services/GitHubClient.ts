import type { Logger } from '../core/Logger.js';
import { GitHubError, GitHubHttp, type FetchLike } from './GitHubHttp.js';
import { GITHUB_URL, REPO } from './githubPatterns.js';

export { GitHubError, type FetchLike } from './GitHubHttp.js';

/** Commits d'un push : nombre total et première ligne des derniers messages (du plus récent au plus ancien). */
export interface PushCommits {
  readonly count: number;
  readonly messages: readonly string[];
  /** Commits triés selon leur PR ; absent si rien n'a été lu. */
  readonly pullRequests?: PushPullRequests;
}

/** Ce que GitHub dit des PR des commits d'un push. */
export interface PushPullRequests {
  /** Première ligne des derniers commits hors PR, ou dont la PR n'a pas pu être lue. */
  readonly outside: readonly string[];
  /** Nombre de commits hors PR (ou d'une PR fermée sans fusion) ; `undefined` si un commit n'a pas pu être vérifié. */
  readonly outsideCount: number | undefined;
  /** SHA des commits d'une PR encore ouverte. */
  readonly open: readonly string[];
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

export interface GitHubRestClientDeps {
  readonly username: string;
  readonly token: string;
  readonly logger: Logger;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
}

const PER_PAGE = 100;
const MAX_PAGES = 3;
/** Plafond d'appels d'enrichissement par récap (compare pour les pushes, pulls pour les PR). */
export const MAX_ENRICHED = 10;
const MESSAGES_PER_PUSH = 3;
/** Lectures par récap, au plus : `commits/{sha}/pulls` et pages de `pulls/{n}/commits` ensemble. */
export const MAX_COMMIT_LOOKUPS = 60;
const SHA = /^[0-9a-f]{7,40}$/;
const NULL_SHA = /^0+$/;

/**
 * Client REST de l'API GitHub, en lecture seule. Le jeton ne passe que dans l'en-tête Authorization.
 * L'API Events ne donne plus les commits d'un push ni le titre d'une PR : ils sont lus ensuite
 * (`compare` et `pulls`, au plus `MAX_ENRICHED` de chaque) ; un échec garde l'événement sans détail.
 * `commits/{sha}/pulls` et `pulls/{n}/commits` disent quels commits viennent d'une PR.
 */
export class GitHubRestClient implements GitHubClient {
  private readonly username: string;
  private readonly logger: Logger;
  private readonly http: GitHubHttp;

  public constructor(deps: GitHubRestClientDeps) {
    this.username = deps.username;
    this.logger = deps.logger;
    this.http = new GitHubHttp({ token: deps.token, fetch: deps.fetch, timeoutMs: deps.timeoutMs });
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
    const pushed = new Map<GitHubEvent, readonly PushedCommit[]>();
    const tasks = parsed.map(({ event, range }) => {
      if (event.kind === 'push' && range !== undefined && pushes < MAX_ENRICHED) {
        pushes++;
        return this.enrichPush(event, range, pushed);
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
    const events = await Promise.all(tasks);
    // L'un après l'autre : les commits d'une PR déjà lue ne sont plus demandés.
    const known = new KnownCommits();
    for (const event of events) {
      for (const { sha } of pushed.get(event) ?? []) await this.readPlace(event.repo, sha, known);
    }
    // Tri après toutes les lectures : une PR fusionnée lue en dernier l'emporte sur une PR ouverte.
    const sorted = events.map((event): GitHubEvent => {
      const commits = pushed.get(event);
      if (event.kind !== 'push' || event.commits === undefined || commits === undefined) {
        return event;
      }
      const pullRequests = sortCommits(event.repo, event.commits.count, commits, known);
      return { ...event, commits: { ...event.commits, pullRequests } };
    });
    // Un seul avertissement par récap, même si GitHub est en panne pour chaque commit.
    const [code] = known.failures;
    if (code !== undefined) {
      this.logger.warn('PR des commits non vérifiées', { code, failures: known.failures.length });
    }
    return sorted;
  }

  /** Ajoute à `pushed` les commits listés du push, du plus récent au plus ancien. */
  private async enrichPush(
    event: PushEvent,
    range: Range,
    pushed: Map<GitHubEvent, readonly PushedCommit[]>,
  ): Promise<GitHubEvent> {
    try {
      const body = await this.get(`/repos/${event.repo}/compare/${range.before}...${range.head}`);
      if (!isRecord(body)) throw new GitHubError('invalid-response');
      const count = num(body, 'total_commits');
      const list = Array.isArray(body.commits) ? (body.commits as unknown[]) : [];
      if (count === undefined) throw new GitHubError('invalid-response');
      const commits = list.reverse().map((c): PushedCommit => {
        const commit = isRecord(c) && isRecord(c.commit) ? c.commit : undefined;
        const message = commit && str(commit, 'message');
        const sha = isRecord(c) ? str(c, 'sha') : undefined;
        return {
          sha: sha !== undefined && SHA.test(sha) ? sha : undefined,
          message: message?.split('\n', 1)[0]?.trim() ?? '',
        };
      });
      const messages = commits
        .slice(0, MESSAGES_PER_PUSH)
        .map((c) => c.message)
        .filter((m) => m !== '');
      const enriched: PushEvent = { ...event, commits: { count, messages } };
      pushed.set(enriched, commits);
      return enriched;
    } catch (error) {
      this.warnEnrichment('compare', error);
      return event;
    }
  }

  /**
   * Lit la place d'un commit si elle est inconnue et si la borne le permet. Lit d'un coup les
   * commits de sa PR : une fusion de 20 commits demande deux lectures, pas 20.
   */
  private async readPlace(
    repo: string,
    sha: string | undefined,
    known: KnownCommits,
  ): Promise<void> {
    if (sha === undefined || known.places.has(`${repo}@${sha}`)) return;
    if (known.failed.has(repo) || !known.takeLookup()) return;
    let pulls: Record<string, unknown>[];
    try {
      const body = await this.get(
        `/repos/${repo}/commits/${sha}/pulls?per_page=${String(PER_PAGE)}`,
      );
      if (!Array.isArray(body)) throw new GitHubError('invalid-response');
      pulls = (body as unknown[]).filter(isRecord);
    } catch (error) {
      // Un dépôt en échec n'est plus demandé : pas une attente par commit.
      known.failed.add(repo);
      known.failures.push(failureCode(error));
      return;
    }
    // Une PR fermée sans fusion ne compte pas, et ses commits ne sont pas lus : ils peuvent être
    // aussi dans une autre PR.
    const merged = pulls.filter((pr) => str(pr, 'merged_at') !== undefined);
    const open = pulls.filter((pr) => pr.state === 'open');
    known.places.set(
      `${repo}@${sha}`,
      merged.length > 0 ? 'merged' : open.length > 0 ? 'open' : 'outside',
    );
    for (const [place, prs] of [
      ['merged', merged],
      ['open', open],
    ] as const) {
      for (const pr of prs) {
        const number = num(pr, 'number');
        if (number === undefined || known.read.has(`${repo}#${String(number)}`)) continue;
        known.read.add(`${repo}#${String(number)}`);
        for (const other of await this.commitsOf(repo, number, known)) {
          const key = `${repo}@${other}`;
          if (place === 'merged' || !known.places.has(key)) known.places.set(key, place);
        }
      }
    }
  }

  /**
   * SHA des commits d'une PR (300 au plus, moins si la borne de lectures est atteinte) ; en cas
   * d'échec, chaque commit est demandé à part.
   */
  private async commitsOf(repo: string, number: number, known: KnownCommits): Promise<string[]> {
    const shas: string[] = [];
    try {
      for (let page = 1; page <= MAX_PAGES && known.takeLookup(); page++) {
        const body = await this.get(
          `/repos/${repo}/pulls/${String(number)}/commits?per_page=${String(PER_PAGE)}&page=${String(page)}`,
        );
        if (!Array.isArray(body)) throw new GitHubError('invalid-response');
        for (const c of body as unknown[]) {
          const sha = isRecord(c) ? str(c, 'sha') : undefined;
          if (sha !== undefined) shas.push(sha);
        }
        if (body.length < PER_PAGE) break;
      }
    } catch (error) {
      known.failures.push(failureCode(error));
    }
    return shas;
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
    this.logger.warn('détail GitHub indisponible, ligne courte', {
      call,
      code: failureCode(error),
    });
  }

  private get(path: string): Promise<unknown> {
    return this.http.get(path);
  }
}

function failureCode(error: unknown): string {
  return error instanceof GitHubError ? error.code : 'erreur';
}

interface PushedCommit {
  readonly sha: string | undefined;
  readonly message: string;
}

/**
 * Dans une PR fusionnée, sinon dans une PR encore ouverte, sinon hors PR (aucune PR, ou seulement des
 * PR fermées sans fusion).
 */
type CommitPlace = 'outside' | 'open' | 'merged';

/** Ce qui a déjà été lu pendant ce récap (clés `dépôt@sha` et `dépôt#n`). */
class KnownCommits {
  public readonly places = new Map<string, CommitPlace>();
  public readonly read = new Set<string>();
  /** Dépôts dont une lecture a échoué. */
  public readonly failed = new Set<string>();
  /** Code de chaque lecture en échec. */
  public readonly failures: string[] = [];
  private lookups = 0;

  /** Compte une lecture ; `false` si {@link MAX_COMMIT_LOOKUPS} est atteint : ne pas la faire. */
  public takeLookup(): boolean {
    if (this.lookups >= MAX_COMMIT_LOOKUPS) return false;
    this.lookups++;
    return true;
  }
}

/**
 * Trie les commits d'un push. C'est GitHub qui dit à quelle PR ils appartiennent : juste aussi
 * après un squash ou un rebase, qui changent les SHA. Un commit non vérifié garde son titre s'il
 * est parmi les derniers, et rend le nombre de commits hors PR inconnu.
 */
function sortCommits(
  repo: string,
  count: number,
  commits: readonly PushedCommit[],
  known: KnownCommits,
): PushPullRequests {
  const places = commits.map(({ sha }) =>
    sha === undefined ? undefined : known.places.get(`${repo}@${sha}`),
  );
  const outside = commits
    .filter((_, i) => places[i] === 'outside' || (places[i] === undefined && i < MESSAGES_PER_PUSH))
    .map((c) => c.message)
    .filter((m) => m !== '');
  return {
    outside: outside.slice(0, MESSAGES_PER_PUSH),
    // `compare` liste 250 commits au plus.
    outsideCount:
      commits.length !== count || places.includes(undefined)
        ? undefined
        : places.filter((p) => p === 'outside').length,
    open: commits.flatMap((c, i) => (places[i] === 'open' && c.sha !== undefined ? [c.sha] : [])),
  };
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

/** Garde un lien seulement s'il passe {@link GITHUB_URL} (github.com, https, caractères sûrs). */
function githubUrl(url: string | undefined): string | undefined {
  return url !== undefined && GITHUB_URL.test(url) ? url : undefined;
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
