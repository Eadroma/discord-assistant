import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { calendar_v3 } from '@googleapis/calendar';
import { afterEach, describe, expect, it } from 'vitest';
import { CalendarRecap } from '../../src/modules/CalendarRecap.js';
import {
  CalendarUnavailableError,
  GoogleCalendarClient,
  type EventsApi,
} from '../../src/services/CalendarClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';

const CALENDAR_ID = 'agenda-factice@example.invalid';
const TZ = 'Europe/Paris';
// Contenu factice d'une clé : ne doit apparaître ni dans un DM ni dans le journal.
const FAKE_KEY_MARKER = 'CLE-FACTICE-NE-PAS-DIVULGUER';

class FakeEventsApi implements EventsApi {
  public readonly calls: calendar_v3.Params$Resource$Events$List[] = [];
  public readonly options: { timeout: number }[] = [];
  public pages: calendar_v3.Schema$Events[] = [{ items: [] }];
  public error: unknown;

  public list(
    params: calendar_v3.Params$Resource$Events$List,
    options: { timeout: number },
  ): Promise<{ data: calendar_v3.Schema$Events }> {
    this.calls.push(params);
    this.options.push(options);
    if (this.error !== undefined) return Promise.reject(this.error as Error);
    return Promise.resolve({ data: this.pages[this.calls.length - 1] ?? {} });
  }
}

/** Erreur façon gaxios : statut HTTP, et une config qui porte l'en-tête d'autorisation. */
function apiError(status: number): Error {
  return Object.assign(new Error(`Request failed ${FAKE_KEY_MARKER}`), {
    status,
    config: { headers: { Authorization: `Bearer ${FAKE_KEY_MARKER}` } },
  });
}

function clientWith(api: FakeEventsApi): GoogleCalendarClient {
  return new GoogleCalendarClient({ calendarId: CALENDAR_ID, connect: () => Promise.resolve(api) });
}

function recapWith(client: GoogleCalendarClient) {
  const messenger = new FakeMessenger();
  const logger = new FakeLogger();
  const recap = new CalendarRecap({
    calendar: client,
    messenger,
    logger,
    config: { cron: '30 7 * * *', timezone: TZ },
    now: () => new Date('2026-12-25T06:30:00Z'),
  });
  return { messenger, logger, recap };
}

describe('GoogleCalendarClient', () => {
  it('demande minuit à minuit dans le fuseau, événements uniques triés, sans description ni participants', async () => {
    const api = new FakeEventsApi();
    api.pages = [
      {
        items: [
          {
            summary: 'Réunion',
            location: 'Salle 2',
            description: 'texte privé',
            attendees: [{ email: 'invite@example.invalid' }],
            start: { dateTime: '2026-12-25T09:00:00+01:00' },
            end: { dateTime: '2026-12-25T10:00:00+01:00' },
          },
          { summary: 'Congé', start: { date: '2026-12-25' }, end: { date: '2026-12-26' } },
          {
            start: { dateTime: '2026-12-25T12:00:00+01:00' },
            end: { dateTime: '2026-12-25T13:00:00+01:00' },
          },
        ],
      },
    ];
    const events = await clientWith(api).listEventsForDay('2026-12-25', TZ);

    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]).toMatchObject({
      calendarId: CALENDAR_ID,
      timeMin: '2026-12-24T23:00:00.000Z',
      timeMax: '2026-12-25T23:00:00.000Z',
      timeZone: TZ,
      singleEvents: true,
      orderBy: 'startTime',
    });
    expect(api.calls[0]?.fields).toBe('nextPageToken,items(summary,location,start,end)');
    expect(events).toEqual([
      {
        kind: 'timed',
        title: 'Réunion',
        location: 'Salle 2',
        start: '2026-12-25T09:00:00+01:00',
        end: '2026-12-25T10:00:00+01:00',
      },
      { kind: 'all-day', title: 'Congé', startDate: '2026-12-25', endDate: '2026-12-26' },
      {
        kind: 'timed',
        title: '(sans titre)',
        start: '2026-12-25T12:00:00+01:00',
        end: '2026-12-25T13:00:00+01:00',
      },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/texte privé|invite@/);
  });

  it('suit les pages (nextPageToken)', async () => {
    const api = new FakeEventsApi();
    api.pages = [
      {
        items: [{ summary: 'A', start: { date: '2026-12-25' }, end: { date: '2026-12-26' } }],
        nextPageToken: 'p2',
      },
      { items: [{ summary: 'B', start: { date: '2026-12-25' }, end: { date: '2026-12-26' } }] },
    ];
    const events = await clientWith(api).listEventsForDay('2026-12-25', TZ);
    expect(events.map((e) => e.title)).toEqual(['A', 'B']);
    expect(api.calls[1]?.pageToken).toBe('p2');
  });

  it.each([
    [403, 'forbidden'],
    [404, 'not-found'],
    [401, 'credentials'],
    [503, 'service'],
  ] as const)(
    'traduit un statut %i en raison %s, sans le message d’origine',
    async (status, reason) => {
      const api = new FakeEventsApi();
      api.error = apiError(status);
      const error = await clientWith(api)
        .listEventsForDay('2026-12-25', TZ)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CalendarUnavailableError);
      expect(error).toMatchObject({ reason, status });
      expect((error as Error).message).not.toContain(FAKE_KEY_MARKER);
    },
  );

  it('impose un délai de 10 s par requête ; le dépasser est une erreur réseau', async () => {
    const api = new FakeEventsApi();
    await clientWith(api).listEventsForDay('2026-12-25', TZ);
    expect(api.options).toEqual([{ timeout: 10_000 }]);

    // Forme de l'erreur de gaxios quand `timeout` est dépassé.
    api.error = Object.assign(new Error('The operation was aborted due to timeout'), {
      code: 'TimeoutError',
    });
    const { messenger, logger, recap } = recapWith(clientWith(api));
    await recap.sendAgenda();
    expect(messenger.sent).toEqual(['Agenda indisponible (erreur réseau)']);
    expect(logger.entries[0]?.context).toMatchObject({ reason: 'network' });
  });

  it('traduit une erreur réseau', async () => {
    const api = new FakeEventsApi();
    api.error = Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' });
    await expect(clientWith(api).listEventsForDay('2026-12-25', TZ)).rejects.toMatchObject({
      reason: 'network',
    });
  });

  it('403 : DM « Agenda indisponible (…) » et une ligne de journal, sans rien de la requête', async () => {
    const api = new FakeEventsApi();
    api.error = apiError(403);
    const { messenger, logger, recap } = recapWith(clientWith(api));
    await recap.sendAgenda();

    expect(messenger.sent).toEqual([
      'Agenda indisponible (accès refusé, agenda non partagé avec le compte de service)',
    ]);
    expect(logger.entries).toHaveLength(1);
    expect(logger.entries[0]?.context).toMatchObject({ reason: 'forbidden', status: 403 });
    expect(JSON.stringify([messenger.sent, logger.entries])).not.toContain(FAKE_KEY_MARKER);
  });
});

describe('GoogleCalendarClient.fromServiceAccount', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('fichier de clé absent : DM d’indisponibilité, sans réseau', async () => {
    dir = await mkdtemp(join(tmpdir(), 'calendar-'));
    const client = GoogleCalendarClient.fromServiceAccount({
      calendarId: CALENDAR_ID,
      credentialsPath: join(dir, 'absente.json'),
    });
    const { messenger, logger, recap } = recapWith(client);
    await recap.sendAgenda();
    expect(messenger.sent).toEqual([
      'Agenda indisponible (clé du compte de service absente ou invalide)',
    ]);
    expect(logger.entries[0]?.context).toMatchObject({ reason: 'credentials' });
  });

  it('clé illisible : ni le DM ni le journal ne contiennent le contenu de la clé', async () => {
    dir = await mkdtemp(join(tmpdir(), 'calendar-'));
    const keyPath = join(dir, 'cle.json');
    // JSON invalide : le message de SyntaxError de Node cite le début du contenu.
    await writeFile(keyPath, `${FAKE_KEY_MARKER} -----BEGIN PRIVATE KEY----- factice`, 'utf8');
    const client = GoogleCalendarClient.fromServiceAccount({
      calendarId: CALENDAR_ID,
      credentialsPath: keyPath,
    });
    const { messenger, logger, recap } = recapWith(client);
    await recap.sendAgenda();

    expect(messenger.sent).toEqual([
      'Agenda indisponible (clé du compte de service absente ou invalide)',
    ]);
    expect(logger.entries).toHaveLength(1);
    const output = JSON.stringify([messenger.sent, logger.entries]);
    expect(output).not.toContain(FAKE_KEY_MARKER);
    expect(output).not.toContain('PRIVATE KEY');
  });

  it('clé JSON sans compte de service : même raison, sans son contenu', async () => {
    dir = await mkdtemp(join(tmpdir(), 'calendar-'));
    const keyPath = join(dir, 'cle.json');
    await writeFile(keyPath, JSON.stringify({ private_key: FAKE_KEY_MARKER }), 'utf8');
    const client = GoogleCalendarClient.fromServiceAccount({
      calendarId: CALENDAR_ID,
      credentialsPath: keyPath,
    });
    const { messenger, logger, recap } = recapWith(client);
    await recap.sendAgenda();
    expect(messenger.sent).toEqual([
      'Agenda indisponible (clé du compte de service absente ou invalide)',
    ]);
    expect(JSON.stringify([messenger.sent, logger.entries])).not.toContain(FAKE_KEY_MARKER);
  });

  it('clé privée illisible : même raison, sans son contenu', async () => {
    dir = await mkdtemp(join(tmpdir(), 'calendar-'));
    const keyPath = join(dir, 'cle.json');
    const key = {
      type: 'service_account',
      client_email: 'robot@example.invalid',
      private_key: `-----BEGIN PRIVATE KEY-----\n${FAKE_KEY_MARKER}\n-----END PRIVATE KEY-----\n`,
    };
    await writeFile(keyPath, JSON.stringify(key), 'utf8');
    const client = GoogleCalendarClient.fromServiceAccount({
      calendarId: CALENDAR_ID,
      credentialsPath: keyPath,
    });
    const { messenger, logger, recap } = recapWith(client);
    await recap.sendAgenda();
    expect(messenger.sent).toEqual([
      'Agenda indisponible (clé du compte de service absente ou invalide)',
    ]);
    expect(JSON.stringify([messenger.sent, logger.entries])).not.toContain(FAKE_KEY_MARKER);
  });
});
