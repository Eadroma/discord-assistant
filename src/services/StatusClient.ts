import { errorCode } from '../core/Logger.js';
import type { FetchLike } from './GitHubClient.js';

/** Site surveillé, tel que lu dans `/api/status` (sites dont `state` n'est pas `soon`). */
export interface Site {
  readonly id: string;
  readonly name: string;
  readonly host: string;
}

/** Liste lue : au plus {@link MAX_SITES} sites ; `truncated` si la réponse en contenait plus. */
export interface SiteList {
  readonly sites: Site[];
  readonly truncated: boolean;
}

export interface StatusClient {
  /**
   * Sites à surveiller. Une entrée mal formée est écartée ; l'hôte n'est pas encore contrôlé
   * (voir {@link hostProblem}). Lève `StatusError` si la route ne répond pas, si le corps dépasse
   * {@link MAX_BODY_BYTES} ou si le JSON est invalide.
   */
  listSites(): Promise<SiteList>;
}

/** Erreur de la route : le message ne contient que le code, jamais l'URL ni la réponse. */
export class StatusError extends Error {
  public override readonly name = 'StatusError';
  public readonly code: string;

  public constructor(code: string) {
    super(`route de statut indisponible (${code})`);
    this.code = code;
  }
}

export interface HttpStatusClientDeps {
  /** URL de `/api/status` (`STATUS_URL`), en https. */
  readonly url: string;
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
}

/** Id d'un site : court, minuscules, utilisable comme clé d'état et dans un journal. */
const SITE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const NAME_MAX = 80;
/** Sites gardés au plus par liste. */
export const MAX_SITES = 50;
/** Taille maximale du corps de `/api/status` (256 Ko). */
export const MAX_BODY_BYTES = 256 * 1024;

/** Lit `/api/status` (GET, sans en-tête d'authentification, sans suivre de redirection). */
export class HttpStatusClient implements StatusClient {
  private readonly url: string;
  private readonly fetch: FetchLike;
  private readonly timeoutMs: number;

  public constructor(deps: HttpStatusClientDeps) {
    this.url = deps.url;
    this.fetch = deps.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = deps.timeoutMs ?? 10_000;
  }

  public async listSites(): Promise<SiteList> {
    if (!isSafeStatusUrl(this.url)) throw new StatusError('status-url-invalid');
    let response: Response;
    try {
      response = await this.fetch(this.url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // L'erreur d'origine n'est jamais propagée : elle pourrait citer la requête.
      const name = error instanceof Error ? error.name : '';
      throw new StatusError(
        name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
      );
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new StatusError(String(response.status));
    }
    const text = await readBounded(response, MAX_BODY_BYTES);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new StatusError('invalid-response');
    }
    const list = parseStatus(body);
    if (list === undefined) throw new StatusError('invalid-response');
    return list;
  }
}

/**
 * Corps de `response` en texte, sans jamais garder plus de `limit` octets : refus d'emblée si
 * `Content-Length` annonce plus, sinon lecture bornée (le flux est annulé dès que la limite est
 * dépassée). Lève `StatusError('too-large')`, ou `network` si la lecture échoue.
 */
async function readBounded(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new StatusError('too-large');
  }
  if (response.body === null) return '';
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new StatusError('too-large');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof StatusError) throw error;
    throw new StatusError('network');
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** `STATUS_URL` : https, sans identifiants ni port. */
export function isSafeStatusUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return (
      url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === ''
    );
  } catch {
    return false;
  }
}

/**
 * Sites à surveiller d'une réponse `/api/status` (`{ sites: [{ id, name, host, state }] }`), ou
 * `undefined` si la forme est invalide. Les sites `soon` et les entrées mal formées sont écartés ;
 * au-delà de {@link MAX_SITES} sites gardés, la liste est coupée (`truncated`).
 * Sert aussi à relire la dernière liste connue (même forme, sans `state`).
 */
export function parseStatus(body: unknown): SiteList | undefined {
  if (typeof body !== 'object' || body === null || !('sites' in body)) return undefined;
  const { sites } = body;
  if (!Array.isArray(sites)) return undefined;
  const result: Site[] = [];
  const seen = new Set<string>();
  for (const entry of sites as unknown[]) {
    const site = parseSite(entry);
    if (site === undefined || seen.has(site.id)) continue;
    if (result.length === MAX_SITES) return { sites: result, truncated: true };
    seen.add(site.id);
    result.push(site);
  }
  return { sites: result, truncated: false };
}

function parseSite(entry: unknown): Site | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const { id, name, host, state } = entry as Record<string, unknown>;
  if (state === 'soon') return undefined;
  if (typeof id !== 'string' || !isSafeId(id)) return undefined;
  if (typeof name !== 'string' || typeof host !== 'string') return undefined;
  const cleanName = name
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .slice(0, NAME_MAX);
  return { id, name: cleanName === '' ? id : cleanName, host };
}

/** Un id doit avoir la forme {@link SITE_ID} et passer le filtre de codes du Logger. */
function isSafeId(id: string): boolean {
  return SITE_ID.test(id) && errorCode({ code: id }) === id;
}

/** Hôtes acceptés hors de `*.eadroma.dev`. */
export const EXTRA_HOSTS: readonly string[] = ['pokemmo-box.pages.dev'];
const DOMAIN_SUFFIX = '.eadroma.dev';

/** Raison du refus d'un hôte (code journalisable), ou `undefined` s'il est accepté. */
export type HostProblem = 'host-invalid' | 'host-ip' | 'host-not-allowed';

/**
 * Le bot ne fait pas confiance aux hôtes reçus : n'accepte qu'un hôte nu (ni schéma, ni port, ni
 * chemin, ni identifiants : `new URL('https://' + host + '/').hostname === host`), ni IP ni
 * `localhost`, et seulement `*.eadroma.dev` ou {@link EXTRA_HOSTS}.
 */
export function hostProblem(host: string): HostProblem | undefined {
  let url: URL;
  try {
    url = new URL(`https://${host}/`);
  } catch {
    return 'host-invalid';
  }
  if (url.hostname !== host || url.port !== '' || url.username !== '' || url.password !== '') {
    return 'host-invalid';
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return 'host-invalid';
  // Libellé vide (`a..eadroma.dev`, `.a.eadroma.dev`) ou point final : refusés.
  if (host.split('.').some((label) => label === '')) return 'host-invalid';
  if (host === 'localhost' || host.endsWith('.localhost')) return 'host-ip';
  if (host.startsWith('[') || /^[\d.]+$/.test(host)) return 'host-ip';
  const sub = host.endsWith(DOMAIN_SUFFIX) ? host.slice(0, -DOMAIN_SUFFIX.length) : undefined;
  if (sub !== undefined && sub !== '' && !sub.startsWith('.')) return undefined;
  if (EXTRA_HOSTS.includes(host)) return undefined;
  return 'host-not-allowed';
}

/** URL sondée pour un hôte accepté par {@link hostProblem} : toujours `https://<host>/`. */
export function siteUrl(host: string): string {
  return `https://${host}/`;
}

/** Résultat d'une sonde : `ok` si 2xx ou 3xx dans le délai ; sinon un code court (statut, `timeout`, `network`). */
export type ProbeResult = { readonly ok: true } | { readonly ok: false; readonly code: string };

export interface SiteProber {
  /** Sonde `https://<host>/` ; ne lève jamais. `host` doit avoir passé {@link hostProblem}. */
  probe(host: string): Promise<ProbeResult>;
}

export interface HttpSiteProberDeps {
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
}

/**
 * `HEAD https://<host>/`, puis `GET` si la réponse est 405 (corps annulé sans être lu). Aucune
 * redirection suivie (`redirect: 'manual'`) : un 3xx compte comme un succès. 10 s en tout.
 * Sans cookie ni en-tête d'authentification.
 */
export class HttpSiteProber implements SiteProber {
  private readonly fetch: FetchLike;
  private readonly timeoutMs: number;

  public constructor(deps: HttpSiteProberDeps = {}) {
    this.fetch = deps.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = deps.timeoutMs ?? 10_000;
  }

  public async probe(host: string): Promise<ProbeResult> {
    if (hostProblem(host) !== undefined) return { ok: false, code: 'host-refused' };
    const url = siteUrl(host);
    const signal = AbortSignal.timeout(this.timeoutMs);
    try {
      let response = await this.fetch(url, { method: 'HEAD', redirect: 'manual', signal });
      if (response.status === 405) {
        response = await this.fetch(url, { method: 'GET', redirect: 'manual', signal });
        await response.body?.cancel().catch(() => undefined);
      }
      const { status } = response;
      return status >= 200 && status < 400 ? { ok: true } : { ok: false, code: String(status) };
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      return {
        ok: false,
        code: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
      };
    }
  }
}
