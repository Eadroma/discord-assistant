import { GitHubError, type GitHubHttp } from './GitHubHttp.js';

/** Date d'expiration du jeton GitHub du bot. */
export interface TokenExpirationSource {
  /**
   * Expiration du jeton, `null` s'il n'en a pas (en-tête absent).
   * Lève `GitHubError` si l'API ne répond pas ou si l'en-tête est illisible (`invalid-expiration`).
   */
  tokenExpiration(): Promise<Date | null>;
}

const HEADER = 'github-authentication-token-expiration';
/** `2027-03-01 12:00:00 UTC` ou `2027-03-01 12:00:00 +0100`. */
const FORMAT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (?:UTC|([+-])(\d{2}):?(\d{2}))$/;

/**
 * Lit l'en-tête d'expiration renvoyé par l'API. `null` si l'en-tête est absent, `undefined` s'il
 * est présent mais illisible.
 */
export function parseTokenExpiration(value: string | null): Date | null | undefined {
  if (value === null) return null;
  const match = FORMAT.exec(value.trim());
  if (!match) return undefined;
  const [, day, time, sign, hours, minutes] = match;
  const offset = sign === undefined ? 'Z' : `${sign}${hours ?? '00'}:${minutes ?? '00'}`;
  const date = new Date(`${day ?? ''}T${time ?? ''}${offset}`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Lit l'expiration via `GET /rate_limit`, qui ne compte pas dans le quota. */
export class GitHubTokenClient implements TokenExpirationSource {
  private readonly http: GitHubHttp;

  public constructor(http: GitHubHttp) {
    this.http = http;
  }

  public async tokenExpiration(): Promise<Date | null> {
    const { headers } = await this.http.getWithHeaders('/rate_limit');
    const expiration = parseTokenExpiration(headers.get(HEADER));
    if (expiration === undefined) throw new GitHubError('invalid-expiration');
    return expiration;
  }
}
