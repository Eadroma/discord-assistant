import { describe, expect, it } from 'vitest';
import { ConsoleLogger, describeError, type LogLevel } from '../../src/core/Logger.js';

function capture() {
  const lines: [LogLevel, string][] = [];
  const logger = new ConsoleLogger({
    write: (level, line) => lines.push([level, line]),
    now: () => new Date('2026-01-02T03:04:05.000Z'),
  });
  return { logger, lines };
}

describe('ConsoleLogger', () => {
  it('écrit heure ISO, niveau, préfixe du module et contexte plat', () => {
    const { logger, lines } = capture();
    logger.child('bot').child('contact').warn('module désactivé', { missing: 'X', count: 2 });
    expect(lines).toEqual([
      ['warn', '2026-01-02T03:04:05.000Z WARN [bot:contact] module désactivé missing="X" count=2'],
    ]);
  });

  it('garde une entrée sur une seule ligne', () => {
    const { logger, lines } = capture();
    logger.error('a\nb', { error: 'c\nd' });
    expect(lines[0]?.[1]).toBe('2026-01-02T03:04:05.000Z ERROR a\\nb error="c\\nd"');
  });
});

describe('describeError', () => {
  it('résume une erreur en chaîne', () => {
    expect(describeError(new TypeError('x'))).toBe('TypeError: x');
    expect(describeError('texte')).toBe('texte');
    expect(describeError({ secret: 'objet' })).toBe('erreur non standard');
  });
});
