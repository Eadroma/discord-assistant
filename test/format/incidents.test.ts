import { describe, expect, it } from 'vitest';
import {
  formatIncidentOpened,
  formatIncidentResolved,
  safeTitle,
} from '../../src/format/incidents.js';

const INCIDENT = {
  id: 'abcd1234',
  name: 'Incident with Actions',
  status: 'investigating',
  shortlink: 'https://stspg.io/abcd1234',
  components: ['br0l2tvcx85d'],
};

describe('format/incidents', () => {
  it('DM d’ouverture : service, titre, lien sans aperçu', () => {
    expect(formatIncidentOpened('github', INCIDENT)).toBe(
      '**Incident GitHub** : Incident with Actions\n<https://stspg.io/abcd1234>',
    );
  });

  it('DM de résolution, avec ou sans titre', () => {
    const link = 'https://www.vercel-status.com/incidents/abcd1234';
    expect(formatIncidentResolved('vercel', link, 'CDN lent')).toBe(
      `**Incident Vercel résolu** : CDN lent\n<${link}>`,
    );
    expect(formatIncidentResolved('discord', link, undefined)).toBe(
      `**Incident Discord résolu**\n<${link}>`,
    );
  });

  it('safeTitle échappe la mise en forme et les mentions', () => {
    expect(safeTitle('**gras** @everyone <@123> [x](y)')).toBe(
      '\\*\\*gras\\*\\* \\@everyone \\<\\@123\\> \\[x\\]\\(y\\)',
    );
  });

  it('safeTitle coupe « :// » par une espace sans chasse et met le titre sur une ligne', () => {
    expect(safeTitle('voir\nhttps://evil.example/a')).toBe('voir https:\u200b//evil.example/a');
    expect(safeTitle('a://b http://c')).toBe('a:\u200b//b http:\u200b//c');
    expect(safeTitle('https://x')).not.toContain('://');
  });

  it('safeTitle tronque un titre trop long', () => {
    const title = safeTitle('a'.repeat(500));
    expect(title).toHaveLength(200);
    expect(title.endsWith('…')).toBe(true);
  });
});
