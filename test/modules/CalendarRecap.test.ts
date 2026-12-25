import { describe, expect, it } from 'vitest';
import { CalendarRecap } from '../../src/modules/CalendarRecap.js';
import { CalendarUnavailableError } from '../../src/services/CalendarClient.js';
import { FakeCalendarClient } from '../doubles/FakeCalendarClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';

const TZ = 'Europe/Paris';

function setup() {
  const calendar = new FakeCalendarClient();
  const messenger = new FakeMessenger();
  const logger = new FakeLogger();
  const recap = new CalendarRecap({
    calendar,
    messenger,
    logger,
    config: { cron: '30 7 * * *', timezone: TZ },
    // 07:30 à Paris le 25 décembre.
    now: () => new Date('2026-12-25T06:30:00Z'),
  });
  return { calendar, messenger, logger, recap };
}

describe('CalendarRecap', () => {
  it('déclare la tâche morning-agenda avec le cron de la config', () => {
    const { recap } = setup();
    expect(recap.tasks.map((t) => [t.name, t.cron])).toEqual([['morning-agenda', '30 7 * * *']]);
  });

  it("envoie en DM l'agenda du jour, demandé dans le fuseau TZ", async () => {
    const { calendar, messenger, recap } = setup();
    calendar.events = [
      {
        kind: 'timed',
        title: 'Réunion',
        location: 'Salle 2',
        start: '2026-12-25T09:00:00+01:00',
        end: '2026-12-25T10:00:00+01:00',
      },
    ];
    await recap.tasks[0]?.run();
    expect(calendar.calls).toEqual([{ date: '2026-12-25', tz: TZ }]);
    expect(messenger.sent).toEqual([
      '**Agenda du vendredi 25 décembre**\n- 09:00–10:00 Réunion · Salle 2',
    ]);
  });

  it('journée vide : « Rien à l’agenda aujourd’hui. »', async () => {
    const { messenger, recap } = setup();
    await recap.sendAgenda();
    expect(messenger.sent).toEqual(["Rien à l'agenda aujourd'hui."]);
  });

  it('agenda indisponible : DM court et une ligne de journal', async () => {
    const { calendar, messenger, logger, recap } = setup();
    calendar.error = new CalendarUnavailableError('forbidden', 403);
    await recap.sendAgenda();
    expect(messenger.sent).toEqual([
      'Agenda indisponible (accès refusé, agenda non partagé avec le compte de service)',
    ]);
    expect(logger.entries).toEqual([
      {
        level: 'warn',
        scope: undefined,
        message: 'agenda indisponible',
        context: { reason: 'forbidden', status: 403, error: undefined },
      },
    ]);
  });

  it('erreur inattendue : ne journalise que son nom, jamais son message', async () => {
    const { calendar, messenger, logger, recap } = setup();
    calendar.error = new TypeError('secret-factice-dans-le-message');
    await recap.sendAgenda();
    expect(messenger.sent).toEqual(['Agenda indisponible (erreur inattendue)']);
    expect(JSON.stringify(logger.entries)).not.toContain('secret-factice');
    expect(logger.entries[0]?.context).toMatchObject({ reason: 'unexpected', error: 'TypeError' });
  });
});
