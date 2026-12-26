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
}

const API = 'https://api.github.com';
const API_HOST = 'api.github.com';
const DEFAULT_ACCEPT = 'application/vnd.github+json';

/**
 * Requêtes GET authentifiées vers l'API GitHub, partagées par les clients de `services/`.
 * Le jeton ne passe que dans l'en-tête Authorization ; toute erreur devient une `GitHubError`
 * dont le message ne contient que le code.
 */
export class GitHubHttp {
  private readonly token: string;
  private readonly fetch: FetchLike;
  private readonly timeoutMs: number;

  public constructor(deps: GitHubHttpDeps) {
    this.token = deps.token;
    this.fetch = deps.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = deps.timeoutMs ?? 10_000;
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
    let response: Response;
    try {
      response = await this.fetch(`${API}${path}`, {
        headers: {
          Accept: accept,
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
      return { body, headers: response.headers };
    } catch {
      throw new GitHubError('invalid-response');
    }
  }
}
