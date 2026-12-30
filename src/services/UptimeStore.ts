/**
 * Historique de disponibilité des sites, écrit dans Upstash Redis (API REST, pipeline) et lu par
 * eadroma-dev (`api/_lib/upstash.ts`, `api/history.ts`). Contrat des clés, à garder identique des
 * deux côtés (eadroma-dev#26) :
 *
 *   uptime:<site>:<YYYY-MM-DD>   hash { checks, ok } (entiers, HINCRBY), un par site et par jour
 *                                UTC (jamais le fuseau TZ du bot), EXPIRE de 35 jours remis à
 *                                chaque écriture. Un passage sans succès n'écrit pas `ok` : le
 *                                champ absent vaut 0 côté lecture.
 *   outages:<site>               liste de JSON { "start": ISO, "end": ISO } (toISOString(), UTC),
 *                                la plus récente en tête (LPUSH), puis LTRIM 0 99 (100 entrées).
 *                                Chaque entrée fait 200 caractères au plus. Une panne en cours,
 *                                sans fin, n'est jamais écrite : elle l'est à sa fin seulement.
 *
 * `<site>` est l'id du site lu dans `/api/status` (`SiteConfig.id` d'eadroma-dev : `portfolio`,
 * `pokemmo`…), déjà validé par StatusClient (`SITE_ID`).
 *
 * Sécurité : le jeton ne passe que dans l'en-tête `Authorization`, jamais dans l'URL ni dans une
 * erreur ; une erreur ne garde qu'un code court (`UptimeStoreError.code`), jamais le message
 * d'origine, l'URL ou la réponse d'Upstash. L'URL est en https, sans identifiants, port, requête
 * ni fragment ({@link isSafeUpstashUrl}).
 */

/** Une vérification d'un site pendant un passage. */
export interface SiteCheck {
  readonly siteId: string;
  readonly ok: boolean;
}

/** Une panne terminée : premier échec et premier succès qui la clôt. */
export interface Outage {
  readonly siteId: string;
  readonly start: Date;
  readonly end: Date;
}

export interface UptimeStore {
  /**
   * Écrit, en une requête, les vérifications du passage fait à `at` (jour UTC de `at`) et les
   * pannes qui viennent de finir. Lève {@link UptimeStoreError} si Upstash ne confirme pas tout.
   */
  record(at: Date, checks: readonly SiteCheck[], outages: readonly Outage[]): Promise<void>;
}

export class UptimeStoreError extends Error {
  public override readonly name = 'UptimeStoreError';
  public readonly code: string;

  public constructor(code: string) {
    super(`Upstash indisponible (${code})`);
    this.code = code;
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface UpstashUptimeStoreDeps {
  /** `UPSTASH_REDIS_REST_URL`, déjà validée par {@link isSafeUpstashUrl}. */
  readonly url: string;
  /** `UPSTASH_REDIS_REST_TOKEN` (écriture). Secret. */
  readonly token: string;
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Durée de vie d'un hash `uptime:` : 35 jours, de quoi lire 30 jours. */
export const UPTIME_TTL_SECONDS = 35 * 24 * 60 * 60;
/** Pannes gardées par site (`LTRIM outages:<site> 0 99`). */
export const MAX_OUTAGES_PER_SITE = 100;
/** Longueur maximale d'une entrée de `outages:<site>` (eadroma-dev écarte les plus longues). */
export const MAX_OUTAGE_ENTRY = 200;

/** Clé du hash du jour UTC de `at`. */
export function uptimeKey(siteId: string, at: Date): string {
  return `uptime:${siteId}:${at.toISOString().slice(0, 10)}`;
}

export function outagesKey(siteId: string): string {
  return `outages:${siteId}`;
}

/** Entrée de la liste des pannes, ou `undefined` si elle est invalide ou trop longue. */
export function outageEntry(outage: Outage): string | undefined {
  const start = outage.start.getTime();
  const end = outage.end.getTime();
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return undefined;
  const entry = JSON.stringify({
    start: outage.start.toISOString(),
    end: outage.end.toISOString(),
  });
  return entry.length <= MAX_OUTAGE_ENTRY ? entry : undefined;
}

/** Commandes Redis d'un passage, dans l'ordre : par site, HINCRBY puis EXPIRE ; puis les pannes. */
export function uptimeCommands(
  at: Date,
  checks: readonly SiteCheck[],
  outages: readonly Outage[],
): string[][] {
  const commands: string[][] = [];
  for (const check of checks) {
    const key = uptimeKey(check.siteId, at);
    commands.push(['HINCRBY', key, 'checks', '1']);
    if (check.ok) commands.push(['HINCRBY', key, 'ok', '1']);
    commands.push(['EXPIRE', key, String(UPTIME_TTL_SECONDS)]);
  }
  for (const outage of outages) {
    const entry = outageEntry(outage);
    if (entry === undefined) continue;
    const key = outagesKey(outage.siteId);
    commands.push(['LPUSH', key, entry]);
    commands.push(['LTRIM', key, '0', String(MAX_OUTAGES_PER_SITE - 1)]);
  }
  return commands;
}

/** URL REST d'Upstash acceptée : https, sans identifiants, port, requête ni fragment. */
export function isSafeUpstashUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      url.port === '' &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
}

/** UptimeStore sur l'API REST d'Upstash : un `POST <url>/pipeline` par passage, avec `fetch`. */
export class UpstashUptimeStore implements UptimeStore {
  private readonly endpoint: string;
  private readonly token: string;
  private readonly fetch: FetchLike;
  private readonly timeoutMs: number;

  public constructor(deps: UpstashUptimeStoreDeps) {
    if (!isSafeUpstashUrl(deps.url)) throw new UptimeStoreError('invalid-url');
    this.endpoint = `${new URL(deps.url).href.replace(/\/+$/, '')}/pipeline`;
    this.token = deps.token;
    this.fetch = deps.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = deps.timeoutMs ?? 5_000;
  }

  public async record(
    at: Date,
    checks: readonly SiteCheck[],
    outages: readonly Outage[],
  ): Promise<void> {
    const commands = uptimeCommands(at, checks, outages);
    if (commands.length === 0) return;
    let response: Response;
    try {
      response = await this.fetch(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'discord-assistant',
        },
        body: JSON.stringify(commands),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // L'erreur d'origine n'est jamais gardée : elle pourrait citer la requête.
      const name = error instanceof Error ? error.name : '';
      throw new UptimeStoreError(
        name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
      );
    }
    if (!response.ok) throw new UptimeStoreError(String(response.status));
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new UptimeStoreError('invalid-response');
    }
    if (!Array.isArray(body) || body.length !== commands.length) {
      throw new UptimeStoreError('invalid-response');
    }
    // Une commande refusée par Upstash répond `{ error }` : tout le passage est en échec.
    const failed = (body as unknown[]).some(
      (entry) => typeof entry !== 'object' || entry === null || 'error' in entry,
    );
    if (failed) throw new UptimeStoreError('command-failed');
  }
}
