import { describe, expect, it } from 'vitest';
import { QUIET_WEEK } from '../../src/format/weekly.js';
import { GitHubRecap } from '../../src/modules/GitHubRecap.js';
import { KEPT_DAYS, WeeklyReport } from '../../src/modules/WeeklyReport.js';
import { DailyCounters } from '../../src/services/DailyCounters.js';
import type { GitHubEvent } from '../../src/services/GitHubClient.js';
import { FakeGitHubClient } from '../doubles/FakeGitHubClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';

const TZ = 'Europe/Paris';
const DAY = 24 * 60 * 60 * 1000;
/** Dimanche 27 décembre 2026, 20 h à Paris : l'heure par défaut du bilan. */
const SUNDAY = new Date('2026-12-27T19:00:00Z');

function push(repo: string, count: number): GitHubEvent {
  return {
    kind: 'push',
    repo,
    createdAt: SUNDAY,
    branch: 'main',
    commits: { count, messages: ['message de commit privé'] },
  };
}

function merged(repo: string, number: number): GitHubEvent {
  return {
    kind: 'pull_request',
    repo,
    createdAt: SUNDAY,
    action: 'merged',
    number,
    title: 'Titre de PR privé',
    url: `https://github.com/${repo}/pull/${String(number)}`,
  };
}

function setup() {
  const state = new InMemoryStateStore();
  const counters = new DailyCounters(state);
  const messenger = new FakeMessenger();
  const logger = new FakeLogger();
  let now = SUNDAY;
  const report = new WeeklyReport({
    counters,
    messenger,
    config: { cron: '0 20 * * 0', timezone: TZ },
    logger,
    now: () => now,
  });
  const github = new FakeGitHubClient();
  const recapMessenger = new FakeMessenger();
  const recap = new GitHubRecap({
    github,
    messenger: recapMessenger,
    config: { cron: '0 21 * * *' },
    logger,
    now: () => now,
    weekly: { counters, timezone: TZ },
  });
  const at = (date: Date) => {
    now = date;
  };
  return { state, counters, messenger, logger, report, github, recap, recapMessenger, at };
}

/** Récap quotidien de 21 h (Paris) le jour `daysBefore` avant le dimanche du bilan. */
async function recapOn(ctx: ReturnType<typeof setup>, daysBefore: number, events: GitHubEvent[]) {
  ctx.github.events = events;
  ctx.at(new Date(SUNDAY.getTime() - daysBefore * DAY + 60 * 60 * 1000));
  await ctx.recap.sendRecap();
}

/** Du dimanche 20 au samedi 26 décembre : la semaine du bilan du dimanche 27. */
function daysEndingAtSaturday(): string[] {
  return ['20', '21', '22', '23', '24', '25', '26'].map((d) => `2026-12-${d}`);
}

describe('WeeklyReport', () => {
  it('déclare la tâche weekly-report avec le cron de la config', () => {
    const { report } = setup();
    expect(report.tasks.map((t) => [t.name, t.cron])).toEqual([['weekly-report', '0 20 * * 0']]);
  });

  it('sept récaps quotidiens : le bilan égale exactement leur somme', async () => {
    const ctx = setup();
    // Du dimanche 20 (7 jours avant) au samedi 26 (la veille), un récap par jour.
    const week: GitHubEvent[][] = [
      [push('octo/alpha', 3)],
      [push('octo/alpha', 2), push('octo/beta', 1)],
      [merged('octo/alpha', 7)],
      [push('octo/gamma', 4), merged('octo/beta', 2)],
      [push('octo/delta', 1)],
      [push('octo/beta', 5)],
      [push('octo/alpha', 1), merged('octo/gamma', 9)],
    ];
    for (const [i, events] of week.entries()) await recapOn(ctx, 7 - i, events);
    expect(ctx.recapMessenger.embeds).toHaveLength(7);

    ctx.at(SUNDAY);
    await ctx.report.report();

    expect(ctx.messenger.sent).toHaveLength(1);
    expect(ctx.messenger.sent[0]?.split('\n')).toEqual([
      '**Bilan de la semaine, du 20 au 26 décembre**',
      '- Commits : 17',
      '- PR fusionnées : 3',
      '- Dépôts les plus actifs : octo/alpha (6), octo/beta (6), octo/gamma (4)',
    ]);
  });

  it('le récap du jour du bilan compte dans le bilan suivant, jamais deux fois', async () => {
    const ctx = setup();
    await recapOn(ctx, 0, [push('octo/alpha', 5)]); // dimanche 27, 21 h : après le bilan
    ctx.at(SUNDAY);
    await ctx.report.report();
    expect(ctx.messenger.sent).toEqual([QUIET_WEEK]);
    ctx.at(new Date(SUNDAY.getTime() + 7 * DAY));
    await ctx.report.report();
    expect(ctx.messenger.sent[1]).toContain('- Commits : 5');
  });

  it('un jour sans récap compte zéro', async () => {
    const ctx = setup();
    await recapOn(ctx, 7, [push('octo/alpha', 2)]);
    await recapOn(ctx, 1, [push('octo/alpha', 3)]);
    ctx.at(SUNDAY);
    await ctx.report.report();
    expect(ctx.messenger.sent[0]).toContain('- Commits : 5');
  });

  it('aucun contact : la section contacts est absente ; avec des contacts : présente', async () => {
    const ctx = setup();
    await recapOn(ctx, 2, [push('octo/alpha', 1)]);
    ctx.at(SUNDAY);
    await ctx.report.report();
    expect(ctx.messenger.sent[0]).not.toContain('contact');
    await ctx.counters.increment('2026-12-25', 'contacts', 2);
    await ctx.report.report();
    expect(ctx.messenger.sent[1]).toContain('- Messages de contact : 2');
  });

  it('rien du tout : une ligne « Semaine calme »', async () => {
    const { report, messenger } = setup();
    await report.report();
    expect(messenger.sent).toEqual(['Semaine calme']);
  });

  it(`purge : le jour J-15 est supprimé, J-${String(KEPT_DAYS)} est gardé`, async () => {
    const ctx = setup();
    await ctx.counters.increment('2026-12-12', 'commits', 1); // J-15
    await ctx.counters.increment('2026-12-13', 'commits', 1); // J-14
    await ctx.counters.increment('2026-12-20', 'commits', 1); // dans la semaine
    ctx.at(SUNDAY);
    await ctx.report.report();
    expect(ctx.state.deletes).toEqual(['weekly:2026-12-12']);
    expect(ctx.state.values.has('weekly:2026-12-13')).toBe(true);
    expect(ctx.state.values.has('weekly:2026-12-20')).toBe(true);
  });

  it('les journaux ne contiennent que des nombres : ni dépôt, ni titre, ni message', async () => {
    const ctx = setup();
    await recapOn(ctx, 3, [push('octo/prive-secret', 2), merged('octo/prive-secret', 1)]);
    ctx.at(SUNDAY);
    await ctx.report.report();
    const logged = JSON.stringify(ctx.logger.entries);
    expect(logged).not.toMatch(/prive-secret|Titre de PR|message de commit/);
    expect(
      ctx.logger.entries.find((e) => e.message === 'bilan de la semaine envoyé')?.context,
    ).toEqual({ commits: 2, mergedPrs: 1, contacts: 0, stars: 0, repos: 1, sites: 0 });
    // Le store ne garde que des nombres et des noms de dépôts.
    const stored = [...ctx.state.values.values()].join(' ');
    expect(stored).not.toMatch(/Titre de PR|message de commit/);
  });

  it('autour de minuit UTC : le bilan prend les 7 jours de Paris, pas d’UTC', async () => {
    const ctx = setup();
    // Samedi 26 décembre, 23:30 à Paris = 22:30 UTC : compte pour le 26.
    await ctx.counters.increment('2026-12-26', 'contacts', 1);
    // Dimanche 27 à 00:30 à Paris = samedi 26 à 23:30 UTC : le bilan du 27 commence à J-1 = 26.
    ctx.at(new Date('2026-12-26T23:30:00Z'));
    await ctx.report.report();
    expect(ctx.messenger.sent[0]).toContain('du 20 au 26 décembre');
    expect(ctx.messenger.sent[0]).toContain('- Messages de contact : 1');
  });

  it('fenêtre du dimanche précédent au samedi : une activité du dimanche compte une seule fois, dans le bilan suivant', async () => {
    const ctx = setup();
    // Dimanche 27, 10 h à Paris, avant le bilan de 20 h.
    await ctx.counters.increment('2026-12-27', 'commits', 4);
    const sundays = [0, 7, 14].map((weeks) => new Date(SUNDAY.getTime() + weeks * DAY));
    for (const sunday of sundays) {
      ctx.at(sunday);
      await ctx.report.report();
    }
    expect(ctx.messenger.sent.map((text) => text.split('\n'))).toEqual([
      [QUIET_WEEK],
      ['**Bilan de la semaine, du 27 décembre au 2 janvier**', '- Commits : 4'],
      [QUIET_WEEK],
    ]);
  });

  it('les dates affichées sont exactement la fenêtre comptée', async () => {
    const ctx = setup();
    // Un poids par jour : la somme dit quels jours ont été comptés.
    await ctx.counters.increment('2026-12-19', 'contacts', 1); // samedi d'avant : hors fenêtre
    await ctx.counters.increment('2026-12-20', 'contacts', 2); // premier jour affiché
    await ctx.counters.increment('2026-12-26', 'contacts', 4); // dernier jour affiché
    await ctx.counters.increment('2026-12-27', 'contacts', 8); // jour du bilan : hors fenêtre
    ctx.at(SUNDAY);
    await ctx.report.report();
    expect(ctx.messenger.sent[0]?.split('\n')).toEqual([
      '**Bilan de la semaine, du 20 au 26 décembre**',
      '- Messages de contact : 6',
    ]);
  });

  it('sites et étoiles : disponibilité sur 7 jours, une ligne par site, étoiles additionnées', async () => {
    const ctx = setup();
    // Vérifié toutes les 5 min (288 par jour), en panne 1 h (12 échecs) le mardi 22.
    for (const day of daysEndingAtSaturday()) {
      await ctx.counters.increment(day, 'siteChecks:demo-a', 288);
      await ctx.counters.increment(day, 'siteUp:demo-a', day === '2026-12-22' ? 276 : 288);
      await ctx.counters.increment(day, 'siteChecks:demo-b', 288);
      await ctx.counters.increment(day, 'siteUp:demo-b', 288);
    }
    await ctx.counters.increment('2026-12-21', 'stars', 2);
    await ctx.counters.increment('2026-12-24', 'stars', 1);
    ctx.at(SUNDAY);
    await ctx.report.report();
    expect(ctx.messenger.sent[0]?.split('\n')).toEqual([
      '**Bilan de la semaine, du 20 au 26 décembre**',
      '- Étoiles : 3 nouvelles étoiles',
      '- Sites :',
      '  - demo\\-a : 99,4 %',
      '  - demo\\-b : 100,0 %',
    ]);
    expect(
      ctx.logger.entries.find((e) => e.message === 'bilan de la semaine envoyé')?.context,
    ).toEqual({ commits: 0, mergedPrs: 0, contacts: 0, stars: 3, repos: 0, sites: 2 });
  });

  it('aucune vérification ni étoile : ni section « Sites » ni ligne « Étoiles »', async () => {
    const ctx = setup();
    await ctx.counters.increment('2026-12-23', 'commits', 1);
    ctx.at(SUNDAY);
    await ctx.report.report();
    expect(ctx.messenger.sent[0]).not.toMatch(/Sites|toile/);
  });

  it('purge en échec : avertissement avec le code, le bilan est déjà parti', async () => {
    const state = new InMemoryStateStore();
    state.keys = () => Promise.reject(Object.assign(new Error('disque'), { code: 'EIO' }));
    const messenger = new FakeMessenger();
    const logger = new FakeLogger();
    const report = new WeeklyReport({
      counters: new DailyCounters(state),
      messenger,
      config: { cron: '0 20 * * 0', timezone: TZ },
      logger,
      now: () => SUNDAY,
    });
    await report.report();
    expect(messenger.sent).toEqual([QUIET_WEEK]);
    expect(logger.byLevel('warn')[0]?.context).toEqual({ code: 'EIO' });
  });
});
