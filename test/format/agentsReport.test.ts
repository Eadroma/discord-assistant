import { describe, expect, it } from 'vitest';
import {
  formatAgentsReport,
  formatDuration,
  median,
  NO_AGENT_PRS,
  type AgentsReport,
} from '../../src/format/agentsReport.js';

const EMPTY = { merged: 0, closedUnmerged: 0, rewritten: 0, measured: 0 };

function report(overrides: Partial<AgentsReport> = {}): AgentsReport {
  return {
    weekStart: '2026-12-14',
    total: { merged: 3, closedUnmerged: 1, rewritten: 2, measured: 3 },
    medianMergeMs: 3 * 60 * 60 * 1000 + 20 * 60 * 1000,
    byRepo: [{ repo: 'octo/mon_depot', merged: 3, closedUnmerged: 1, rewritten: 2, measured: 3 }],
    truncated: false,
    ...overrides,
  };
}

describe('median', () => {
  it('rend undefined pour une liste vide', () => {
    expect(median([])).toBeUndefined();
  });
  it('prend la valeur du milieu pour un nombre impair', () => {
    expect(median([5, 1, 3])).toBe(3);
  });
  it('prend la moyenne des deux du milieu pour un nombre pair', () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe('formatDuration', () => {
  it('écrit minutes, heures et jours', () => {
    expect(formatDuration(45 * 60_000)).toBe('45 min');
    expect(formatDuration(3 * 3_600_000)).toBe('3 h');
    expect(formatDuration(3 * 3_600_000 + 5 * 60_000)).toBe('3 h 05');
    expect(formatDuration(52 * 3_600_000)).toBe('2 j 4 h');
    expect(formatDuration(48 * 3_600_000)).toBe('2 j');
  });
});

describe('formatAgentsReport', () => {
  it('donne les chiffres de la semaine et le détail par dépôt échappé', () => {
    expect(formatAgentsReport(report())).toBe(
      [
        '**PR des agents, semaine du 2026-12-14**',
        '- Fusionnées : 3',
        '- Fermées sans fusion : 1',
        '- Corrigées après ouverture (indicatif) : 2 sur 3 mesurées',
        '- Délai médian ouverture → fusion : 3 h 20',
        '',
        '**Par dépôt**',
        '- octo/mon\\_depot : 3 fusionnée(s), 1 fermée(s), 2 corrigée(s)',
      ].join('\n'),
    );
  });

  it('omet le délai médian sans PR fusionnée', () => {
    const text = formatAgentsReport(
      report({ total: { ...EMPTY, closedUnmerged: 1 }, medianMergeMs: undefined }),
    );
    expect(text).not.toContain('Délai médian');
  });

  it('écrit une ligne simple pour une semaine vide', () => {
    expect(formatAgentsReport(report({ total: EMPTY, byRepo: [], medianMergeMs: undefined }))).toBe(
      `**PR des agents, semaine du 2026-12-14**\n${NO_AGENT_PRS}`,
    );
  });

  it('prévient quand la recherche était incomplète, même sans PR trouvée', () => {
    expect(formatAgentsReport(report({ truncated: true }))).toContain('chiffres minorés');
    expect(
      formatAgentsReport(
        report({ total: EMPTY, byRepo: [], medianMergeMs: undefined, truncated: true }),
      ),
    ).toContain('chiffres minorés');
  });
});
