import type { Logger } from '../core/Logger.js';
import { GitHubError, GitHubHttp, type FetchLike } from './GitHubHttp.js';

/** Issue ou PR ouverte par un autre compte sur un dépôt public du propriétaire. */
export interface OthersIssue {
  readonly kind: 'issue' | 'pull_request';
  /** Dépôt `propriétaire/nom`. */
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly author: string;
  /** Lien `https://github.com/…`, validé. */
  readonly url: string;
  readonly createdAt: Date;
}

/** Étoile ou fork d'un autre compte : son login et le dépôt du propriétaire. */
export interface OthersRepoEvent {
  readonly repo: string;
  readonly user: string;
  readonly at: Date;
}

/** Activité des autres comptes sur les dépôts publics du propriétaire, de la plus ancienne à la plus récente. */
export interface OthersActivity {
  readonly issues: readonly OthersIssue[];
  readonly stars: readonly OthersRepoEvent[];
  readonly forks: readonly OthersRepoEvent[];
}

export interface RepoActivityClient {
  /**
   * Issues et PR créées, étoiles et forks reçus depuis `since`, hors propriétaire et comptes bots.
   * Lève `GitHubError` à la première erreur (la section est alors omise par l'appelant).
   */
  listOthersActivitySince(since: Date): Promise<OthersActivity>;
}

export interface RepoActivityRestClientDeps {
  readonly username: string;
  readonly token: string;
  readonly logger: Logger;
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
}

const PER_PAGE = 100;
/** Plafond de pages de la liste des dépôts (1000 dépôts). */
export const MAX_REPO_PAGES = 10;
/** Plafond de pages d'étoiles lues par dépôt, en partant de la dernière. */
export const MAX_STAR_PAGES = 3;
/** Au-delà, le nombre de dépôts est journalisé (environ 2 appels par dépôt). */
export const MANY_REPOS = 30;
/** `Accept` constant de l'API stargazers : ajoute `starred_at`. */
const STAR_ACCEPT = 'application/vnd.github.star+json';
/** Login GitHub : lettres, chiffres et tirets, 39 caractères au plus. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** Nom de dépôt : refusé s'il vaut `.` ou `..` (il changerait le chemin de l'URL). */
const REPO_NAME = /^(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;
/** Lien affiché : github.com en https, sans caractère qui sortirait du lien. */
const GITHUB_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.\-/]+$/;
const API_REPO = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/;

/** Activité des autres sur les dépôts publics du propriétaire, en lecture seule, sur `GitHubHttp`. */
export class RepoActivityRestClient implements RepoActivityClient {
  private readonly username: string;
  private readonly logger: Logger;
  private readonly http: GitHubHttp;

  public constructor(deps: RepoActivityRestClientDeps) {
    this.username = deps.username;
    this.logger = deps.logger;
    this.http = new GitHubHttp({ token: deps.token, fetch: deps.fetch, timeoutMs: deps.timeoutMs });
  }

  public async listOthersActivitySince(since: Date): Promise<OthersActivity> {
    if (!LOGIN.test(this.username)) throw new GitHubError('invalid-username');
    const issues = await this.searchIssues(since);
    const repos = await this.listPublicRepos();
    if (repos.length > MANY_REPOS) {
      this.logger.warn('beaucoup de dépôts publics à parcourir', { repos: repos.length });
    }
    const stars: OthersRepoEvent[] = [];
    const forks: OthersRepoEvent[] = [];
    // Un dépôt après l'autre (ses deux appels en parallèle) : pas de rafale contre l'API.
    for (const repo of repos) {
      const [repoStars, repoForks] = await Promise.all([
        this.starsSince(repo, since),
        this.forksSince(repo, since),
      ]);
      stars.push(...repoStars);
      forks.push(...repoForks);
    }
    return { issues: byDate(issues), stars: byAt(stars), forks: byAt(forks) };
  }

  /** Un seul appel de recherche (30 par minute au plus) : issues et PR des autres, créées depuis `since`. */
  private async searchIssues(since: Date): Promise<OthersIssue[]> {
    const user = this.username;
    const query = `user:${user} is:public created:>=${isoSeconds(since)} -author:${user}`;
    const body = await this.http.get(
      `/search/issues?q=${encodeURIComponent(query)}&per_page=${String(PER_PAGE)}`,
    );
    if (!isRecord(body) || !Array.isArray(body.items)) throw new GitHubError('invalid-response');
    const total = body.total_count;
    if (typeof total === 'number' && total > body.items.length) {
      // Une seule page de recherche par récap : les résultats en trop sont comptés, pas lus.
      this.logger.warn('recherche GitHub tronquée', {
        total,
        read: body.items.length,
      });
    }
    return (body.items as unknown[]).flatMap((item) => {
      const issue = this.parseIssue(item, since);
      return issue === undefined ? [] : [issue];
    });
  }

  private parseIssue(item: unknown, since: Date): OthersIssue | undefined {
    if (!isRecord(item)) return undefined;
    const author = this.otherAccount(item.user);
    const number = item.number;
    const title = str(item, 'title');
    const createdAt = date(item, 'created_at');
    const match = API_REPO.exec(str(item, 'repository_url') ?? '');
    const [, owner, name] = match ?? [];
    if (
      author === undefined ||
      typeof number !== 'number' ||
      !Number.isInteger(number) ||
      title === undefined ||
      createdAt === undefined ||
      createdAt < since ||
      owner === undefined ||
      name === undefined ||
      !LOGIN.test(owner) ||
      !REPO_NAME.test(name)
    ) {
      return undefined;
    }
    const kind = isRecord(item.pull_request) ? 'pull_request' : 'issue';
    const htmlUrl = str(item, 'html_url');
    const fallback = `https://github.com/${owner}/${name}/${kind === 'issue' ? 'issues' : 'pull'}/${String(number)}`;
    return {
      kind,
      repo: `${owner}/${name}`,
      number,
      title,
      author,
      url: htmlUrl !== undefined && GITHUB_URL.test(htmlUrl) ? htmlUrl : fallback,
      createdAt,
    };
  }

  /** Noms des dépôts publics non forkés du propriétaire. */
  private async listPublicRepos(): Promise<string[]> {
    const names: string[] = [];
    const user = encodeURIComponent(this.username);
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      const body = await this.http.get(
        `/users/${user}/repos?type=owner&per_page=${String(PER_PAGE)}&page=${String(page)}`,
      );
      if (!Array.isArray(body)) throw new GitHubError('invalid-response');
      for (const item of body as unknown[]) {
        if (!isRecord(item) || item.fork !== false || item.private === true) continue;
        const name = str(item, 'name');
        if (name !== undefined && REPO_NAME.test(name)) names.push(name);
      }
      if (body.length < PER_PAGE) break;
    }
    return names;
  }

  /**
   * Étoiles reçues depuis `since`. La liste va de la plus ancienne à la plus récente : on lit la
   * dernière page (numéro pris dans `rel="last"` de Link), puis les précédentes tant qu'elles
   * restent dans la fenêtre, `MAX_STAR_PAGES` au plus.
   */
  private async starsSince(name: string, since: Date): Promise<OthersRepoEvent[]> {
    const base = `${this.repoPath(name)}/stargazers?per_page=${String(PER_PAGE)}`;
    const first = await this.http.getWithHeaders(base, STAR_ACCEPT);
    const last = lastPage(first.headers.get('link'));
    const stars: OthersRepoEvent[] = [];
    let page = last;
    for (let read = 0; read < MAX_STAR_PAGES && page >= 1; read++, page--) {
      const body =
        page === 1
          ? first.body
          : (await this.http.getWithHeaders(`${base}&page=${String(page)}`, STAR_ACCEPT)).body;
      if (!Array.isArray(body)) throw new GitHubError('invalid-response');
      let leftWindow = false;
      for (const item of body as unknown[]) {
        if (!isRecord(item)) continue;
        const at = date(item, 'starred_at');
        if (at === undefined) continue;
        if (at < since) {
          leftWindow = true;
          continue;
        }
        const user = this.otherAccount(item.user);
        if (user !== undefined) stars.push({ repo: this.repoName(name), user, at });
      }
      if (leftWindow) break;
    }
    return stars;
  }

  /** Forks créés depuis `since` : une page, du plus récent au plus ancien (`sort=newest`). */
  private async forksSince(name: string, since: Date): Promise<OthersRepoEvent[]> {
    const body = await this.http.get(
      `${this.repoPath(name)}/forks?sort=newest&per_page=${String(PER_PAGE)}`,
    );
    if (!Array.isArray(body)) throw new GitHubError('invalid-response');
    return (body as unknown[]).flatMap((item) => {
      if (!isRecord(item)) return [];
      const at = date(item, 'created_at');
      const user = this.otherAccount(item.owner);
      if (at === undefined || at < since || user === undefined) return [];
      return [{ repo: this.repoName(name), user, at }];
    });
  }

  /** Login d'un compte qui n'est ni le propriétaire ni un bot ; sinon `undefined`. */
  private otherAccount(account: unknown): string | undefined {
    if (!isRecord(account)) return undefined;
    const login = str(account, 'login');
    if (login === undefined || account.type === 'Bot' || login.endsWith('[bot]')) return undefined;
    if (login.toLowerCase() === this.username.toLowerCase()) return undefined;
    return login;
  }

  private repoPath(name: string): string {
    return `/repos/${encodeURIComponent(this.username)}/${encodeURIComponent(name)}`;
  }

  private repoName(name: string): string {
    return `${this.username}/${name}`;
  }
}

/**
 * Numéro de la dernière page d'après `rel="last"` de Link, ou 1. Seul le numéro est lu (entier
 * validé) : l'URL du lien n'est jamais suivie telle quelle.
 */
export function lastPage(link: string | null): number {
  if (link === null) return 1;
  for (const part of link.split(',')) {
    const match = /^\s*<([^>]*)>\s*;\s*rel="last"\s*$/.exec(part);
    if (match?.[1] === undefined) continue;
    try {
      const url = new URL(match[1]);
      if (url.host !== 'api.github.com') return 1;
      // Chiffres seulement : Number() accepterait aussi « 1e3 », « 0x10 » ou «  4 ».
      const raw = url.searchParams.get('page') ?? '';
      if (!/^\d{1,5}$/.test(raw)) return 1;
      const page = Number(raw);
      return page >= 1 && page <= 10_000 ? page : 1;
    } catch {
      return 1;
    }
  }
  return 1;
}

/** `YYYY-MM-DDTHH:MM:SSZ`, la forme de date-heure acceptée par la recherche GitHub. */
function isoSeconds(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

function byDate(issues: OthersIssue[]): OthersIssue[] {
  return issues.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

function byAt(events: OthersRepoEvent[]): OthersRepoEvent[] {
  return events.sort((a, b) => a.at.getTime() - b.at.getTime());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function date(obj: Record<string, unknown>, key: string): Date | undefined {
  const value = str(obj, key);
  if (value === undefined) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}
