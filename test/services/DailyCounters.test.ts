import { describe, expect, it } from 'vitest';
import {
  addDays,
  DailyCounters,
  DAY_KEY_PREFIX,
  daysEndingAt,
  localDay,
} from '../../src/services/DailyCounters.js';
import type { StateStore } from '../../src/services/StateStore.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';

/** StateStore lent : chaque get et set attend un tour de boucle, pour exposer les courses. */
function slowStore(): { store: StateStore; inner: InMemoryStateStore } {
  const inner = new InMemoryStateStore();
  const later = <T>(value: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      setTimeout(() => {
        value().then(resolve, reject);
      }, 1);
    });
  return {
    inner,
    store: {
      get: (key) => later(() => inner.get(key)),
      set: (key, value) => later(() => inner.set(key, value)),
      delete: (key) => later(() => inner.delete(key)),
      keys: (prefix) => later(() => inner.keys(prefix)),
    },
  };
}

describe('localDay', () => {
  it.each([
    ['2026-12-25T22:59:59Z', 'Europe/Paris', '2026-12-25'],
    ['2026-12-25T23:00:00Z', 'Europe/Paris', '2026-12-26'], // minuit à Paris (UTC+1)
    ['2026-07-01T21:59:59Z', 'Europe/Paris', '2026-07-01'],
    ['2026-07-01T22:00:00Z', 'Europe/Paris', '2026-07-02'], // minuit à Paris (UTC+2)
    ['2026-12-25T23:30:00Z', 'UTC', '2026-12-25'],
    ['2026-12-31T23:30:00Z', 'Europe/Paris', '2027-01-01'],
    ['2026-12-26T03:00:00Z', 'America/New_York', '2026-12-25'],
  ])('%s dans %s : %s', (iso, timezone, day) => {
    expect(localDay(new Date(iso), timezone)).toBe(day);
  });
});

describe('addDays et daysEndingAt', () => {
  it('passe les fins de mois et d’année, et les changements d’heure', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
    expect(addDays('2026-10-26', -1)).toBe('2026-10-25');
    expect(daysEndingAt('2027-01-02', 3)).toEqual(['2026-12-31', '2027-01-01', '2027-01-02']);
  });

  it('refuse un jour mal formé', () => {
    expect(() => addDays('2026-13-01', 1)).toThrow(RangeError);
    expect(() => addDays('26-12-01', 1)).toThrow(RangeError);
  });
});

describe('DailyCounters', () => {
  it('increment puis sum, par préfixe ; un jour sans donnée compte zéro', async () => {
    const state = new InMemoryStateStore();
    const counters = new DailyCounters(state);
    await counters.increment('2026-12-20', 'commits', 3);
    await counters.increment('2026-12-20', 'repo:octo/a', 3);
    await counters.increment('2026-12-22', 'commits', 2);
    await counters.increment('2026-12-22', 'repo:octo/b', 2);
    await counters.increment('2026-12-22', 'contacts');

    const days = daysEndingAt('2026-12-22', 3);
    expect(await counters.sum(days, '')).toEqual({
      commits: 5,
      'repo:octo/a': 3,
      'repo:octo/b': 2,
      contacts: 1,
    });
    expect(await counters.sum(days, 'repo:')).toEqual({ 'repo:octo/a': 3, 'repo:octo/b': 2 });
    expect(await counters.sum(['2026-12-21'], '')).toEqual({});
    // Une clé par jour, préfixée par le module, avec des nombres seulement.
    expect(JSON.parse(state.values.get(`${DAY_KEY_PREFIX}2026-12-20`) ?? '')).toEqual({
      commits: 3,
      'repo:octo/a': 3,
    });
  });

  it('deux increment lancés en même temps donnent la somme (aucune mise à jour perdue)', async () => {
    const { store, inner } = slowStore();
    const counters = new DailyCounters(store);
    await Promise.all([
      counters.increment('2026-12-20', 'commits', 4),
      counters.increment('2026-12-20', 'contacts', 1),
      counters.increment('2026-12-20', 'commits', 6),
    ]);
    expect(JSON.parse(inner.values.get('weekly:2026-12-20') ?? '')).toEqual({
      commits: 10,
      contacts: 1,
    });
    expect(await counters.sum(['2026-12-20'], 'commits')).toEqual({ commits: 10 });
  });

  it('sum attend les increment en cours', async () => {
    const { store } = slowStore();
    const counters = new DailyCounters(store);
    const pending = counters.increment('2026-12-20', 'commits', 2);
    expect(await counters.sum(['2026-12-20'], '')).toEqual({ commits: 2 });
    await pending;
  });

  it('n = 0 n’écrit rien ; entrées invalides refusées', async () => {
    const state = new InMemoryStateStore();
    const counters = new DailyCounters(state);
    await counters.increment('2026-12-20', 'commits', 0);
    expect(state.writes).toEqual([]);
    await expect(counters.increment('2026-12-20', 'commits', -1)).rejects.toThrow(RangeError);
    await expect(counters.increment('2026-12-20', 'commits', 1.5)).rejects.toThrow(RangeError);
    await expect(counters.increment('2026-12-20', '', 1)).rejects.toThrow(RangeError);
    await expect(counters.increment('20/12/2026', 'commits', 1)).rejects.toThrow(RangeError);
    await expect(counters.sum(['x'], '')).rejects.toThrow(RangeError);
  });

  it('valeur illisible ou non numérique : comptée zéro, puis réécrite', async () => {
    const state = new InMemoryStateStore({
      'weekly:2026-12-20': '{pas du json',
      'weekly:2026-12-21': JSON.stringify({ commits: 'beaucoup', contacts: 2, pr: -3 }),
    });
    const counters = new DailyCounters(state);
    expect(await counters.sum(['2026-12-20', '2026-12-21'], '')).toEqual({ contacts: 2 });
    await counters.increment('2026-12-20', 'commits', 1);
    expect(JSON.parse(state.values.get('weekly:2026-12-20') ?? '')).toEqual({ commits: 1 });
  });

  it('purgeBefore supprime les jours antérieurs, garde le reste et les autres clés', async () => {
    const state = new InMemoryStateStore({
      'weekly:2026-12-10': '{}',
      'weekly:2026-12-11': '{}',
      'weekly:2026-12-12': '{}',
      'weekly:notes': '{}',
      lastContactMessageId: '500000000000000005',
    });
    const counters = new DailyCounters(state);
    expect(await counters.purgeBefore('2026-12-11')).toBe(1);
    expect(state.deletes).toEqual(['weekly:2026-12-10']);
    expect([...state.values.keys()].sort()).toEqual([
      'lastContactMessageId',
      'weekly:2026-12-11',
      'weekly:2026-12-12',
      'weekly:notes',
    ]);
  });
});
