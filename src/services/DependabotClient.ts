import { GitHubError, GitHubHttp, type FetchLike } from './GitHubHttp.js';

export type DependabotSeverity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

/** Alerte Dependabot ouverte. `repo`, `package` et `summary` viennent de GitHub : à échapper. */
export interface DependabotAlert {
  /** Dépôt `propriétaire/nom`. */
  readonly repo: string;
  readonly number: number;
  readonly package: string;
  readonly severity: DependabotSeverity;
  /** Résumé de la faille, ou `undefined` s'il manque. */
  readonly summary: string | undefined;
  /** Lien `https://github.com/…`, validé. */
  readonly url: string;
}

/** Résultat d'un parcours : les alertes, et des compteurs de dépôts (jamais leurs noms). */
export interface DependabotScan {
  readonly alerts: readonly DependabotAlert[];
  /** Dépôts parcourus (ceux dont le nom est valide). */
  readonly repos: number;
  /** Dépôts qui ont répondu 403 (droit absent du jeton, ou alertes désactivées) : ignorés. */
  readonly forbidden: number;
  /** Listes (dépôts ou alertes d'un dépôt) coupées à `MAX_PAGES` pages alors qu'il en restait. */
  readonly truncated: number;
}

export interface DependabotClient {
  /**
   * Dépôts dont le compte du jeton est propriétaire, puis leurs alertes ouvertes. Un dépôt en 403
   * est compté dans `forbidden` et ignoré. Toute autre erreur lève une `GitHubError`.
   */
  listOpenAlerts(): Promise<DependabotScan>;
}

export interface DependabotRestClientDeps {
  readonly token: string;
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
}

const PER_PAGE = 100;
/** Plafond de pages suivies par liste (1000 dépôts, ou 1000 alertes par dépôt). */
export const MAX_PAGES = 10;
const SEVERITIES: readonly DependabotSeverity[] = ['critical', 'high', 'medium', 'low'];
/** Segment de chemin : refusé s'il vaut `.` ou `..` (il changerait le chemin de l'URL). */
const SEGMENT = /^(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;
/** Lien d'alerte affiché : github.com en https, sans caractère qui sortirait du lien. */
const ALERT_URL = /^https:\/\/github\.com\/(?!.*\.\.)[A-Za-z0-9_.\-/]+$/;

/** Alertes Dependabot, en lecture seule, sur `GitHubHttp` (jeton dans Authorization seulement). */
export class DependabotRestClient implements DependabotClient {
  private readonly http: GitHubHttp;

  public constructor(deps: DependabotRestClientDeps) {
    this.http = new GitHubHttp({ token: deps.token, fetch: deps.fetch, timeoutMs: deps.timeoutMs });
  }

  public async listOpenAlerts(): Promise<DependabotScan> {
    let truncated = 0;
    const reposList = await this.getAll(
      `/user/repos?affiliation=owner&per_page=${String(PER_PAGE)}`,
    );
    if (reposList.truncated) truncated++;
    const repos = reposList.items.flatMap((item) => {
      const repo = parseRepo(item);
      return repo === undefined ? [] : [repo];
    });
    const alerts: DependabotAlert[] = [];
    let forbidden = 0;
    // L'un après l'autre : quelques dizaines de dépôts au plus, sans rafale contre l'API.
    for (const repo of repos) {
      let items: unknown[];
      try {
        const list = await this.getAll(
          `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}` +
            `/dependabot/alerts?state=open&per_page=${String(PER_PAGE)}`,
        );
        items = list.items;
        if (list.truncated) truncated++;
      } catch (error) {
        if (error instanceof GitHubError && error.code === '403') {
          forbidden++;
          continue;
        }
        throw error;
      }
      for (const item of items) {
        const alert = parseAlert(item, repo);
        if (alert !== undefined) alerts.push(alert);
      }
    }
    return { alerts, repos: repos.length, forbidden, truncated };
  }

  /**
   * Éléments de toutes les pages d'une liste, en suivant `rel="next"` de l'en-tête Link (seul en-tête
   * lu). Le lien suivant doit rester sur le même chemin d'api.github.com, sinon on s'arrête.
   * `truncated` : il restait une page après la dernière lue (`MAX_PAGES` atteint).
   */
  private async getAll(path: string): Promise<{ items: unknown[]; truncated: boolean }> {
    const items: unknown[] = [];
    const pathname = new URL(path, 'https://api.github.com').pathname;
    let next: string | undefined = path;
    for (let page = 0; next !== undefined && page < MAX_PAGES; page++) {
      const { body, headers } = await this.http.getWithHeaders(next);
      if (!Array.isArray(body)) throw new GitHubError('invalid-response');
      items.push(...(body as unknown[]));
      next = nextPath(headers.get('link'), pathname);
    }
    return { items, truncated: next !== undefined };
  }
}

/**
 * Chemin (et requête) du lien dont `rel` contient `next` (`rel="next"`, `rel="prev next"`), s'il
 * pointe vers `pathname` sur api.github.com. L'ordre des liens dans l'en-tête est indifférent.
 */
export function nextPath(link: string | null, pathname: string): string | undefined {
  if (link === null) return undefined;
  for (const part of link.split(',')) {
    const match = /^\s*<([^>]*)>\s*;\s*rel="([^"]*)"\s*$/.exec(part);
    if (match?.[1] === undefined || match[2]?.split(/\s+/).includes('next') !== true) continue;
    let url: URL;
    try {
      url = new URL(match[1]);
    } catch {
      return undefined;
    }
    if (url.protocol !== 'https:' || url.host !== 'api.github.com') return undefined;
    if (url.pathname !== pathname) return undefined;
    return `${url.pathname}${url.search}`;
  }
  return undefined;
}

interface Repo {
  readonly owner: string;
  readonly name: string;
}

function parseRepo(item: unknown): Repo | undefined {
  if (!isRecord(item)) return undefined;
  const owner = isRecord(item.owner) ? str(item.owner, 'login') : undefined;
  const name = str(item, 'name');
  if (owner === undefined || name === undefined) return undefined;
  if (!SEGMENT.test(owner) || !SEGMENT.test(name)) return undefined;
  return { owner, name };
}

function parseAlert(item: unknown, repo: Repo): DependabotAlert | undefined {
  if (!isRecord(item)) return undefined;
  const number = item.number;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return undefined;
  const dependency = isRecord(item.dependency) ? item.dependency : undefined;
  const pkg = dependency && isRecord(dependency.package) ? dependency.package : undefined;
  const packageName = pkg && str(pkg, 'name');
  if (packageName === undefined) return undefined;
  const advisory = isRecord(item.security_advisory) ? item.security_advisory : undefined;
  const vulnerability = isRecord(item.security_vulnerability)
    ? item.security_vulnerability
    : undefined;
  const rawSeverity =
    (advisory && str(advisory, 'severity')) ?? (vulnerability && str(vulnerability, 'severity'));
  const severity = SEVERITIES.find((s) => s === rawSeverity) ?? 'unknown';
  const htmlUrl = str(item, 'html_url');
  const repoPath = `${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  return {
    repo: `${repo.owner}/${repo.name}`,
    number,
    package: packageName,
    severity,
    summary: advisory && str(advisory, 'summary'),
    url:
      htmlUrl !== undefined && ALERT_URL.test(htmlUrl)
        ? htmlUrl
        : `https://github.com/${repoPath}/security/dependabot/${String(number)}`,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}
