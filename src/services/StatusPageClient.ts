/** Services suivis : leur page de statut publie un `summary.json` au format Statuspage. */
export type StatusService = 'github' | 'discord' | 'vercel';

export const STATUS_SERVICES: readonly StatusService[] = ['github', 'discord', 'vercel'];

/** Pages de statut publiques (constantes du code : aucune variable d'environnement, aucun secret). */
export const STATUS_PAGES: Readonly<Record<StatusService, string>> = {
  github: 'https://www.githubstatus.com',
  discord: 'https://discordstatus.com',
  vercel: 'https://www.vercel-status.com',
};

/** Incident non résolu d'une page de statut. `name` vient de l'extérieur : à échapper avant affichage. */
export interface StatusIncident {
  readonly id: string;
  readonly name: string;
  /** `investigating`, `identified`, `monitoring`… (jamais `resolved` ni `postmortem`). */
  readonly status: string;
  /** Lien https vers l'incident sur `stspg.io` ou sur la page du service, sinon la page de l'incident. */
  readonly shortlink: string;
  /** Ids des composants touchés, suivis des ids de leurs groupes (sans doublon). */
  readonly components: readonly string[];
}

export interface StatusPageClient {
  /**
   * Incidents non résolus de la page de `service`.
   * Lève `StatusPageError` si la page est illisible (code HTTP, `timeout`, `network`, `invalid-response`).
   */
  listUnresolved(service: StatusService): Promise<StatusIncident[]>;
}

/** Erreur de lecture d'une page de statut. Le message ne contient que le code, jamais la requête. */
export class StatusPageError extends Error {
  public override readonly name = 'StatusPageError';
  public readonly code: string;

  public constructor(code: string) {
    super(`page de statut indisponible (${code})`);
    this.code = code;
  }
}

export type StatusFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface HttpStatusPageClientDeps {
  readonly fetch?: StatusFetch;
  readonly timeoutMs?: number;
}

/** Id Statuspage (incident ou composant) : sûr dans une URL, un état ou un journal. */
export const STATUS_ID = /^[a-z0-9]{1,32}$/;
const RESOLVED = new Set(['resolved', 'postmortem']);
const MAX_NAME = 300;

/** Lit `/api/v2/summary.json`, sans authentification ni cookie. */
export class HttpStatusPageClient implements StatusPageClient {
  private readonly fetch: StatusFetch;
  private readonly timeoutMs: number;

  public constructor(deps: HttpStatusPageClientDeps = {}) {
    this.fetch = deps.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = deps.timeoutMs ?? 10_000;
  }

  public async listUnresolved(service: StatusService): Promise<StatusIncident[]> {
    const page = STATUS_PAGES[service];
    const body = await this.get(`${page}/api/v2/summary.json`);
    if (!isRecord(body) || !Array.isArray(body.incidents)) {
      throw new StatusPageError('invalid-response');
    }
    return (body.incidents as unknown[]).flatMap((raw) => {
      const incident = parseIncident(raw, page);
      return incident === undefined ? [] : [incident];
    });
  }

  private async get(url: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'discord-assistant' },
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // L'erreur d'origine n'est jamais propagée : seul un code court en sort.
      const name = error instanceof Error ? error.name : '';
      throw new StatusPageError(
        name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
      );
    }
    if (!response.ok) throw new StatusPageError(String(response.status));
    try {
      const body: unknown = await response.json();
      return body;
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      throw new StatusPageError(
        name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'invalid-response',
      );
    }
  }
}

/** Incident non résolu, ou `undefined` (résolu, ou contenu inattendu : ignoré). */
function parseIncident(raw: unknown, page: string): StatusIncident | undefined {
  if (!isRecord(raw)) return undefined;
  const id = str(raw, 'id');
  const name = str(raw, 'name');
  const status = str(raw, 'status');
  if (id === undefined || !STATUS_ID.test(id) || name === undefined || status === undefined) {
    return undefined;
  }
  if (RESOLVED.has(status)) return undefined;
  const components = new Set<string>();
  const groups = new Set<string>();
  for (const component of Array.isArray(raw.components) ? (raw.components as unknown[]) : []) {
    if (!isRecord(component)) continue;
    const componentId = str(component, 'id');
    const groupId = str(component, 'group_id');
    if (componentId !== undefined && STATUS_ID.test(componentId)) components.add(componentId);
    if (groupId !== undefined && STATUS_ID.test(groupId)) groups.add(groupId);
  }
  return {
    id,
    name: name.slice(0, MAX_NAME),
    status,
    shortlink: safeLink(str(raw, 'shortlink'), page) ?? `${page}/incidents/${id}`,
    components: [...new Set([...components, ...groups])],
  };
}

/** Garde un lien https vers `stspg.io` ou vers la page du service, sans identifiants ni port. */
function safeLink(link: string | undefined, page: string): string | undefined {
  if (link === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  const allowed = url.host === 'stspg.io' || url.origin === page;
  if (url.protocol !== 'https:' || !allowed || url.username !== '' || url.password !== '') {
    return undefined;
  }
  return url.href;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}
