import { describe, expect, it } from 'vitest';
import { formatHealthReport, HEALTH_HEADER } from '../../src/format/health.js';

describe('formatHealthReport', () => {
  it('ne renvoie rien sans module désactivé', () => {
    expect(formatHealthReport([], [])).toBeUndefined();
  });

  it('liste les sections incomplètes puis les échecs de démarrage, en code inline', () => {
    const text = formatHealthReport(
      [{ module: 'github', missing: ['GITHUB_TOKEN'] }],
      [{ name: 'calendar', code: 'ECONNRESET' }],
    );
    expect(text).toBe(
      [
        `**${HEALTH_HEADER}**`,
        '- `github` : configuration incomplète, manque `GITHUB_TOKEN`',
        '- `calendar` : échec du démarrage (`ECONNRESET`)',
      ].join('\n'),
    );
  });

  it('sépare plusieurs variables manquantes', () => {
    const text = formatHealthReport(
      [{ module: 'calendar', missing: ['GOOGLE_CALENDAR_ID', 'GOOGLE_APPLICATION_CREDENTIALS'] }],
      [],
    );
    expect(text).toContain('`GOOGLE_CALENDAR_ID`, `GOOGLE_APPLICATION_CREDENTIALS`');
  });
});
