import { describe, expect, it } from 'vitest';
import { formatWeeklyReport, QUIET_WEEK, type WeeklyTotals } from '../../src/format/weekly.js';

const EMPTY: WeeklyTotals = {
  from: '2026-12-20',
  to: '2026-12-26',
  commits: 0,
  mergedPrs: 0,
  topRepos: [],
  contacts: 0,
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

  it('échappe les noms de dépôts', () => {
    const text = formatWeeklyReport({
      ...EMPTY,
      topRepos: [{ repo: 'octo/__init__', commits: 1 }],
    });
    expect(text).toContain('octo/\\_\\_init\\_\\_ (1)');
  });
});
