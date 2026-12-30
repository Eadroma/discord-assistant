import { embedLength } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  ALERTS_PER_PAGE,
  alertsCustomId,
  commitTitle,
  formatAlertsPage,
  formatMainRed,
  MAX_ALERTS_PER_DAY,
  MAX_LINE,
  MAX_NOTIFIED_WORKFLOW,
  parseAlert,
  parseAlertsCustomId,
  safeLine,
  type Alert,
  type PrAlert,
  type RunAlert,
} from '../../src/format/alerts.js';

// Valeurs factices.
const PARIS = { date: '2026-12-31', page: 1, tz: 'Europe/Paris' };

function red(fields: Partial<RunAlert> = {}): RunAlert {
  return {
    kind: 'ci-red',
    repo: 'octo-user/projet',
    id: 42,
    at: Date.parse('2026-12-31T13:32:00Z'),
    workflow: 'Deploy',
    sha: 'a1b2c3d',
    title: 'fix: corrige le build',
    ...fields,
  };
}

function green(fields: Partial<PrAlert> = {}): PrAlert {
  return {
    kind: 'pr-green',
    repo: 'octo-user/demo',
    id: 83,
    at: Date.parse('2026-12-31T13:05:00Z'),
    title: 'Ajoute X',
    ...fields,
  };
}

const restored = () => red({ kind: 'ci-green' });

const describePage = (alerts: Alert[], page = 1) =>
  formatAlertsPage(alerts, { ...PARIS, page }).embed.description ?? '';

describe('formatAlertsPage', () => {
  it('rendu complet : titre, décompte, alertes, pied, couleur', () => {
    expect(formatAlertsPage([red(), green()], PARIS)).toEqual({
      page: 1,
      pages: 1,
      embed: {
        color: 0x5865f2,
        title: 'Alertes CI et PR · jeudi 31 décembre',
        description: [
          '1 échec CI · 1 CI verte',
          '',
          '14:32 · 🔴 **CI en échec** · `projet`',
          'Deploy · `a1b2c3d` fix: corrige le build · [Voir le run](https://github.com/octo-user/projet/actions/runs/42)',
          '',
          '14:05 · 🟢 **CI verte** · `demo` #83',
          'Ajoute X · [Voir la PR](https://github.com/octo-user/demo/pull/83)',
        ].join('\n'),
        footer: { text: 'Page 1/1 · plus récentes en premier · mis à jour à 14:32' },
      },
    });
  });

  it('retour au vert de main : « ✅ CI rétablie », avec le workflow et le lien du run', () => {
    expect(describePage([red({ kind: 'ci-green' })])).toBe(
      [
        '1 CI rétablie',
        '',
        '14:32 · ✅ **CI rétablie** · `projet`',
        'Deploy · `a1b2c3d` fix: corrige le build · [Voir le run](https://github.com/octo-user/projet/actions/runs/42)',
      ].join('\n'),
    );
  });

  it('décompte : ordre fixe, pluriels, un type à 0 n’apparaît pas', () => {
    const count = (...alerts: Alert[]) => describePage(alerts).split('\n')[0];
    expect(count(red(), red(), green(), green(), green())).toBe('2 échecs CI · 3 CI vertes');
    expect(count(red())).toBe('1 échec CI');
    expect(count(green(), green())).toBe('2 CI vertes');
    expect(count(restored(), green(), red(), green())).toBe(
      '1 échec CI · 2 CI vertes · 1 CI rétablie',
    );
    expect(count(restored(), restored(), red())).toBe('1 échec CI · 2 CI rétablies');
    expect(count(restored(), green())).toBe('1 CI verte · 1 CI rétablie');
  });

  it('PR verte : « 🟢 CI verte », jamais « rétablie »', () => {
    const text = describePage([green()]);
    expect(text).toContain('🟢 **CI verte** · `demo` #83');
    expect(text).not.toContain('rétablie');
  });

  it('aucun texte ne dit « prête », « fusionnable » ou « ready »', () => {
    const { embed } = formatAlertsPage([red(), green(), restored()], PARIS);
    const texts = [
      JSON.stringify(embed),
      formatMainRed('octo-user/projet', ['CI'], 'https://x.test'),
    ];
    expect(texts.join('\n')).not.toMatch(/prête|fusionnable|ready/i);
  });

  it('6 alertes : 5 en page 1, 1 en page 2 ; le décompte et l’heure restent ceux du jour', () => {
    const alerts = [red(), ...Array.from({ length: 5 }, (_, i) => green({ id: 90 - i }))];
    const second = formatAlertsPage(alerts, { ...PARIS, page: 2 });
    expect(describePage(alerts).match(/\*\*CI/g)).toHaveLength(ALERTS_PER_PAGE);
    expect(second).toMatchObject({ page: 2, pages: 2 });
    expect(second.embed.description).toContain('1 échec CI · 5 CI vertes\n\n14:05');
    expect(second.embed.description).toContain('/pull/86)');
    expect(second.embed.footer?.text).toMatch(/^Page 2\/2 .* mis à jour à 14:32$/);
    expect(formatAlertsPage(alerts, { ...PARIS, page: 40 }).page).toBe(2);
    expect(formatAlertsPage(alerts, { ...PARIS, page: 0 }).page).toBe(1);
  });

  it.each([
    ['titres de 120 caractères', 'x'.repeat(120)],
    ['120 caractères tous échappés', '*'.repeat(120)],
    ['titres sans fin', '_'.repeat(5000)],
    ['accents empilés : un graphème de 3000 unités', `e${'\u0301'.repeat(3000)}`],
    ['emojis composés', '👨‍👩‍👧‍👦'.repeat(200)],
  ])('5 alertes, %s : description < 4096, total < 6000', (_label, text) => {
    const repo = `${'o'.repeat(39)}/${'r'.repeat(100)}`;
    const id = Number.MAX_SAFE_INTEGER;
    const alerts = Array.from({ length: 200 }, () =>
      red({ repo, id, workflow: text, title: text }),
    );
    const { embed } = formatAlertsPage(alerts, { ...PARIS, page: 40 });
    const { title = '', description = '', footer } = embed;
    expect(description.length).toBeLessThan(4096);
    expect(title.length + description.length + (footer?.text.length ?? 0)).toBeLessThan(6000);
    expect(description.match(/\[Voir le run\]/g)).toHaveLength(5);
  });

  it('pire cas : dépôt de 140 caractères, titre et workflow de 120 caractères tous échappés', () => {
    const repo = `${'o'.repeat(39)}/${'r'.repeat(100)}`;
    const text = '\\*_~`|[]()<>#@-'.repeat(8);
    expect([repo.length, text.length, safeLine(text).length]).toEqual([140, 120, 240]);
    const alert = red({ repo, id: Number.MAX_SAFE_INTEGER, workflow: text, title: text });
    const { embed } = formatAlertsPage(
      Array.from({ length: MAX_ALERTS_PER_DAY }, () => alert),
      PARIS,
    );
    expect(embed.description?.match(/\[Voir le run\]/g)).toHaveLength(ALERTS_PER_PAGE);
    expect(embed.description?.length).toBeLessThan(4096);
    expect(embedLength(embed)).toBeLessThan(6000);
  });

  it('titres de 120 caractères ordinaires : affichés en entier', () => {
    const title = 'x'.repeat(120);
    expect(describePage(Array.from({ length: 5 }, () => red({ title })))).toContain(title);
  });

  it('champs hostiles : ni lien, ni mention, ni mise en forme, ni ligne en plus', () => {
    const hostile =
      '@everyone <@100000000000000001> [x](https://piege.test)\n**faux** `c` HTTPS://autre.test';
    for (const alert of [red({ workflow: hostile, title: hostile }), green({ title: hostile })]) {
      const text = describePage([alert]);
      expect(text.split('\n')).toHaveLength(4);
      const line = (text.split('\n')[3] ?? '').replace(/ · \[Voir l[ea] \w+\]\(\S+\)$/, '');
      expect(line).not.toMatch(/(^|[^\\])[@<[*]/);
      expect(line).not.toMatch(/https:\/\//i);
    }
  });

  it('dépôt dont l’URL ne passe pas SAFE_URL : libellé sans lien', () => {
    expect(describePage([green({ repo: 'octo-user/a..b' })])).toContain('Ajoute X · Voir la PR');
  });
});

describe('formatMainRed', () => {
  it('une ligne, avec ou sans lien', () => {
    expect(
      formatMainRed('octo-user/projet', ['Deploy'], 'https://discord.com/channels/1/2/3'),
    ).toBe(
      '🔴 **CI en échec sur `main`** · `projet` · Deploy · [Voir les alertes du jour](https://discord.com/channels/1/2/3)',
    );
    expect(formatMainRed('octo-user/projet', ['Deploy'])).toBe(
      '🔴 **CI en échec sur `main`** · `projet` · Deploy',
    );
  });

  it.each(['', ' \n\t', '\u202e'])('nom vide (%j) : omis', (workflow) => {
    expect(formatMainRed('octo-user/projet', [workflow])).toBe(
      '🔴 **CI en échec sur `main`** · `projet`',
    );
  });

  it('nom de workflow long : coupé à 40 dans la notification, complet dans l’encadré', () => {
    const exact = 'w'.repeat(MAX_NOTIFIED_WORKFLOW);
    expect(MAX_NOTIFIED_WORKFLOW).toBe(40);
    expect(formatMainRed('octo-user/projet', [exact])).toContain(` · ${exact}`);
    expect(formatMainRed('octo-user/projet', [`${exact}w`], 'https://x.test')).toBe(
      `🔴 **CI en échec sur \`main\`** · \`projet\` · ${'w'.repeat(39)}… · [Voir les alertes du jour](https://x.test)`,
    );
    expect(describePage([red({ workflow: `${exact}w` })])).toContain(`${exact}w`);
  });

  it('nom de workflow échappé, sur une ligne, sans lien ni mention, coupé', () => {
    const text = formatMainRed('octo-user/projet', ['*a* `b`\n<@1> [c](https://x.test) \u202ed']);
    expect(text).toBe(
      '🔴 **CI en échec sur `main`** · `projet` · ' +
        '\\*a\\* \\`b\\` \\<\\@1\\> \\[c\\]\\(https:\u200b//x.test\\) d',
    );
    const url = 'https://discord.com/channels/1/2/3';
    expect(formatMainRed('octo-user/projet', ['*'.repeat(50_000)], url).length).toBeLessThan(400);
  });

  it.each([
    [['Deploy', 'check', 'lint'], ' · Deploy, check, lint'],
    [['Deploy', 'check', 'lint', 'scan'], ' · Deploy, check, lint + 1'],
    [['Deploy', 'check', 'lint', 'scan', 'docs'], ' · Deploy, check, lint + 2'],
    [['', 'Deploy', ' \n', 'check', '\u202e', 'lint'], ' · Deploy, check, lint'],
    [['', ' \n\t', '\u202e', ''], ''],
    [[], ''],
  ])('plusieurs workflows %j → « %s »', (workflows, list) => {
    expect(formatMainRed('octo-user/projet', workflows)).toBe(
      `🔴 **CI en échec sur \`main\`** · \`projet\`${list}`,
    );
  });

  it('plusieurs noms : chacun est échappé et coupé à 40', () => {
    const names = ['<@1>', '[c](https://x.test)', 'w'.repeat(41)];
    expect(formatMainRed('octo-user/projet', names)).toBe(
      '🔴 **CI en échec sur `main`** · `projet` · ' +
        `\\<\\@1\\>, \\[c\\]\\(https:\u200b//x.test\\), ${'w'.repeat(39)}…`,
    );
  });

  it.each(['*'.repeat(50_000), '://'.repeat(500), '👨‍👩‍👧‍👦'.repeat(200), `e${'\u0301'.repeat(3000)}`])(
    'pire cas, 50 noms très longs : sous les 2000 caractères de Discord',
    (name) => {
      const repo = `${'o'.repeat(39)}/${'r'.repeat(100)}`;
      const url = `https://discord.com/channels/${Array(3).fill('9'.repeat(20)).join('/')}`;
      const text = formatMainRed(repo, Array<string>(50).fill(name), url);
      expect(text.length).toBeLessThan(2000);
      expect(text).toContain(' + 47 · [Voir les alertes du jour](');
    },
  );
});

describe('commitTitle', () => {
  it.each([
    ['fix: a\n\nCo-authored-by: X <x@exemple.test>', 'fix: a'],
    ['\n  \r\nfix: vraie première ligne\nsuite', 'fix: vraie première ligne'],
    ['Merge pull request #7 from octo-user/branche\n\nTitre de la PR', 'Titre de la PR'],
    ['Merge pull request #7 from octo-user/branche', 'Merge pull request #7'],
    ['\n\n', ''],
  ])('%j → %j', (message, title) => {
    expect(commitTitle(message)).toBe(title);
  });

  it('coupé à 120 caractères', () => {
    expect(commitTitle('x'.repeat(500))).toHaveLength(MAX_LINE);
  });
});

describe('parseAlert', () => {
  it('garde les seuls champs connus', () => {
    expect(parseAlert({ ...red(), body: 'corps', login: 'octo-user' })).toEqual(red());
    expect(parseAlert({ ...green(), sha: 'a1b2c3d', body: 'corps' })).toEqual(green());
  });

  it.each([
    null,
    'texte',
    [],
    { ...red(), kind: 'autre' },
    { ...red(), repo: 'a/b)[x](https://piege.test' },
    { ...red(), repo: `o/${'r'.repeat(200)}` },
    { ...red(), id: '42' },
    { ...red(), id: 0 },
    { ...red(), at: 1e300 },
    { ...red(), at: Number.NaN },
    { ...red(), sha: '`@here`' },
    { ...red(), workflow: undefined },
    { ...green(), title: 3 },
  ])('refuse %j', (raw) => {
    expect(parseAlert(raw)).toBeUndefined();
  });
});

describe('customId des boutons', () => {
  it('aller et retour, pour chaque page possible', () => {
    for (let page = 1; page <= MAX_ALERTS_PER_DAY / ALERTS_PER_PAGE; page++) {
      const id = alertsCustomId('2026-12-31', page);
      expect(parseAlertsCustomId(id)).toEqual({ date: '2026-12-31', page });
    }
  });

  it.each(['ci-alerts:2026-12-31:0', 'ci-alerts:2026-12-31:41', 'ci-alerts:2026-12-31:01', 'x'])(
    'refuse %s',
    (id) => {
      expect(parseAlertsCustomId(id)).toBeUndefined();
    },
  );
});

describe('safeLine', () => {
  it('une seule ligne, sans contrôle ni bidi', () => {
    // Contrôle → espace ; bidi retiré sans espace.
    expect(safeLine('a\nb\r\nc\td\u0000e\u202ef\u2066g')).toBe('a b c d efg');
  });

  it(`coupe à ${String(MAX_LINE)} graphèmes sans casser un emoji`, () => {
    const long = '👍'.repeat(MAX_LINE + 5);
    const cut = safeLine(long);
    expect(Array.from(new Intl.Segmenter().segment(cut))).toHaveLength(MAX_LINE);
    expect(cut.endsWith('…')).toBe(true);
    expect(safeLine('x'.repeat(MAX_LINE))).toBe('x'.repeat(MAX_LINE));
  });

  it('remplace un texte vide', () => {
    expect(safeLine(' \n ')).toBe('(sans titre)');
  });
});
