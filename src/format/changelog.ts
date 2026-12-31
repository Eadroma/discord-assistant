/** Lignes d'attribution, souvent en fin de description : elles ne remplissent pas la section. */
const ATTRIBUTION = /^(?:🤖 Generated with|[Cc]o-[Aa]uthored-[Bb]y:)/u;
/**
 * Ligne entière faite de références de ticket (« Closes #1 », « - Fixes #2, #3. »), lue par GitHub pour
 * fermer les tickets. Même motif que `REFS` dans `changelog-check.sh`.
 */
const REF = '([a-z0-9_.-]+/[a-z0-9_.-]+)?#[0-9]+';
const WORD = '(close[sd]?|fix(e[sd])?|resolve[sd]?|refs?):?[ \\t]+';
const REFS = new RegExp(`^([-*+][ \\t]+)?${WORD}${REF}([ \\t,]+(${WORD})?${REF})*[ \\t,.;]*$`, 'i');
/** Titre de niveau 2 : 3 espaces au plus devant, comme en Markdown (à 4, c'est un bloc de code). */
const HEADING = /^ {0,3}## /;
const CHANGELOG = /^ {0,3}## [ \t]*changelog[ \t]*\r?$/i;
const OPEN = '<!--';
const CLOSE = '-->';

/**
 * Texte de la section `## Changelog` (casse et espaces autour ignorés) d'une description de PR,
 * jusqu'au `## ` suivant, sans commentaires HTML, lignes d'attribution ni lignes de références de
 * ticket ; `undefined` si elle est absente ou vide.
 * Même règle que `.github/scripts/changelog-check.sh` (contrôle CI) : `test/format/changelog.test.ts`
 * compare les deux. Seule source côté TypeScript. Texte de tiers : à échapper avant affichage.
 */
export function extractChangelog(body: string): string | undefined {
  const kept: string[] = [];
  let inSection = false;
  let inComment = false;

  for (let line of body.split('\n')) {
    if (inComment) {
      const end = line.indexOf(CLOSE);
      if (end < 0) continue;
      line = line.slice(end + CLOSE.length);
      inComment = false;
    }
    for (let start = line.indexOf(OPEN); start >= 0; start = line.indexOf(OPEN)) {
      const before = line.slice(0, start);
      const end = line.indexOf(CLOSE, start + OPEN.length);
      if (end >= 0) {
        line = before + line.slice(end + CLOSE.length);
      } else if (inSection || before.trim() === '') {
        line = before;
        inComment = true;
      } else {
        break; // « <!-- » cité au milieu d'une phrase, hors de la section : pas un commentaire
      }
    }

    if (HEADING.test(line)) {
      if (inSection) break;
      inSection = CHANGELOG.test(line);
      continue;
    }
    const text = line.trim();
    if (inSection && text !== '' && !ATTRIBUTION.test(text) && !REFS.test(text)) kept.push(text);
  }

  const text = kept.join('\n');
  return /[\p{L}\p{N}]/u.test(text) ? text : undefined;
}

/**
 * Login de Dependabot. Ses PR n'ont pas de section à remplir : `.github/workflows/changelog.yml` les
 * exempte, et le récap les compte « sans changement visible ». Un compte ne peut pas prendre ce nom
 * (crochets interdits dans un login).
 */
export const DEPENDABOT = 'dependabot[bot]';

/** « Aucun changement visible » : casse, espaces et point final ignorés. */
export function isNoVisibleChange(changelog: string): boolean {
  return /^aucun changement visible ?\.?$/i.test(changelog.replace(/\s+/g, ' ').trim());
}
