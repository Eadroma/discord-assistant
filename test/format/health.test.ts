import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { formatHealthReport, HEALTH_HEADER, STATE_HEADER } from '../../src/format/health.js';
import { FakeLogger } from '../doubles/FakeLogger.js';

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

  it('STATUS_URL posée mais incorrecte : « invalide », pas « manque »', () => {
    const { incomplete } = loadConfig(
      {
        DISCORD_TOKEN: 'fake-discord-token',
        OWNER_USER_ID: '100000000000000001',
        STATUS_URL: 'http://status.example.invalid/api/status',
      },
      new FakeLogger(),
    );
    expect(formatHealthReport(incomplete, [])).toBe(
      [`**${HEALTH_HEADER}**`, '- `sites` : configuration invalide (`STATUS_URL`)'].join('\n'),
    );
  });

  it('état gardé en mémoire : paragraphe à part, seul ou après les modules', () => {
    const alone = formatHealthReport([], [], undefined, 'EACCES');
    expect(alone).toMatch(new RegExp(`^\\*\\*${STATE_HEADER}\\*\\*\\n.*STATE_DIR.*EACCES`));
    expect(alone).not.toContain(HEALTH_HEADER);
    const both = formatHealthReport([], [{ name: 'calendar', code: 'x' }], undefined, 'EACCES');
    expect(both).toBe(
      `**${HEALTH_HEADER}**\n- \`calendar\` : échec du démarrage (\`x\`)\n\n${alone ?? ''}`,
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
