import { describe, expect, it } from 'vitest';
import { InvalidChannelError, InvalidMessageError } from '../../src/services/ChannelMessenger.js';
import { DailyAlerts, DAY_KEY, type NewAlert } from '../../src/services/DailyAlerts.js';
import { FakeChannelMessenger } from '../doubles/FakeChannelMessenger.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';

// Valeurs factices.
const CHANNEL_ID = '200000000000000002';
const FIRST = '900000000000000001';
const SECOND = '900000000000000002';
/** 23:59 le 31 décembre à Paris ; une minute plus tard, le 1er janvier (encore le 31 en UTC). */
const BEFORE_MIDNIGHT = '2026-12-31T22:59:00Z';
const AFTER_MIDNIGHT = '2026-12-31T23:00:00Z';

interface Options {
  readonly state?: InMemoryStateStore;
  readonly at?: string;
  readonly timezone?: string;
}

function setup({ state = new InMemoryStateStore(), at, timezone }: Options = {}) {
  const channel = new FakeChannelMessenger();
  const logger = new FakeLogger();
  const clock = { at: at ?? '2026-12-31T13:32:00Z' };
  const daily = new DailyAlerts({
    channel,
    channelId: CHANNEL_ID,
    state,
    timezone: timezone ?? 'Europe/Paris',
    logger,
    now: () => new Date(clock.at),
  });
  const addMany = async (count: number) => {
    for (let id = 1; id <= count; id++) await daily.add(pr(id));
  };
  const stored = () => JSON.parse(state.values.get(DAY_KEY) ?? 'null') as Record<string, unknown>;
  return { daily, channel, state, logger, clock, addMany, stored };
}

const pr = (id: number, title = `PR ${String(id)}`): NewAlert => ({
  kind: 'pr-green',
  repo: 'octo-user/projet',
  id,
  title,
});

/** Boutons d'un message : libellé, customId, désactivé. */
const buttons = (message: FakeChannelMessenger['edited'][number]['message'] | undefined) =>
  message?.buttons.map((button) => {
    const data = button.toJSON() as { label?: string; custom_id?: string; disabled?: boolean };
    return [data.label, data.custom_id, data.disabled];
  });

const failure = (code: string) => Object.assign(new Error('détail secret'), { code });

describe('DailyAlerts : un encadré par jour', () => {
  it('aucune alerte : aucun message', async () => {
    const { daily, channel, state } = setup();
    await daily.purge();
    expect(await daily.sync()).toBe(true);
    expect([channel.posted, channel.edited]).toEqual([[], []]);
    expect(state.values.size).toBe(0);
  });

  it('3 alertes le même jour : un seul message, le décompte donne 3', async () => {
    const { daily, channel } = setup();
    for (let id = 1; id <= 3; id++) {
      await daily.add(pr(id));
      await daily.sync();
    }
    expect(channel.posted).toHaveLength(1);
    expect(channel.edited.map((m) => m.messageId)).toEqual([FIRST, FIRST]);
    expect(channel.edited.at(-1)?.message.embed?.data.description).toMatch(/^3 CI vertes\n/);
    expect(channel.edited.at(-1)?.message.buttons).toEqual([]);
  });

  it('6 alertes : 2 pages, bouton désactivé à chaque bout', async () => {
    const { daily, channel, addMany } = setup();
    await addMany(6);
    await daily.sync();
    expect(buttons(channel.posted[0]?.message)).toEqual([
      ['◀ Plus récentes', 'ci-alerts:2026-12-31:0', true],
      ['Plus anciennes ▶', 'ci-alerts:2026-12-31:2', false],
    ]);
    expect(await daily.showPage(FIRST, '2026-12-31', 2)).toBe(true);
    expect(buttons(channel.edited[0]?.message)).toEqual([
      ['◀ Plus récentes', 'ci-alerts:2026-12-31:1', false],
      ['Plus anciennes ▶', 'ci-alerts:2026-12-31:3', true],
    ]);
  });

  it('une nouvelle alerte ramène à la page 1, même demandée pendant un clic', async () => {
    const { daily, channel, addMany } = setup();
    await addMany(6);
    await daily.sync();
    await Promise.all([daily.showPage(FIRST, '2026-12-31', 2), daily.add(pr(7)), daily.sync()]);
    expect(channel.edited.map((m) => m.message.embed?.data.footer?.text.slice(0, 8))).toEqual([
      'Page 2/2',
      'Page 1/2',
    ]);
  });

  it('encadré supprimé à la main : un nouveau est posté', async () => {
    const { daily, channel } = setup();
    await daily.add(pr(1));
    await daily.sync();
    channel.edit = () => Promise.reject(new InvalidMessageError());
    await daily.add(pr(2));
    expect(await daily.sync()).toBe(true);
    expect(channel.posted).toHaveLength(2);
    expect(channel.posted[1]?.message.embed?.data.description).toMatch(/^2 CI vertes/);
  });
});

describe('DailyAlerts : changement de jour', () => {
  it.each([
    ['Europe/Paris', BEFORE_MIDNIGHT, AFTER_MIDNIGHT, '1 janvier'],
    ['UTC', '2026-12-31T23:59:59Z', '2027-01-01T00:00:00Z', '1 janvier'],
    ['America/New_York', '2027-01-01T04:59:00Z', '2027-01-01T05:00:00Z', '1 janvier'],
  ])('%s : nouvel encadré, boutons de l’ancien retirés', async (timezone, before, after, title) => {
    const { daily, channel, clock, addMany, stored } = setup({ timezone, at: before });
    await addMany(6);
    await daily.sync();
    expect(channel.posted[0]?.message.embed?.data.title).toContain('31 décembre');
    clock.at = after;
    await daily.add(pr(7));
    await daily.sync();
    expect(channel.posted[1]?.message.embed?.data.title).toContain(title);
    expect(channel.posted[1]?.message.embed?.data.description).toMatch(/^1 CI verte\n\n00:00/);
    // L'encadré n'est pas renvoyé : son contenu reste celui qui était affiché.
    expect(channel.edited).toEqual([
      { channelId: CHANNEL_ID, messageId: FIRST, message: { buttons: [] } },
    ]);
    expect(stored()).toMatchObject({ date: '2027-01-01', messageId: SECOND });
  });

  it('même jour à Paris, de part et d’autre de minuit UTC : même encadré', async () => {
    const { daily, channel, clock } = setup({ at: '2026-07-01T23:30:00Z' });
    await daily.add(pr(1));
    await daily.sync();
    clock.at = '2026-07-02T00:30:00Z';
    await daily.add(pr(2));
    await daily.sync();
    expect(channel.posted).toHaveLength(1);
    expect(channel.edited).toHaveLength(1);
  });

  it('sans nouvelle alerte : la veille est purgée, aucun message posté', async () => {
    const { daily, channel, clock, addMany, stored, state } = setup({ at: BEFORE_MIDNIGHT });
    await addMany(6);
    await daily.sync();
    clock.at = AFTER_MIDNIGHT;
    await daily.sync();
    await daily.sync();
    expect(channel.posted).toHaveLength(1);
    expect(channel.edited).toHaveLength(1);
    expect(stored()).toEqual({ date: '2027-01-01', alerts: [], dirty: false });
    expect(state.values.get(DAY_KEY)).not.toContain('PR 1');
  });

  it('au démarrage : purge sans appeler Discord, puis boutons retirés au premier passage', async () => {
    const first = setup({ at: BEFORE_MIDNIGHT });
    await first.addMany(6);
    await first.daily.sync();
    const second = setup({ state: first.state, at: AFTER_MIDNIGHT });
    await second.daily.purge();
    expect(second.stored()).toEqual({
      date: '2027-01-01',
      alerts: [],
      dirty: false,
      archive: FIRST,
    });
    expect(second.channel.edited).toEqual([]);
    await second.daily.sync();
    expect(second.channel.edited.map((m) => [m.messageId, m.message])).toEqual([
      [FIRST, { buttons: [] }],
    ]);
  });

  it('clic après minuit, avant tout passage : archivé, rien n’est modifié', async () => {
    const { daily, channel, clock, addMany } = setup({ at: BEFORE_MIDNIGHT });
    await addMany(6);
    await daily.sync();
    clock.at = AFTER_MIDNIGHT;
    expect(await daily.showPage(FIRST, '2026-12-31', 2)).toBe(false);
    expect(channel.edited).toEqual([]);
  });

  it('alertes refusées avant minuit : affichées une dernière fois, sans boutons', async () => {
    const { daily, channel, clock, addMany, logger } = setup({ at: BEFORE_MIDNIGHT });
    await addMany(6);
    channel.error = failure('ECONNRESET');
    expect(await daily.sync()).toBe(false);
    channel.error = undefined;
    clock.at = AFTER_MIDNIGHT;
    await daily.sync();
    expect(channel.posted).toHaveLength(1);
    expect(channel.posted[0]?.message.embed?.data.title).toContain('31 décembre');
    expect(channel.posted[0]?.message.buttons).toEqual([]);
    expect(logger.byLevel('warn')).toEqual([]);
  });

  it('toujours refusées après minuit : effacées quand même, avec un avertissement', async () => {
    const { daily, channel, clock, addMany, logger, stored } = setup({ at: BEFORE_MIDNIGHT });
    await addMany(1);
    channel.error = failure('ECONNRESET');
    await daily.sync();
    clock.at = AFTER_MIDNIGHT;
    await daily.sync();
    expect(stored()).toMatchObject({ date: '2027-01-01', alerts: [] });
    expect(logger.byLevel('warn').map((e) => e.message)).toEqual([
      'alertes de la veille effacées avant leur affichage',
    ]);
  });

  it('notification en attente après minuit, sans encadré du jour : envoyée sans lien', async () => {
    const { daily, channel } = setup();
    expect(await daily.notifyMainRed('octo-user/projet', ['Deploy'])).toBe(true);
    expect(channel.posted.map((m) => m.message)).toEqual([
      { content: '🔴 **CI en échec sur `main`** · `projet` · Deploy', buttons: [] },
    ]);
  });
});

describe('DailyAlerts : état', () => {
  it('200 alertes au plus : les plus anciennes sont oubliées', async () => {
    const { daily, channel, addMany, stored } = setup();
    await addMany(203);
    await daily.sync();
    const ids = (stored().alerts as { id: number }[]).map((a) => a.id);
    expect(ids).toHaveLength(200);
    expect([ids[0], ids[199]]).toEqual([203, 4]);
    expect(channel.posted[0]?.message.embed?.data.footer?.text).toContain('Page 1/40');
  });

  it('titre de PR très long : coupé à 120 avant d’être stocké', async () => {
    const { daily, stored } = setup();
    await daily.add(pr(1, 'x'.repeat(50_000)));
    expect(stored().alerts).toMatchObject([{ title: `${'x'.repeat(119)}…` }]);
  });

  it('ne stocke que les champs prévus', async () => {
    const { daily, stored } = setup();
    await daily.add(pr(1));
    await daily.add({
      kind: 'ci-red',
      repo: 'octo-user/projet',
      id: 2,
      workflow: 'CI',
      sha: 'a1b2c3d',
      title: 'fix: a',
    });
    await daily.sync();
    const at = Date.parse('2026-12-31T13:32:00Z');
    const repo = 'octo-user/projet';
    expect(stored()).toEqual({
      date: '2026-12-31',
      dirty: false,
      messageId: FIRST,
      alerts: [
        { kind: 'ci-red', repo, id: 2, workflow: 'CI', sha: 'a1b2c3d', title: 'fix: a', at },
        { kind: 'pr-green', repo, id: 1, title: 'PR 1', at },
      ],
    });
  });

  it.each(['{TITRE-SECRET', '[]', 'null', '{"date":"TITRE-SECRET","alerts":[]}', '{"alerts":3}'])(
    'illisible (%s) : liste vide, avertissement avec le code seul',
    async (raw) => {
      const { daily, channel, logger } = setup({
        state: new InMemoryStateStore({ [DAY_KEY]: raw }),
      });
      await daily.sync();
      expect(channel.posted).toEqual([]);
      expect(logger.entries.map((e) => [e.level, e.message, e.context])).toEqual([
        ['warn', 'alertes du jour illisibles, liste vide', { code: 'etat-invalide' }],
      ]);
      await daily.add(pr(1));
      await daily.sync();
      expect(channel.posted).toHaveLength(1);
      expect(JSON.stringify(logger.entries)).not.toContain('SECRET');
    },
  );

  it('state.json modifié : alertes mal formées ignorées, textes neutralisés, ni lien ni mention', async () => {
    const at = Date.parse('2026-12-31T13:00:00Z');
    const hostile = '@everyone [x](https://piege.test) <@100000000000000001>';
    const raw = JSON.stringify({
      date: '2026-12-31',
      dirty: true,
      messageId: '../../autre',
      alerts: [
        { kind: 'pr-green', repo: 'o/r', id: 1, at, title: hostile, url: 'https://piege.test' },
        { kind: 'pr-green', repo: 'o/r](https://piege.test)', id: 2, at, title: 'x' },
      ],
    });
    const { daily, channel, logger } = setup({ state: new InMemoryStateStore({ [DAY_KEY]: raw }) });
    await daily.sync();
    expect(channel.edited).toEqual([]);
    const text = channel.posted[0]?.message.embed?.data.description ?? '';
    expect(text).toMatch(/^1 CI verte\n/);
    expect([...text.matchAll(/https:\/\/[^\s)]+/g)].map((m) => m[0])).toEqual([
      'https://github.com/o/r/pull/1',
    ]);
    expect(text).not.toMatch(/(^|[^\\])[@<]/);
    expect(logger.entries.map((e) => e.context)).toEqual([{ code: 'etat-invalide' }]);
  });

  it('250 alertes stockées : 200 gardées, les plus récentes', async () => {
    const at = Date.parse('2026-12-31T13:00:00Z');
    const alerts = Array.from({ length: 250 }, (_, i) => ({ ...pr(250 - i), at }));
    const raw = JSON.stringify({ date: '2026-12-31', dirty: true, alerts });
    const { daily, channel, stored } = setup({
      state: new InMemoryStateStore({ [DAY_KEY]: raw }),
    });
    await daily.sync();
    const ids = (stored().alerts as { id: number }[]).map((a) => a.id);
    expect(ids).toHaveLength(200);
    expect([ids[0], ids[199]]).toEqual([250, 51]);
    expect(channel.posted[0]?.message.embed?.data.description).toMatch(/^200 CI vertes\n/);
  });

  it('journal : chaque contexte ne contient que des codes ou des compteurs, jamais de titre', async () => {
    const at = Date.parse(BEFORE_MIDNIGHT);
    const raw = JSON.stringify({
      date: '2026-12-31',
      dirty: true,
      messageId: FIRST,
      alerts: [{ ...pr(1, 'TITRE-SECRET'), at }, { title: 'TITRE-SECRET' }],
    });
    const state = new InMemoryStateStore({ [DAY_KEY]: raw });
    const { daily, channel, clock, logger } = setup({ state, at: BEFORE_MIDNIGHT });
    state.set = () => Promise.reject(failure('EACCES'));
    channel.error = failure('ECONNRESET');
    await daily.add(pr(2, 'TITRE-SECRET'));
    await daily.sync();
    await daily.notifyMainRed('octo-user/depot-secret', ['WORKFLOW-SECRET']);
    clock.at = AFTER_MIDNIGHT;
    await daily.sync();

    // Tous les messages que ce service peut écrire, sauf la lecture illisible (testée plus haut).
    expect(logger.entries.map((e) => e.message).sort()).toEqual(
      [
        "échec de l'archivage de l'encadré de la veille",
        "échec de l'envoi dans le salon d'alertes",
        "échec de l'écriture des alertes du jour",
        'alertes de la veille effacées avant leur affichage',
        'alertes du jour en partie illisibles',
        "échec de la notification dans le salon d'alertes",
      ].sort(),
    );
    for (const { context } of logger.entries) {
      for (const [key, value] of Object.entries(context ?? {})) {
        expect(key).toMatch(/^(code|count)$/);
        expect(String(value)).toMatch(/^(EACCES|ECONNRESET|etat-invalide|\d+)$/);
      }
    }
    expect(JSON.stringify(logger.entries)).not.toMatch(/secret/i);
  });

  it('lecture refusée par le système : liste vide, avec son code', async () => {
    const state = new InMemoryStateStore();
    state.get = () => Promise.reject(failure('EACCES'));
    const { daily, logger } = setup({ state });
    await daily.sync();
    expect(logger.entries.map((e) => e.context)).toEqual([{ code: 'EACCES' }]);
  });
});

describe('DailyAlerts : échecs de Discord', () => {
  it('encadré refusé : une erreur au journal, sans titre, puis retenté après un redémarrage', async () => {
    const first = setup();
    first.channel.error = new InvalidChannelError();
    await first.daily.add(pr(1, 'TITRE-SECRET'));
    expect(await first.daily.sync()).toBe(false);
    expect(await first.daily.sync()).toBe(false);
    expect(first.logger.entries.map((e) => [e.level, e.context])).toEqual([
      ['error', { code: 'salon-invalide' }],
    ]);
    const second = setup({ state: first.state });
    await second.daily.purge();
    expect(await second.daily.sync()).toBe(true);
    expect(second.channel.posted).toHaveLength(1);
  });

  it('archivage refusé : retenté ; encadré de la veille supprimé : abandonné', async () => {
    const { daily, channel, clock, stored } = setup({ at: BEFORE_MIDNIGHT });
    await daily.add(pr(1));
    await daily.sync();
    clock.at = AFTER_MIDNIGHT;
    channel.error = failure('ECONNRESET');
    await daily.sync();
    expect(stored().archive).toBe(FIRST);
    channel.error = new InvalidMessageError();
    await daily.sync();
    expect(stored()).not.toHaveProperty('archive');
  });

  it('clic refusé par Discord : l’erreur remonte au Bot, l’opération suivante passe', async () => {
    const { daily, channel, addMany } = setup();
    await addMany(6);
    await daily.sync();
    channel.error = new InvalidChannelError();
    await expect(daily.showPage(FIRST, '2026-12-31', 2)).rejects.toBeInstanceOf(
      InvalidChannelError,
    );
    channel.error = undefined;
    expect(await daily.showPage(FIRST, '2026-12-31', 2)).toBe(true);
  });
});
