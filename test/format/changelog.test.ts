import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractChangelog, isNoVisibleChange } from '../../src/format/changelog.js';

const path = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));
const SCRIPT = path('../../.github/scripts/changelog-check.sh');
const TEMPLATE = readFileSync(path('../../.github/pull_request_template.md'), 'utf8');

/** Longueur du texte vu par le contrôle CI, ou `undefined` si la section est absente ou vide. */
function ciLength(body: string): number | undefined {
  const env = { PATH: process.env.PATH, BODY: body };
  const { stdout } = spawnSync('bash', [SCRIPT], { env, encoding: 'utf8' });
  if (/absente\.|vide\./.test(stdout)) return undefined;
  const length = /(\d+) caractères/.exec(stdout)?.[1];
  if (length === undefined) throw new Error(`sortie inattendue : ${stdout}`);
  return Number(length);
}

/** Vérifie le texte extrait, et que le contrôle CI lit la même chose. */
function expectChangelog(body: string, expected: string | undefined): void {
  expect(extractChangelog(body)).toBe(expected);
  expect(ciLength(body)).toBe(expected === undefined ? undefined : Array.from(expected).length);
}

// Mêmes cas que test/changelog-check.test.ts, chacun passé aussi au script du contrôle CI.
describe('extractChangelog : même règle que changelog-check.sh', () => {
  it.each([
    ['corps vide', ''],
    ['autres sections seulement', '## Quoi\nUn correctif.\n\n## Tests\nVerts.'],
    ['autre niveau de titre', '### Changelog\nUn correctif.'],
    ['titre qui commence pareil', '## Changelog technique\nUn correctif.'],
    ['titre dans un bloc de code (4 espaces)', '    ## Changelog\nUn correctif.'],
    ['espace insécable après le titre', '## Changelog\u00a0\nUn correctif.'],
    ['deux \\r après le titre', '## Changelog\r\r\nUn correctif.'],
    ['section entière en commentaire', '<!--\n## Changelog\nUn correctif.\n-->'],
    ['rien après le titre', '## Changelog'],
    ['lignes vides', '## Changelog\n\n  \n\t\n## Tests\nVerts.'],
    ['ponctuation seule', '## Changelog\n-\n\n---'],
    ['emoji seul', '## Changelog\n🎉'],
    ['modèle non rempli', TEMPLATE],
    ['modèle non rempli, en CRLF', TEMPLATE.replaceAll('\n', '\r\n')],
    [
      'commentaire sur plusieurs lignes',
      '## Changelog\n<!-- aide\n\n## Titre\nsuite -->\n## Tests\nOk',
    ],
    [
      'commentaire multiligne en CRLF',
      '## Changelog\r\n<!-- aide\r\nsuite\r\n-->\r\n## Tests\r\nOk',
    ],
    ['commentaire jamais fermé', '## Changelog\n<!-- aide\nUn correctif.'],
  ])('absente ou vide : %s', (_name, body) => {
    expectChangelog(body, undefined);
  });

  it.each([
    ['LF', '## Changelog\nAucun changement visible', 'Aucun changement visible'],
    [
      'CRLF',
      '## Quoi\r\nX\r\n\r\n## Changelog\r\n\r\nLe bot répond.\r\n\r\n## Tests\r\nY',
      'Le bot répond.',
    ],
    ['modèle rempli', `${TEMPLATE}\nLe bot répond.\n`, 'Le bot répond.'],
    [
      'texte autour des commentaires',
      '## Changelog\n<!-- a --> Le bot <!-- b\nc --> répond.',
      'Le bot\nrépond.',
    ],
    [
      '« <!-- » cité avant la section',
      '## Quoi\nGère `<!--`.\n\n## Changelog\nLe bot répond.',
      'Le bot répond.',
    ],
    ['sous-titre gardé', '## Changelog\n### Bot\nLe bot répond.', '### Bot\nLe bot répond.'],
    ['espaces autour du titre', '##   Changelog  \nLe bot répond.', 'Le bot répond.'],
    ['titre en minuscules', '## changelog\nLe bot répond.', 'Le bot répond.'],
    ['titre en majuscules, CRLF', '## CHANGELOG \r\nLe bot répond.\r\n', 'Le bot répond.'],
    ['espaces avant et après le titre', '  ## Changelog  \nLe bot répond.', 'Le bot répond.'],
    ['titre suivant décalé', '## Changelog\nUn.\n   ## Tests\nVerts.', 'Un.'],
    ['« ## » en bloc de code gardé', '## Changelog\nUn.\n    ## x', 'Un.\n## x'],
    ['deuxième section ignorée', '## Changelog\nUn.\n## Changelog\nDeux.', 'Un.'],
  ])('remplie : %s', (_name, body, expected) => {
    expectChangelog(body, expected);
  });

  it.each([
    ['signature', '🤖 Generated with [Claude Code](https://claude.com/claude-code)'],
    ['co-auteur', 'Co-Authored-By: Exemple <exemple@example.com>'],
    ['co-auteur, casse de GitHub', 'Co-authored-by: Exemple <exemple@example.com>'],
  ])("ignore une ligne d'attribution : %s", (_name, line) => {
    expectChangelog(`## Changelog\n\n${line}\n`, undefined);
    expectChangelog(`${TEMPLATE}\n${line}`.replaceAll('\n', '\r\n'), undefined);
    expectChangelog(`## Changelog\nLe bot répond.\n\n${line}\n`, 'Le bot répond.');
  });

  // Mêmes cas que .github/scripts/changelog-update_test.sh.
  it.each([
    'Closes #86',
    'closed #86',
    'FIXES: #12',
    'Fix #12, #13',
    'Resolves #1, closes #2',
    'Refs #3 #4,',
    'Closes Eadroma/autre#4',
    'Fixes #1, #2, #3',
    'Closes #12.',
    'Closes #12 ;',
    '- Closes #12',
    '* Fixes #1, #2.',
    '+\tRefs #3',
  ])('ignore une ligne de références : %s', (line) => {
    expectChangelog(`## Changelog\n${line}\n`, undefined);
    expectChangelog(`## Changelog\r\nLe bot répond.\r\n  ${line}  \r\n`, 'Le bot répond.');
    expectChangelog(`## Changelog\n${line}\nLe bot répond.`, 'Le bot répond.');
    const none = extractChangelog(`## Changelog\nAucun changement visible.\n${line}`);
    expect(isNoVisibleChange(none ?? '')).toBe(true);
  });

  it.each([
    'Corrige le bug #12 du récap.',
    'Closes #86 et le reste.',
    'Fixes 12',
    '#12',
    'Suite de #12',
    'Closes #12a',
    'Closes\u00a0#12',
    'Prefix #12',
    'Closes ＃1',
    'Le récap se répare seul (#12)',
    'Le récap se répare seul. Closes #12',
    '- Corrige le bug #12.',
    '- #12',
    '-Closes #12',
    'Closes #1. Closes #2',
  ])('garde une ligne qui dit autre chose : %s', (line) => {
    expectChangelog(`## Changelog\n${line}`, line);
  });

  it('compte les mêmes caractères que le contrôle CI, à la limite et au-delà', () => {
    const other = 'x'.repeat(400);
    const wrap = (text: string): string =>
      `## Quoi\n${other}\n## Changelog\n<!-- ${other} -->\n${text}\r\n## Tests\n${other}`;
    for (const text of ['é'.repeat(300), `a${'🎉'.repeat(299)}`, 'é'.repeat(301)]) {
      expectChangelog(wrap(text), text);
    }
  });

  it('texte hostile : rendu tel quel, à échapper par l’appelant', () => {
    const hostile = '$(touch pwned) `x` "; \' \\ *\n::error::pirate';
    expectChangelog(`## Changelog\n${hostile}`, hostile);
  });
});

describe('isNoVisibleChange', () => {
  it.each([
    'Aucun changement visible',
    'Aucun changement visible.',
    'AUCUN  changement\nvisible .',
    'aucun changement visible',
  ])('oui : %j', (text) => {
    expect(isNoVisibleChange(text)).toBe(true);
  });

  it.each(['Aucun changement visible sauf le titre.', 'Le bot répond.', ''])('non : %j', (text) => {
    expect(isNoVisibleChange(text)).toBe(false);
  });
});
