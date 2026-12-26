import { describe, expect, it } from 'vitest';
import { formatWeeklyReport, QUIET_WEEK, type WeeklyTotals } from '../../src/format/weekly.js';

const EMPTY: WeeklyTotals = {
  from: '2026-12-20',
  to: '2026-12-26',
  commits: 0,
  mergedPrs: 0,
  topRepos: [],
  contacts: 0,
  stars: 0,
};

describe('formatWeeklyReport', () => {
  it('toutes les sections', () => {
    const text = formatWeeklyReport({
      ...EMPTY,
      commits: 42,
      mergedPrs: 3,
      topRepos: [
        { repo: 'octo/alpha', commits: 20 },
        { repo: 'octo/beta', commits: 12 },
        { repo: 'octo/gamma', commits: 10 },
      ],
      contacts: 2,
    });
    expect(text.split('\n')).toEqual([
      '**Bilan de la semaine, du 20 au 26 décembre**',
      '- Commits : 42',
      '- PR fusionnées : 3',
      '- Dépôts les plus actifs : octo/alpha (20), octo/beta (12), octo/gamma (10)',
      '- Messages de contact : 2',
    ]);
  });

  it('une section à zéro est omise : aucun contact, pas de ligne de contacts', () => {
    const text = formatWeeklyReport({
      ...EMPTY,
      commits: 1,
      topRepos: [{ repo: 'a/b', commits: 1 }],
    });
    expect(text).not.toContain('contact');
    expect(text).not.toContain('PR fusionnées');
    expect(text.split('\n')).toHaveLength(3);
  });

  it('seulement des contacts', () => {
    expect(formatWeeklyReport({ ...EMPTY, contacts: 1 }).split('\n')).toEqual([
      '**Bilan de la semaine, du 20 au 26 décembre**',
      '- Messages de contact : 1',
    ]);
  });

  it('tout est vide : une seule ligne « Semaine calme »', () => {
    expect(formatWeeklyReport(EMPTY)).toBe(QUIET_WEEK);
    expect(QUIET_WEEK).toBe('Semaine calme');
  });

  it('semaine à cheval sur deux mois', () => {
    expect(
      formatWeeklyReport({ ...EMPTY, from: '2026-12-28', to: '2027-01-03', contacts: 1 }),
    ).toContain('du 28 décembre au 3 janvier');
  });

  it('semaine à cheval sur deux années : en-tête complet', () => {
    expect(
      formatWeeklyReport({ ...EMPTY, from: '2026-12-30', to: '2027-01-05', commits: 1 }).split(
        '\n',
      )[0],
    ).toBe('**Bilan de la semaine, du 30 décembre au 5 janvier**');
  });

  it('section « Sites » : 2016 vérifications dont 12 échecs donnent 99,4 %', () => {
    const text = formatWeeklyReport({
      ...EMPTY,
      sites: [
        { id: 'demo-a', checks: 2016, up: 2004 },
        { id: 'demo-b', checks: 2016, up: 2016 },
      ],
    });
    expect(text.split('\n')).toEqual([
      '**Bilan de la semaine, du 20 au 26 décembre**',
      '- Sites :',
      '  - demo\\-a : 99,4 %',
      '  - demo\\-b : 100,0 %',
    ]);
  });

  it.each([
    [99_404, 100_000, '99,4'],
    [9_996, 10_000, '100,0'],
    [0, 12, '0,0'],
    [2, 3, '66,7'],
  ])('arrondi à une décimale, virgule : %i / %i → %s %%', (up, checks, shown) => {
    expect(formatWeeklyReport({ ...EMPTY, sites: [{ id: 'demo-a', checks, up }] })).toContain(
      `  - demo\\-a : ${shown} %`,
    );
  });

  it('site sans vérification : sa ligne est absente ; aucun site vérifié : pas de section', () => {
    const one = formatWeeklyReport({
      ...EMPTY,
      sites: [
        { id: 'demo-a', checks: 0, up: 0 },
        { id: 'demo-b', checks: 10, up: 10 },
      ],
    });
    expect(one).not.toContain('demo-a');
    expect(one).toContain('  - demo\\-b : 100,0 %');
    expect(formatWeeklyReport({ ...EMPTY, sites: [{ id: 'demo-a', checks: 0, up: 0 }] })).toBe(
      QUIET_WEEK,
    );
  });

  it('plus de succès que de vérifications (état abîmé) : borné à 100 %', () => {
    expect(
      formatWeeklyReport({ ...EMPTY, sites: [{ id: 'demo-a', checks: 10, up: 12 }] }),
    ).toContain('  - demo\\-a : 100,0 %');
  });

  it('étoiles : « 3 nouvelles étoiles », « 1 nouvelle étoile », aucune : ligne absente', () => {
    expect(formatWeeklyReport({ ...EMPTY, stars: 3 }).split('\n')).toEqual([
      '**Bilan de la semaine, du 20 au 26 décembre**',
      '- Étoiles : 3 nouvelles étoiles',
    ]);
    expect(formatWeeklyReport({ ...EMPTY, stars: 1 })).toContain('- Étoiles : 1 nouvelle étoile');
    expect(formatWeeklyReport({ ...EMPTY, commits: 1 })).not.toContain('toile');
  });

  it('échappe les ids de sites', () => {
    expect(
      formatWeeklyReport({ ...EMPTY, sites: [{ id: 'demo_a_', checks: 1, up: 1 }] }),
    ).toContain('demo\\_a\\_ : 100,0 %');
  });

  it('échappe les noms de dépôts', () => {
    const text = formatWeeklyReport({
      ...EMPTY,
      topRepos: [{ repo: 'octo/__init__', commits: 1 }],
    });
    expect(text).toContain('octo/\\_\\_init\\_\\_ (1)');
  });
});
