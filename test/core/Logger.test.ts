import { describe, expect, it } from 'vitest';
import { ConsoleLogger, describeError, errorCode, type LogLevel } from '../../src/core/Logger.js';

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
    expect(describeError(withCode('A'.repeat(32)))).toBe(`Error [${'A'.repeat(32)}]`);
    expect(describeError(withCode('A'.repeat(33)))).toBe('Error');
    expect(describeError(withCode('E_X\nfaux journal'))).toBe('Error');
    expect(describeError(withCode(`Bearer ${FAKE_SECRET}`))).toBe('Error');
    expect(describeError(withCode(''))).toBe('Error');
  });
});

describe('errorCode (liste blanche)', () => {
  const withCode = (code: unknown) => Object.assign(new Error('x'), { code });

  it.each([
    'ECONNRESET',
    50013,
    '50013',
    'timeout',
    'network',
    'invalid-response',
    'permission-dependabot',
    'GITHUB_TOKEN',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'OWNER_USER_ID',
    'salon-invalide',
    'ERR_INVALID_URL',
    'EACCES',
    404,
    0,
    999999,
  ])('garde le code déjà utilisé %s', (code) => {
    expect(errorCode(withCode(code))).toBe(String(code));
  });

  // Faux jetons inventés, à la forme des vrais (préfixe + x).
  it.each([
    ['ghp_', `ghp_${'x'.repeat(28)}`],
    ['gho_', `gho_${'x'.repeat(28)}`],
    ['ghs_', `ghs_${'x'.repeat(28)}`],
    ['ghu_', `ghu_${'x'.repeat(28)}`],
    ['ghr_', `ghr_${'x'.repeat(28)}`],
    ['github_pat_', `github_pat_${'x'.repeat(21)}`],
    ['AIza', `AIza${'x'.repeat(28)}`],
    ['xox', `xoxb-${'x'.repeat(20)}`],
    ['sk-', `sk-${'x'.repeat(29)}`],
    ['GHP_ (casse)', `GHP_${'x'.repeat(28)}`],
  ])('refuse le préfixe de jeton %s, même de forme valide', (_prefix, code) => {
    expect(code.length).toBeLessThanOrEqual(32);
    expect(errorCode(withCode(code))).toBeUndefined();
  });

  it('refuse les formes sondées par le QA : ghp_ + 36 et AIza + 35 caractères', () => {
    expect(errorCode(withCode(`ghp_${'x'.repeat(36)}`))).toBeUndefined();
    expect(errorCode(withCode(`AIza${'x'.repeat(35)}`))).toBeUndefined();
  });

  it('refuse une chaîne de 33 caractères et garde celle de 32', () => {
    expect(errorCode(withCode(`E${'x'.repeat(32)}`))).toBeUndefined();
    expect(errorCode(withCode(`E${'x'.repeat(31)}`))).toBe(`E${'x'.repeat(31)}`);
  });

  it('refuse un nombre de 7 chiffres, négatif ou non entier', () => {
    expect(errorCode(withCode(1000000))).toBeUndefined();
    expect(errorCode(withCode('1000000'))).toBeUndefined();
    expect(errorCode(withCode(-1))).toBeUndefined();
    expect(errorCode(withCode(1.5))).toBeUndefined();
  });

  it('refuse un identifiant qui ne commence pas par une lettre', () => {
    expect(errorCode(withCode('_x'))).toBeUndefined();
    expect(errorCode(withCode('-x'))).toBeUndefined();
    expect(errorCode(withCode('.x'))).toBeUndefined();
    expect(errorCode(withCode('1a2b'))).toBeUndefined();
  });
});

describe('describeError (nom filtré)', () => {
  it('écrit Error si le nom contient un faux jeton', () => {
    const error = new Error('x');
    error.name = `ghp_${'x'.repeat(36)}`;
    expect(describeError(error)).toBe('Error');
    error.name = `AIza${'x'.repeat(28)}`;
    expect(describeError(error)).toBe('Error');
  });

  it("écrit Error si le nom n'a pas une forme sûre, et garde le code", () => {
    const error = Object.assign(new Error('x'), { code: 'ECONNRESET' });
    error.name = 'Erreur avec espaces et Bearer jeton';
    expect(describeError(error)).toBe('Error [ECONNRESET]');
  });

  it('retire le suffixe [n] de DiscordAPIError : le code n’est écrit qu’une fois', () => {
    const error = Object.assign(new Error('x'), { code: 50007 });
    error.name = 'DiscordAPIError[50007]';
    expect(describeError(error)).toBe('DiscordAPIError [50007]');
    // Le reste du nom passe toujours le contrôle ; un suffixe non numérique n'est pas retiré.
    error.name = `ghp_${'x'.repeat(20)}[50007]`;
    expect(describeError(error)).toBe('Error [50007]');
    error.name = 'DiscordAPIError[jeton]';
    expect(describeError(error)).toBe('Error [50007]');
  });

  it('garde les noms usuels', () => {
    expect(describeError(new TypeError('x'))).toBe('TypeError');
    const named = new Error('x');
    for (const name of ['ConfigError', 'GitHubError', 'AbortError', 'TimeoutError']) {
      named.name = name;
      expect(describeError(named)).toBe(name);
    }
  });
});
