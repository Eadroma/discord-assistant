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
  const FAKE_SECRET = 'jeton-factice-0000';

  it("garde le nom d'une erreur sans code, jamais son message", () => {
    const error = new TypeError(`échec de GET /x?token=${FAKE_SECRET}`);
    const described = describeError(error);
    expect(described).toBe('TypeError');
    expect(described).not.toContain(FAKE_SECRET);
  });

  it("garde le nom et le code d'une erreur, jamais son message", () => {
    const error = Object.assign(new Error(`Authorization: Bearer ${FAKE_SECRET}`), {
      code: 'ECONNRESET',
    });
    expect(describeError(error)).toBe('Error [ECONNRESET]');
    expect(describeError(Object.assign(new Error(FAKE_SECRET), { code: 50007 }))).toBe(
      'Error [50007]',
    );
  });

  it('ne journalise pas le message à travers le logger', () => {
    const { logger, lines } = capture();
    const error = Object.assign(new RangeError(`secret ${FAKE_SECRET}`), { code: 'E_FAKE' });
    logger.error('échec', { error: describeError(error) });
    expect(lines[0]?.[1]).toContain('error="RangeError [E_FAKE]"');
    expect(lines[0]?.[1]).not.toContain(FAKE_SECRET);
  });

  it("résume une valeur qui n'est pas une Error sans la recopier", () => {
    expect(describeError(`texte avec ${FAKE_SECRET}`)).toBe('erreur non standard');
    expect(describeError({ secret: FAKE_SECRET })).toBe('erreur non standard');
    expect(describeError({ code: 'ENOENT', message: FAKE_SECRET })).toBe(
      'erreur non standard [ENOENT]',
    );
    expect(describeError({ code: { nested: FAKE_SECRET } })).toBe('erreur non standard');
    expect(describeError(undefined)).toBe('erreur non standard');
  });

  it("ignore un code qui n'a pas une forme courte et sans espace", () => {
    const withCode = (code: unknown) => Object.assign(new Error(FAKE_SECRET), { code });
    expect(describeError(withCode('ECONNRESET'))).toBe('Error [ECONNRESET]');
    expect(describeError(withCode(50007))).toBe('Error [50007]');
    expect(describeError(withCode('A'.repeat(40)))).toBe(`Error [${'A'.repeat(40)}]`);
    expect(describeError(withCode('A'.repeat(41)))).toBe('Error');
    expect(describeError(withCode('E_X\nfaux journal'))).toBe('Error');
    expect(describeError(withCode(`Bearer ${FAKE_SECRET}`))).toBe('Error');
    expect(describeError(withCode(''))).toBe('Error');
  });
});
