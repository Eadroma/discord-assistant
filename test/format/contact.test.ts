import { describe, expect, it } from 'vitest';
import {
  CONTACT_HEADER,
  formatContactMessage,
  type ContactMessage,
} from '../../src/format/contact.js';
import { splitMessage } from '../../src/format/split.js';

// Valeurs factices : aucun vrai nom, e-mail ni id.
const URL = 'https://discord.com/channels/400000000000000004/200000000000000002/500000000000000005';
const AT = new Date('2026-12-25T13:05:00Z');

function message(fields: Partial<ContactMessage>): ContactMessage {
  return { content: '', embeds: [], url: URL, createdAt: AT, ...fields };
}

describe('formatContactMessage', () => {
  it('met en forme un message simple : en-tête daté en TZ, contenu, lien', () => {
    expect(formatContactMessage(message({ content: 'Bonjour !' }), 'Europe/Paris')).toBe(
      `**${CONTACT_HEADER}** · 25/12/2026 14:05\n\nBonjour !\n\n${URL}`,
    );
    expect(formatContactMessage(message({ content: 'Bonjour !' }), 'UTC')).toContain(
      '25/12/2026 13:05',
    );
  });

  it('ajoute le titre, la description et les champs des embeds', () => {
    const text = formatContactMessage(
      message({
        embeds: [
          {
            title: 'Formulaire',
            description: 'Un projet à discuter',
            fields: [
              { name: 'Nom', value: 'Personne Exemple' },
              { name: 'E-mail', value: 'personne@example.com' },
              { name: ' ', value: ' ' },
            ],
          },
        ],
      }),
      'UTC',
    );
    expect(text).toBe(
      [
        `**${CONTACT_HEADER}** · 25/12/2026 13:05`,
        '**Formulaire**\nUn projet à discuter\nNom : Personne Exemple\nE-mail : personne@example.com',
        URL,
      ].join('\n\n'),
    );
  });

  it('garde un message de plus de 2000 caractères entier, découpable par splitMessage', () => {
    const content = 'mot '.repeat(800).trim();
    const text = formatContactMessage(message({ content }), 'UTC');
    expect(text).toContain(content);
    expect(text?.endsWith(URL)).toBe(true);
    const chunks = splitMessage(text ?? '');
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 2000)).toBe(true);
  });

  it('neutralise @everyone et @here, même dans un embed', () => {
    const text = formatContactMessage(
      message({
        content: '@everyone regardez',
        embeds: [{ title: '@here', description: null, fields: [] }],
      }),
      'UTC',
    );
    expect(text).not.toMatch(/@everyone|@here/);
    expect(text).toContain('@\u200beveryone regardez');
    expect(text).toContain('@\u200bhere');
  });

  it('renvoie undefined sans contenu ni texte d’embed', () => {
    expect(formatContactMessage(message({}), 'UTC')).toBeUndefined();
    expect(
      formatContactMessage(
        message({ content: '  ', embeds: [{ title: null, description: '', fields: [] }] }),
        'UTC',
      ),
    ).toBeUndefined();
  });
});
