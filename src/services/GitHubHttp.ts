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

export interface GitHubHttpDeps {
  readonly token: string;
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  /** Bornes du cache ETag ; par défaut {@link MAX_CACHE_ENTRIES} et {@link MAX_CACHE_CHARS}. */
  readonly maxCacheEntries?: number | undefined;
  readonly maxCacheChars?: number | undefined;
}

/** Dernière réponse 200 d'un chemin. Rien de la requête n'y entre, donc jamais le jeton. */
interface CachedResponse {
  readonly etag: string;
  /** Corps brut, relu à chaque 304 : un appelant ne peut pas modifier la copie gardée. */
  readonly text: string;
  readonly headers: Headers;
}

const API = 'https://api.github.com';
const API_HOST = 'api.github.com';
const DEFAULT_ACCEPT = 'application/vnd.github+json';
/** Réponses gardées au plus par instance (un passage de `CiPrAlerts` lit environ 45 chemins). */
export const MAX_CACHE_ENTRIES = 200;
/** Caractères gardés au plus par instance, tous corps confondus. */
export const MAX_CACHE_CHARS = 10_000_000;

/**
 * Requêtes GET authentifiées vers l'API GitHub, partagées par les clients de `services/`.
 * Le jeton ne passe que dans l'en-tête Authorization ; toute erreur devient une `GitHubError`
 * dont le message ne contient que le code.
 *
 * Requêtes conditionnelles : la dernière réponse 200 de chaque chemin est gardée en mémoire avec son
 * ETag, et rendue seulement si GitHub répond 304 (qui ne compte pas dans le quota). Une erreur est
 * toujours levée, jamais remplacée par la copie. Le cache n'est ni écrit ni journalisé.
 */
export class GitHubHttp {
  private readonly token: string;
  private readonly fetch: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxCacheEntries: number;
  private readonly maxCacheChars: number;
  /** Par type demandé et chemin, de la moins récemment lue à la plus récente. */
  private readonly cache = new Map<string, CachedResponse>();
  private cachedChars = 0;

  public constructor(deps: GitHubHttpDeps) {
    this.token = deps.token;
    this.fetch = deps.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = deps.timeoutMs ?? 10_000;
    this.maxCacheEntries = deps.maxCacheEntries ?? MAX_CACHE_ENTRIES;
    this.maxCacheChars = deps.maxCacheChars ?? MAX_CACHE_CHARS;
  }

  /** Corps JSON de `GET <API><path>`. */
  public async get(path: string): Promise<unknown> {
    return (await this.getWithHeaders(path)).body;
  }

  /**
   * Corps JSON et en-têtes de `GET <API><path>`. `path` commence par `/` ; chaque segment venu de
   * l'extérieur est encodé par l'appelant. `accept`, s'il est donné, est une constante du code.
   */
  public async getWithHeaders(
    path: string,
    accept: string = DEFAULT_ACCEPT,
  ): Promise<{ body: unknown; headers: Headers }> {
    // Le jeton ne part que vers api.github.com : un chemin qui changerait l'hôte est refusé.
    if (!path.startsWith('/') || new URL(`${API}${path}`).host !== API_HOST) {
      throw new GitHubError('invalid-path');
    }
    const key = `${accept} ${path}`;
    // Gardée ici : la réponse reste disponible si une requête parallèle la sort du cache.
    const cached = this.cache.get(key);
    let response: Response;
    try {
      response = await this.fetch(`${API}${path}`, {
        headers: {
          Accept: accept,
          Authorization: `Bearer ${this.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'discord-assistant',
          ...(cached === undefined ? {} : { 'If-None-Match': cached.etag }),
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
    if (response.status === 304 && cached !== undefined) {
      this.remember(key, cached);
      // Un 304 peut omettre des en-têtes du 200 (`Link`) : ceux du 304 complètent ceux gardés.
      const headers = new Headers(cached.headers);
      response.headers.forEach((value, name) => {
        headers.set(name, value);
      });
      return { body: JSON.parse(cached.text) as unknown, headers };
    }
    if (!response.ok) throw new GitHubError(String(response.status));
    try {
      const text = await response.text();
      const body: unknown = JSON.parse(text);
      const etag = response.headers.get('etag');
      if (etag === null) this.forget(key);
      else this.remember(key, { etag, text, headers: new Headers(response.headers) });
      return { body, headers: response.headers };
    } catch {
      throw new GitHubError('invalid-response');
    }
  }

  /** Garde la réponse comme la plus récente, puis sort les plus anciennes au-delà des bornes. */
  private remember(key: string, entry: CachedResponse): void {
    this.forget(key);
    this.cache.set(key, entry);
    this.cachedChars += entry.text.length;
    for (const oldest of this.cache.keys()) {
      if (this.cache.size <= this.maxCacheEntries && this.cachedChars <= this.maxCacheChars) break;
      this.forget(oldest);
    }
  }

  private forget(key: string): void {
    this.cachedChars -= this.cache.get(key)?.text.length ?? 0;
    this.cache.delete(key);
  }
}
