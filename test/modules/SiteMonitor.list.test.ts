import { describe, expect, it } from 'vitest';
import {
  LIST_FAILURES_BEFORE_ALERT,
  LIST_STATE_KEY,
  SiteMonitor,
} from '../../src/modules/SiteMonitor.js';
import { DailyCounters } from '../../src/services/DailyCounters.js';
import { StatusError, type Site } from '../../src/services/StatusClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { FakeStatusClient } from '../doubles/FakeStatusClient.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';

const SITES: Site[] = [
  { id: 'demo-a', name: 'Démo A', host: 'demo-a.eadroma.dev' },
  { id: 'demo-b', name: 'Démo B', host: 'demo-b.eadroma.dev' },
];
const START = new Date('2026-01-01T08:00:00Z');
const RECOVERED = '**Liste des sites rétablie**\nDurée de la coupure : ';

/** SiteMonitor dont les sites répondent toujours ; `pass(code)` = un passage, liste en échec si `code`. */
function setup(state = new InMemoryStateStore(), start = START) {
  const status = new FakeStatusClient();
  status.sites = SITES;
  const messenger = new FakeMessenger();
  const logger = new FakeLogger();
  let now = start;
  const monitor = new SiteMonitor({
    status,
    prober: { probe: () => Promise.resolve({ ok: true }) },
    messenger,
    state,
    config: { cron: '*/5 * * * *', timezone: 'Europe/Paris' },
    logger,
    now: () => now,
    counters: new DailyCounters(state),
  });
  const pass = async (code?: string) => {
    status.error = code === undefined ? undefined : new StatusError(code);
    await monitor.tick();
    now = new Date(now.getTime() + 5 * 60_000);
  };
  return { messenger, logger, state, pass };
}

describe('SiteMonitor : liste des sites illisible', () => {
  it('N = 3 : un seul DM au 3e échec de suite, puis un seul DM « rétablie »', async () => {
    expect(LIST_FAILURES_BEFORE_ALERT).toBe(3);
    const { messenger, pass } = setup();
    await pass(); // 08:00
    await pass('307'); // 08:05
    await pass('307');
    expect(messenger.sent).toEqual([]);
    await pass('307');
    await pass('503');
    await pass('307');
    expect(messenger.sent).toEqual([
      [
        '**Liste des sites illisible** : 3 contrôles de suite en échec (`307`)',
        'Premier échec : 01/01/2026 09:05',
        'Les sites de la dernière liste connue restent surveillés.',
      ].join('\n'),
    ]);
    await pass(); // 08:30
    await pass();
    expect(messenger.sent.slice(1)).toEqual([`${RECOVERED}25 min`]);
  });

  it('un succès remet le compte à zéro : 2 échecs, succès, 2 échecs ne donnent aucun DM', async () => {
    const { messenger, pass } = setup();
    for (const code of ['503', '503', undefined, '503', '503', undefined]) await pass(code);
    expect(messenger.sent).toEqual([]);
  });

  it('une nouvelle série après un rétablissement donne un nouveau DM', async () => {
    const { messenger, pass } = setup();
    for (const code of ['503', '503', '503', undefined, '503', '503', '503']) await pass(code);
    expect(messenger.sent).toHaveLength(3);
    expect(messenger.sent[2]).toContain('**Liste des sites illisible**');
  });

  it('aucune liste connue : le DM dit que rien n’est surveillé', async () => {
    const { messenger, pass } = setup();
    for (let i = 0; i < 3; i++) await pass('timeout');
    expect(messenger.sent[0]).toContain("aucun site n'est surveillé");
  });

  it('redémarrage : le compte et l’alerte survivent, pas de second DM', async () => {
    const first = setup();
    await first.pass('503');
    await first.pass('503');
    const second = setup(first.state, new Date('2026-01-01T08:10:00Z'));
    await second.pass('503');
    expect(second.messenger.sent).toHaveLength(1);
    const third = setup(first.state, new Date('2026-01-01T08:15:00Z'));
    await third.pass('503');
    expect(third.messenger.sent).toEqual([]);
    await third.pass(); // 08:20
    expect(third.messenger.sent).toEqual([`${RECOVERED}20 min`]);
  });

  it('DM raté (« illisible » puis « rétablie ») : renvoyé au passage suivant, une seule fois', async () => {
    const { messenger, logger, pass } = setup();
    const send = messenger.send.bind(messenger);
    const broken = () => Promise.reject(Object.assign(new Error('x'), { code: 50007 }));
    messenger.send = broken;
    for (let i = 0; i < 3; i++) await pass('503');
    messenger.send = send;
    await pass('503');
    await pass('503');
    expect(messenger.sent).toHaveLength(1);
    messenger.send = broken;
    await pass();
    messenger.send = send;
    await pass();
    await pass();
    expect(messenger.sent.slice(1)).toEqual([`${RECOVERED}30 min`]);
    expect(logger.byLevel('error').map((e) => e.context)).toEqual([
      { code: '50007' },
      { code: '50007' },
    ]);
  });

  it('état impossible à écrire : la mémoire suffit, un seul DM', async () => {
    const state = new InMemoryStateStore();
    state.set = () => Promise.reject(Object.assign(new Error('x'), { code: 'EACCES' }));
    const { messenger, pass } = setup(state);
    for (let i = 0; i < 5; i++) await pass('503');
    expect(messenger.sent).toHaveLength(1);
  });

  it.each(['{pas du json', '{"failures":"3"}'])(
    'état stocké illisible (%s) : zéro',
    async (raw) => {
      const { messenger, pass } = setup(new InMemoryStateStore({ [LIST_STATE_KEY]: raw }));
      await pass('503');
      await pass('503');
      expect(messenger.sent).toEqual([]);
      await pass('503');
      expect(messenger.sent).toHaveLength(1);
    },
  );

  it('liste toujours lisible : aucune écriture de cet état', async () => {
    const { state, pass } = setup();
    await pass();
    await pass();
    expect(state.values.has(LIST_STATE_KEY)).toBe(false);
  });
});

it('SiteMonitor : une seule écriture des compteurs par passage, quel que soit le nombre de sites', async () => {
  const { state, pass } = setup();
  await pass();
  const writes = state.writes.filter(([key]) => key.startsWith('weekly:'));
  expect(writes.map(([, value]) => JSON.parse(value) as unknown)).toEqual([
    { 'siteChecks:demo-a': 1, 'siteUp:demo-a': 1, 'siteChecks:demo-b': 1, 'siteUp:demo-b': 1 },
  ]);
});
