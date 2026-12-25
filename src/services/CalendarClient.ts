import { createPrivateKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { calendar, type calendar_v3 } from '@googleapis/calendar';
import { JWT } from 'google-auth-library';
import { dayBounds } from '../format/agenda.js';

/** Lecture seule, rien d'autre. */
export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';

/**
 * Événement réduit au strict nécessaire : jamais la description ni les participants.
 * Journée entière : dates `YYYY-MM-DD`, fin exclusive. Horaire : instants ISO 8601.
 */
export type CalendarEvent =
  | {
      readonly kind: 'all-day';
      readonly title: string;
      readonly location?: string;
      readonly startDate: string;
      readonly endDate: string;
    }
  | {
      readonly kind: 'timed';
      readonly title: string;
      readonly location?: string;
      readonly start: string;
      readonly end: string;
    };

export interface CalendarClient {
  /** Événements du jour `date` (`YYYY-MM-DD`), de minuit à minuit dans le fuseau `tz`. */
  listEventsForDay(date: string, tz: string): Promise<CalendarEvent[]>;
}

/** Raison courte d'indisponibilité, sans détail de l'erreur d'origine (qui peut contenir la requête). */
export type CalendarUnavailableReason =
  'credentials' | 'forbidden' | 'not-found' | 'network' | 'service' | 'unknown';

/** Agenda injoignable. Le message ne contient que la raison et le statut HTTP. */
export class CalendarUnavailableError extends Error {
  public override readonly name = 'CalendarUnavailableError';
  public readonly reason: CalendarUnavailableReason;
  public readonly status: number | undefined;

  public constructor(reason: CalendarUnavailableReason, status?: number) {
    super(status === undefined ? reason : `${reason} (HTTP ${String(status)})`);
    this.reason = reason;
    this.status = status;
  }
}

/** Ce que GoogleCalendarClient utilise de `calendar_v3.Resource$Events` : un double suffit en test. */
export interface EventsApi {
  list(
    params: calendar_v3.Params$Resource$Events$List,
    options: { timeout: number },
  ): Promise<{ data: calendar_v3.Schema$Events }>;
}

export interface GoogleCalendarClientDeps {
  readonly calendarId: string;
  /** Lit la clé et prépare l'API ; un échec ici est un problème d'identifiants. */
  readonly connect: () => Promise<EventsApi>;
}

export interface ServiceAccountOptions {
  readonly calendarId: string;
  readonly credentialsPath: string;
}

/** Seuls ces champs sont demandés à Google : ni description, ni participants. */
const FIELDS = 'nextPageToken,items(summary,location,start,end)';
const MAX_PAGES = 10;
/** Délai par requête (ms) : au-delà, l'agenda est considéré injoignable (erreur réseau). */
export const REQUEST_TIMEOUT_MS = 10_000;
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  // gaxios : délai `timeout` dépassé.
  'TimeoutError',
]);

/** Google Agenda via un compte de service. Le seul code qui parle à Google. */
export class GoogleCalendarClient implements CalendarClient {
  private readonly calendarId: string;
  private readonly connect: () => Promise<EventsApi>;

  public constructor(deps: GoogleCalendarClientDeps) {
    this.calendarId = deps.calendarId;
    this.connect = deps.connect;
  }

  /** Client authentifié par le fichier de clé du compte de service, scope `calendar.readonly` seul. */
  public static fromServiceAccount(options: ServiceAccountOptions): GoogleCalendarClient {
    return new GoogleCalendarClient({
      calendarId: options.calendarId,
      connect: async () => {
        const key = parseServiceAccountKey(await readFile(options.credentialsPath, 'utf8'));
        const auth = new JWT({ email: key.email, key: key.privateKey, scopes: [CALENDAR_SCOPE] });
        return calendar({ version: 'v3', auth }).events;
      },
    });
  }

  public async listEventsForDay(date: string, tz: string): Promise<CalendarEvent[]> {
    let api: EventsApi;
    try {
      api = await this.connect();
    } catch {
      // L'erreur d'origine peut citer le contenu de la clé (JSON invalide) : elle est écartée.
      throw new CalendarUnavailableError('credentials');
    }

    const { timeMin, timeMax } = dayBounds(date, tz);
    const events: CalendarEvent[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      let data: calendar_v3.Schema$Events;
      try {
        ({ data } = await api.list(
          {
            calendarId: this.calendarId,
            timeMin,
            timeMax,
            timeZone: tz,
            singleEvents: true,
            orderBy: 'startTime',
            fields: FIELDS,
            ...(pageToken === undefined ? {} : { pageToken }),
          },
          { timeout: REQUEST_TIMEOUT_MS },
        ));
      } catch (error) {
        throw toUnavailable(error);
      }
      for (const item of data.items ?? []) {
        const event = toCalendarEvent(item);
        if (event !== undefined) events.push(event);
      }
      pageToken = data.nextPageToken ?? undefined;
      pages += 1;
    } while (pageToken !== undefined && pages < MAX_PAGES);
    return events;
  }
}

/**
 * Lit une clé de compte de service (`type`, `client_email`, `private_key`) et vérifie que la clé
 * privée est lisible, pour qu'un fichier invalide soit signalé comme tel et non comme une erreur
 * d'API. Les erreurs levées ne citent jamais le contenu du fichier.
 */
function parseServiceAccountKey(raw: string): { email: string; privateKey: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error('clé du compte de service : JSON invalide');
  }
  const fields = typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {};
  const { type, client_email: email, private_key: privateKey } = fields;
  if (type !== 'service_account' || typeof email !== 'string' || typeof privateKey !== 'string') {
    throw new Error('clé du compte de service : champs manquants');
  }
  try {
    createPrivateKey(privateKey);
  } catch {
    throw new Error('clé du compte de service : clé privée illisible');
  }
  return { email, privateKey };
}

function toCalendarEvent(item: calendar_v3.Schema$Event): CalendarEvent | undefined {
  const summary = item.summary?.trim() ?? '';
  const title = summary === '' ? '(sans titre)' : summary;
  const location = item.location?.trim();
  const extra = location ? { location } : {};
  if (item.start?.date) {
    const startDate = item.start.date;
    const endDate = item.end?.date ?? startDate;
    return { kind: 'all-day', title, startDate, endDate, ...extra };
  }
  if (item.start?.dateTime && item.end?.dateTime) {
    return { kind: 'timed', title, start: item.start.dateTime, end: item.end.dateTime, ...extra };
  }
  return undefined;
}

/** Traduit une erreur d'API (gaxios) en raison courte, sans rien garder de la requête. */
function toUnavailable(error: unknown): CalendarUnavailableError {
  const fields =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};
  const status = typeof fields.status === 'number' ? fields.status : undefined;
  const code = typeof fields.code === 'string' ? fields.code : undefined;
  if (status === 401 || status === 400) return new CalendarUnavailableError('credentials', status);
  if (status === 403) return new CalendarUnavailableError('forbidden', status);
  if (status === 404) return new CalendarUnavailableError('not-found', status);
  if (status === 429 || (status !== undefined && status >= 500)) {
    return new CalendarUnavailableError('service', status);
  }
  if (status !== undefined) return new CalendarUnavailableError('unknown', status);
  if (code !== undefined && NETWORK_CODES.has(code)) return new CalendarUnavailableError('network');
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new CalendarUnavailableError('network');
  }
  return new CalendarUnavailableError('unknown');
}
