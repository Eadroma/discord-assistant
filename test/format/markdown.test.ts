import { describe, expect, it } from 'vitest';
import { escapeMarkdown } from '../../src/format/markdown.js';

describe('escapeMarkdown', () => {
  it('neutralise la mise en forme Discord', () => {
    expect(escapeMarkdown('**gras** [lien](x) `code`')).toBe(
      '\\*\\*gras\\*\\* \\[lien\\]\\(x\\) \\`code\\`',
    );
  });

  it('neutralise mentions, chevrons, spoilers, titres et listes', () => {
    expect(escapeMarkdown('@everyone <@1> ||x|| # t - l _i_ ~~b~~ \\')).toBe(
      '\\@everyone \\<\\@1\\> \\|\\|x\\|\\| \\# t \\- l \\_i\\_ \\~\\~b\\~\\~ \\\\',
    );
  });

  it('laisse un texte ordinaire intact', () => {
    expect(escapeMarkdown('Réunion, salle 2 : 9h')).toBe('Réunion, salle 2 : 9h');
  });
});
