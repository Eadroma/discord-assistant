import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  DEFAULT_AGENT_PR_MARKER,
  DEFAULTS,
  loadConfig,
  type Env,
} from '../src/config.js';
import { ConsoleLogger, describeError } from '../src/core/Logger.js';
import { main } from '../src/main.js';
import { FakeLogger } from './doubles/FakeLogger.js';

// Valeurs factices : aucun vrai jeton, id ou compte.
const BASE: Env = {
  DISCORD_TOKEN: 'fake-discord-token-value',
  OWNER_USER_ID: '100000000000000001',
};

function load(env: Env) {
  const logger = new FakeLogger();
  return { config: loadConfig(env, logger), logger };
}

describe('loadConfig', () => {
  it('applique les valeurs par défaut et désactive les modules non configurés', () => {
    const { config, logger } = load(BASE);
    expect(config).toEqual({
      discordToken: 'fake-discord-token-value',
      ownerUserId: '100000000000000001',
      guildId: undefined,
      timezone: 'Europe/Paris',
      stateDir: './state',
      contact: undefined,
      github: undefined,
      calendar: undefined,
      sites: undefined,
      uptime: undefined,
      alerts: undefined,
      incidents: { cron: '*/15 * * * *' },
      briefingCron: '0 9 * * *',
      weekly: { cron: '0 20 * * 0' },
      incomplete: [],
    });
    expect(logger.byLevel('warn')).toHaveLength(0);
  });

  it('lit chaque section complète, avec les crons par défaut', () => {
    const { config } = load({
      ...BASE,
      TZ: 'UTC',
      STATE_DIR: '/var/lib/fake',
      CONTACT_CHANNEL_ID: '200000000000000002',
      CONTACT_WEBHOOK_ID: '300000000000000003',
      GITHUB_USERNAME: 'fake-user',
      GITHUB_TOKEN: 'fake-github-token',
      GOOGLE_CALENDAR_ID: 'fake-calendar-id',
      GOOGLE_APPLICATION_CREDENTIALS: '/fake/path/key.json',
      STATUS_URL: 'https://status.example.invalid/api/status',
    });
    expect(config.timezone).toBe('UTC');
    expect(config.stateDir).toBe('/var/lib/fake');
    expect(config.contact).toEqual({
      channelId: '200000000000000002',
      webhookId: '300000000000000003',
    });
    expect(config.github).toEqual({
      username: 'fake-user',
      token: 'fake-github-token',
      cron: '0 21 * * *',
      dependabotCron: '0 9 * * *',
      healthCron: '0 9 * * *',
      agentsCron: '0 9 * * 1',
      agentMarker: 'Generated with [Claude Code]',
    });
    expect(config.sites).toEqual({
      url: 'https://status.example.invalid/api/status',
      cron: '*/5 * * * *',
    });
    expect(config.incidents).toEqual({ cron: '*/15 * * * *' });
    expect(config.calendar).toEqual({
      calendarId: 'fake-calendar-id',
      credentialsPath: '/fake/path/key.json',
      cron: '30 7 * * *',
    });
  });

  it.each(['DISCORD_TOKEN', 'OWNER_USER_ID'])(
    'lève une erreur qui nomme %s quand elle manque',
    (name) => {
      expect(() => load({ ...BASE, [name]: undefined })).toThrow(
        new ConfigError(name, `Variable d'environnement manquante : ${name}`),
      );
      expect(() => load({ ...BASE, [name]: '   ' })).toThrow(name);
    },
  );

  it('ne donne jamais la valeur dans le message d’erreur', () => {
    const secret = 'not-a-snowflake-123';
    try {
      load({ ...BASE, OWNER_USER_ID: secret });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).toContain('OWNER_USER_ID');
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it.each(['1234', '1000000000000000000001', '10000000000000000a', '-100000000000000001'])(
    'refuse le snowflake invalide %s',
    (id) => {
      expect(() => load({ ...BASE, OWNER_USER_ID: id })).toThrow(ConfigError);
      expect(() =>
        load({ ...BASE, CONTACT_CHANNEL_ID: id, CONTACT_WEBHOOK_ID: '300000000000000003' }),
      ).toThrow('CONTACT_CHANNEL_ID');
      expect(() =>
        load({ ...BASE, CONTACT_CHANNEL_ID: '200000000000000002', CONTACT_WEBHOOK_ID: id }),
      ).toThrow('CONTACT_WEBHOOK_ID');
    },
  );

  it('accepte les snowflakes de 17 et 20 chiffres', () => {
    expect(load({ ...BASE, OWNER_USER_ID: '10000000000000000' }).config.ownerUserId).toHaveLength(
      17,
    );
    expect(
      load({ ...BASE, OWNER_USER_ID: '10000000000000000000' }).config.ownerUserId,
    ).toHaveLength(20);
  });

  it('refuse un cron invalide en nommant la variable', () => {
    const github = { GITHUB_USERNAME: 'fake-user', GITHUB_TOKEN: 'fake-github-token' };
    expect(() => load({ ...BASE, ...github, GITHUB_RECAP_CRON: '99 99 * * *' })).toThrow(
      'GITHUB_RECAP_CRON',
    );
    const calendar = {
      GOOGLE_CALENDAR_ID: 'fake-calendar-id',
      GOOGLE_APPLICATION_CREDENTIALS: '/fake/key.json',
    };
    expect(() => load({ ...BASE, ...calendar, AGENDA_CRON: 'tous les jours' })).toThrow(
      'AGENDA_CRON',
    );
  });

  const GITHUB = { GITHUB_USERNAME: 'fake-user', GITHUB_TOKEN: 'fake-github-token' };
  const SITES = { STATUS_URL: 'https://status.example.invalid/api/status' };
  const ALERTS = {
    ALERTS_CHANNEL_ID: '600000000000000006',
    ALERTS_REPOS: 'octo-user/demo-a,octo-user/demo-b',
  };

  it.each<[string, Env]>([
    ['DEPENDABOT_CRON', GITHUB],
    ['HEALTH_CRON', GITHUB],
    ['SITES_CRON', SITES],
    ['INCIDENTS_CRON', {}],
    ['BRIEFING_CRON', {}],
    ['WEEKLY_CRON', {}],
    ['AGENTS_REPORT_CRON', GITHUB],
    ['ALERTS_POLL_CRON', { ...GITHUB, ...ALERTS }],
  ])('refuse un %s invalide en nommant la variable, sans sa valeur', (name, section) => {
    const invalid = 'valeur-cron-invalide';
    let thrown: unknown;
    try {
      load({ ...BASE, ...section, [name]: invalid });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as ConfigError).code).toBe(name);
    expect((thrown as Error).message).not.toContain(invalid);
  });

  it('accepte les nouveaux crons personnalisés', () => {
    const { config } = load({
      ...BASE,
      ...GITHUB,
      ...SITES,
      DEPENDABOT_CRON: '0 8 * * 1',
      HEALTH_CRON: '30 8 * * *',
      SITES_CRON: '*/10 * * * *',
      INCIDENTS_CRON: '*/30 * * * *',
      WEEKLY_CRON: '0 19 * * 6',
    });
    expect(config.weekly.cron).toBe('0 19 * * 6');
    expect(config.github?.dependabotCron).toBe('0 8 * * 1');
    expect(config.github?.healthCron).toBe('30 8 * * *');
    expect(config.sites?.cron).toBe('*/10 * * * *');
    expect(config.incidents.cron).toBe('*/30 * * * *');
  });

  it('ignore les crons GitHub et sites quand leur section est absente', () => {
    const { config } = load({ ...BASE, DEPENDABOT_CRON: 'x', HEALTH_CRON: 'x', SITES_CRON: 'x' });
    expect(config.github).toBeUndefined();
    expect(config.sites).toBeUndefined();
  });

  it.each([
    'http://status.example.invalid/api/status',
    'https://user:motdepasse@status.example.invalid/api/status',
    'https://status.example.invalid:8443/api/status',
    'pas une url',
  ])('STATUS_URL invalide (%s) : section incomplète, sans la valeur au journal', (url) => {
    const { config, logger } = load({ ...BASE, STATUS_URL: url });
    expect(config.sites).toBeUndefined();
    expect(config.incomplete).toEqual([{ module: 'sites', missing: ['STATUS_URL'] }]);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { module: 'sites', invalid: 'STATUS_URL' },
    ]);
    expect(JSON.stringify(logger.entries)).not.toContain('motdepasse');
    expect(JSON.stringify(logger.entries)).not.toContain('status.example');
  });

  it('accepte un cron personnalisé valide', () => {
    const { config } = load({
      ...BASE,
      GITHUB_USERNAME: 'fake-user',
      GITHUB_TOKEN: 'fake-github-token',
      GITHUB_RECAP_CRON: '15 20 * * 1-5',
    });
    expect(config.github?.cron).toBe('15 20 * * 1-5');
  });

  it('désactive une section incomplète avec un avertissement qui nomme les manquantes', () => {
    const { config, logger } = load({
      ...BASE,
      GITHUB_USERNAME: 'fake-user',
      GOOGLE_APPLICATION_CREDENTIALS: '/fake/key.json',
    });
    expect(config.github).toBeUndefined();
    expect(config.calendar).toBeUndefined();
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { module: 'github', missing: 'GITHUB_TOKEN' },
      { module: 'calendar', missing: 'GOOGLE_CALENDAR_ID' },
    ]);
    expect(config.incomplete).toEqual([
      { module: 'github', missing: ['GITHUB_TOKEN'] },
      { module: 'calendar', missing: ['GOOGLE_CALENDAR_ID'] },
    ]);
  });

  it('désactive le module contact sans id de webhook, avec un avertissement', () => {
    const { config, logger } = load({ ...BASE, CONTACT_CHANNEL_ID: '200000000000000002' });
    expect(config.contact).toBeUndefined();
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { module: 'contact', missing: 'CONTACT_WEBHOOK_ID' },
    ]);
  });

  it('ne compte pas un cron seul comme une section commencée', () => {
    const { config, logger } = load({ ...BASE, GITHUB_RECAP_CRON: '0 21 * * *' });
    expect(config.github).toBeUndefined();
    expect(logger.byLevel('warn')).toHaveLength(0);
    expect(config.incomplete).toEqual([]);
  });

  it('refuse un fuseau horaire inconnu', () => {
    expect(() => load({ ...BASE, TZ: 'Mars/Olympus' })).toThrow('TZ');
  });

  it.each(['Mars/Olympus', 'Europe/Pariss', 'UTC+2'])(
    'TZ invalide (%s) : ConfigError au chargement, avant tout module',
    (tz) => {
      let thrown: unknown;
      try {
        load({ ...BASE, ...GITHUB, TZ: tz });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ConfigError);
      expect((thrown as ConfigError).code).toBe('TZ');
      expect((thrown as Error).message).not.toContain(tz);
    },
  );

  it.each([
    [
      'espaces autour',
      '  https://status.example.invalid/api/status  ',
      'https://status.example.invalid/api/status',
    ],
    [
      'majuscules',
      'HTTPS://STATUS.EXAMPLE.INVALID/API/STATUS',
      'HTTPS://STATUS.EXAMPLE.INVALID/API/STATUS',
    ],
    [
      'port :443',
      'https://status.example.invalid:443/api/status',
      'https://status.example.invalid:443/api/status',
    ],
  ])('STATUS_URL acceptée (%s) : section sites active', (_label, url, kept) => {
    const { config, logger } = load({ ...BASE, STATUS_URL: url });
    expect(config.sites).toEqual({ url: kept, cron: '*/5 * * * *' });
    expect(config.incomplete).toEqual([]);
    expect(logger.byLevel('warn')).toEqual([]);
  });
});

describe('loadConfig : DISCORD_GUILD_ID', () => {
  it('absent : undefined ; posé : contrôlé comme un snowflake, valeur jamais citée', () => {
    expect(load(BASE).config.guildId).toBeUndefined();
    expect(load({ ...BASE, DISCORD_GUILD_ID: ' 400000000000000004 ' }).config.guildId).toBe(
      '400000000000000004',
    );
    for (const bad of ['1234', '1000000000000000000001', 'serveur-factice']) {
      let thrown: unknown;
      try {
        load({ ...BASE, DISCORD_GUILD_ID: bad });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ConfigError);
      expect((thrown as ConfigError).code).toBe('DISCORD_GUILD_ID');
      expect((thrown as Error).message).not.toContain(bad);
    }
  });
});

describe('loadConfig : AGENTS_REPORT_CRON et AGENT_PR_MARKER', () => {
  const GITHUB = { GITHUB_USERNAME: 'fake-user', GITHUB_TOKEN: 'fake-github-token' };

  it('valeurs par défaut, puis personnalisées', () => {
    expect(load({ ...BASE, ...GITHUB }).config.github).toMatchObject({
      agentsCron: '0 9 * * 1',
      agentMarker: 'Generated with [Claude Code]',
    });
    expect(
      load({
        ...BASE,
        ...GITHUB,
        AGENTS_REPORT_CRON: '0 8 * * 2',
        AGENT_PR_MARKER: '  <!-- agent-factice -->  ',
      }).config.github,
    ).toMatchObject({ agentsCron: '0 8 * * 2', agentMarker: '<!-- agent-factice -->' });
  });

  it.each(['', '   ', '\t'])(
    'AGENT_PR_MARKER vide (%j) : valeur par défaut, comme toute variable vide',
    (marker) => {
      expect(load({ ...BASE, ...GITHUB, AGENT_PR_MARKER: marker }).config.github?.agentMarker).toBe(
        DEFAULT_AGENT_PR_MARKER,
      );
    },
  );

  it('AGENT_PR_MARKER vide sans section github : la config se charge, avec la valeur par défaut', () => {
    const { config, logger } = load({ ...BASE, AGENT_PR_MARKER: '' });
    expect(config.github).toBeUndefined();
    expect(config.incomplete).toEqual([]);
    expect(logger.byLevel('warn')).toEqual([]);
    // Le bot démarre : main() ne lève pas de ConfigError (rien d'autre n'est lancé ici).
    expect(load({ ...BASE, ...GITHUB, AGENT_PR_MARKER: '  ' }).config.github?.agentMarker).toBe(
      DEFAULT_AGENT_PR_MARKER,
    );
  });

  it.each(['a', 'agent', '1234567', '  1234567  '])(
    'AGENT_PR_MARKER non vide de moins de 8 caractères (%j) : ConfigError, même sans section github',
    (marker) => {
      for (const env of [
        { ...BASE, ...GITHUB, AGENT_PR_MARKER: marker },
        { ...BASE, AGENT_PR_MARKER: marker },
      ]) {
        let thrown: unknown;
        try {
          load(env);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(ConfigError);
        expect((thrown as ConfigError).code).toBe('AGENT_PR_MARKER');
      }
    },
  );

  it('8 caractères suffisent', () => {
    expect(
      load({ ...BASE, ...GITHUB, AGENT_PR_MARKER: '12345678' }).config.github?.agentMarker,
    ).toBe('12345678');
  });
});

describe('loadConfig : section uptime (Upstash)', () => {
  const UPTIME = {
    UPSTASH_REDIS_REST_URL: ' https://base-factice.upstash.invalid ',
    UPSTASH_REDIS_REST_TOKEN: ' jeton-upstash-factice ',
  };
  const SITES = { STATUS_URL: 'https://status.example.invalid/api/status' };

  it('les deux variables : url et jeton (espaces retirés), sans rien journaliser d’eux', () => {
    const { config, logger } = load({ ...BASE, ...SITES, ...UPTIME });
    expect(config.uptime).toEqual({
      url: 'https://base-factice.upstash.invalid',
      token: 'jeton-upstash-factice',
    });
    expect(JSON.stringify(logger.entries)).not.toMatch(/jeton-upstash|upstash\.invalid/);
  });

  it('absentes : rien n’est écrit, section désactivée sans avertissement', () => {
    const { config, logger } = load({ ...BASE, ...SITES });
    expect(config.uptime).toBeUndefined();
    expect(config.incomplete).toEqual([]);
    expect(logger.byLevel('warn')).toEqual([]);
  });

  it.each(['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'])(
    'seulement l’une des deux (il manque %s) : section incomplète, rien n’est écrit',
    (missing) => {
      const { config } = load({ ...BASE, ...SITES, ...UPTIME, [missing]: '' });
      expect(config.uptime).toBeUndefined();
      expect(config.incomplete).toEqual([{ module: 'uptime', missing: [missing] }]);
    },
  );

  it.each([
    'http://base-factice.upstash.invalid',
    'https://utilisateur:motdepasse@base-factice.upstash.invalid',
    'https://base-factice.upstash.invalid:8443',
    'https://base-factice.upstash.invalid/?token=jeton-dans-url',
    'pas une url',
  ])('URL invalide (%s) : section incomplète, sans l’URL ni le jeton au journal', (url) => {
    const { config, logger } = load({ ...BASE, ...SITES, ...UPTIME, UPSTASH_REDIS_REST_URL: url });
    expect(config.uptime).toBeUndefined();
    expect(config.incomplete).toEqual([{ module: 'uptime', missing: ['UPSTASH_REDIS_REST_URL'] }]);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { module: 'uptime', invalid: 'UPSTASH_REDIS_REST_URL' },
    ]);
    expect(JSON.stringify(logger.entries)).not.toMatch(/motdepasse|jeton|upstash\.invalid/);
  });

  it('sans STATUS_URL : rien à écrire, une ligne info seulement', () => {
    const { config, logger } = load({ ...BASE, ...UPTIME });
    expect(config.uptime).toBeDefined();
    expect(config.incomplete).toEqual([]);
    expect(logger.byLevel('info').map((e) => e.message)).toContain(
      'historique Upstash inutilisé sans STATUS_URL',
    );
  });
});

describe('loadConfig : section alerts', () => {
  const GITHUB = { GITHUB_USERNAME: 'fake-user', GITHUB_TOKEN: 'fake-github-token' };
  const ALERTS = {
    ALERTS_CHANNEL_ID: '600000000000000006',
    ALERTS_REPOS: ' octo-user/demo-a , octo-user/demo.b,, ',
  };

  it('avec github : salon, dépôts (espaces et vides retirés) et cron par défaut', () => {
    expect(load({ ...BASE, ...GITHUB, ...ALERTS }).config.alerts).toEqual({
      channelId: '600000000000000006',
      repos: ['octo-user/demo-a', 'octo-user/demo.b'],
      cron: '* * * * *',
    });
    expect(
      load({ ...BASE, ...GITHUB, ...ALERTS, ALERTS_POLL_CRON: '*/2 * * * *' }).config.alerts?.cron,
    ).toBe('*/2 * * * *');
  });

  it('absente : undefined, sans avertissement', () => {
    const { config, logger } = load({ ...BASE, ...GITHUB, ALERTS_POLL_CRON: '*/2 * * * *' });
    expect(config.alerts).toBeUndefined();
    expect(logger.byLevel('warn')).toEqual([]);
  });

  it('sans github : section incomplète qui nomme les variables GitHub manquantes', () => {
    const { config, logger } = load({ ...BASE, ...ALERTS, GITHUB_USERNAME: 'fake-user' });
    expect(config.alerts).toBeUndefined();
    expect(config.incomplete).toEqual([
      { module: 'github', missing: ['GITHUB_TOKEN'] },
      { module: 'alerts', missing: ['GITHUB_TOKEN'] },
    ]);
    expect(logger.byLevel('warn').map((e) => e.context)).toContainEqual({
      module: 'alerts',
      missing: 'GITHUB_TOKEN',
    });
    expect(JSON.stringify(logger.entries)).not.toContain('octo-user');
    expect(load({ ...BASE, ...ALERTS }).config.incomplete).toEqual([
      { module: 'alerts', missing: ['GITHUB_USERNAME', 'GITHUB_TOKEN'] },
    ]);
  });

  it('une seule des deux variables : section incomplète', () => {
    const { config } = load({ ...BASE, ...GITHUB, ALERTS_CHANNEL_ID: '600000000000000006' });
    expect(config.alerts).toBeUndefined();
    expect(config.incomplete).toEqual([{ module: 'alerts', missing: ['ALERTS_REPOS'] }]);
  });

  it.each([
    ['aucun dépôt', ' , ,'],
    ['onze dépôts', Array.from({ length: 11 }, (_, i) => `octo-user/r${String(i)}`).join(',')],
    ['sans propriétaire', 'demo-a'],
    ['chemin', 'octo-user/../secret'],
    ['url', 'https://github.com/octo-user/demo-a'],
    ['trois segments', 'octo-user/demo-a/extra'],
  ])('ALERTS_REPOS invalide (%s) : ConfigError sans la valeur', (_label, repos) => {
    let thrown: unknown;
    try {
      load({ ...BASE, ...GITHUB, ...ALERTS, ALERTS_REPOS: repos });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as ConfigError).code).toBe('ALERTS_REPOS');
    expect((thrown as Error).message).not.toContain('octo-user');
  });

  it('ALERTS_REPOS : virgule finale ignorée, doublons retirés sans tenir compte de la casse', () => {
    expect(
      load({
        ...BASE,
        ...GITHUB,
        ...ALERTS,
        ALERTS_REPOS: 'octo-user/demo-a,octo-user/demo-b,OCTO-USER/Demo-A, octo-user/demo-b ,',
      }).config.alerts?.repos,
    ).toEqual(['octo-user/demo-a', 'octo-user/demo-b']);
  });

  it('ALERTS_REPOS : le plafond de 10 compte après le retrait des doublons', () => {
    const ten = Array.from({ length: 10 }, (_, i) => `octo-user/r${String(i)}`);
    expect(
      load({ ...BASE, ...GITHUB, ...ALERTS, ALERTS_REPOS: [...ten, 'octo-user/r0'].join(',') })
        .config.alerts?.repos,
    ).toEqual(ten);
  });

  it('dix dépôts : accepté', () => {
    const repos = Array.from({ length: 10 }, (_, i) => `octo-user/r${String(i)}`);
    expect(
      load({ ...BASE, ...GITHUB, ...ALERTS, ALERTS_REPOS: repos.join(',') }).config.alerts?.repos,
    ).toEqual(repos);
  });

  it('ALERTS_CHANNEL_ID invalide : ConfigError sans la valeur', () => {
    let thrown: unknown;
    try {
      load({ ...BASE, ...GITHUB, ...ALERTS, ALERTS_CHANNEL_ID: 'salon-factice' });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ConfigError).code).toBe('ALERTS_CHANNEL_ID');
    expect((thrown as Error).message).not.toContain('salon-factice');
  });
});

/** Les six sections facultatives et leurs variables (valeurs factices). */
const ALL_SECTIONS = {
  contact: { CONTACT_CHANNEL_ID: '200000000000000002', CONTACT_WEBHOOK_ID: '300000000000000003' },
  github: { GITHUB_USERNAME: 'fake-user', GITHUB_TOKEN: 'fake-github-token' },
  calendar: {
    GOOGLE_CALENDAR_ID: 'fake-calendar-id',
    GOOGLE_APPLICATION_CREDENTIALS: '/fake.json',
  },
  sites: { STATUS_URL: 'https://status.example.invalid/api/status' },
  alerts: { ALERTS_CHANNEL_ID: '600000000000000006', ALERTS_REPOS: 'octo-user/demo-a' },
  guild: { DISCORD_GUILD_ID: '400000000000000004' },
  uptime: {
    UPSTASH_REDIS_REST_URL: 'https://base-factice.upstash.invalid',
    UPSTASH_REDIS_REST_TOKEN: 'jeton-upstash-factice',
  },
} as const;
type AnySection = keyof typeof ALL_SECTIONS;
const NAMES = Object.keys(ALL_SECTIONS) as AnySection[];

describe('loadConfig : chaque combinaison de sections', () => {
  it.each(
    Array.from({ length: 2 ** NAMES.length }, (_, mask) =>
      NAMES.filter((_, bit) => (mask >> bit) & 1),
    ).map((sections) => [sections.join('+') || 'aucune', sections] as const),
  )('%s', (_label, sections) => {
    const env = sections.reduce<Env>((acc, name) => ({ ...acc, ...ALL_SECTIONS[name] }), BASE);
    const { config } = load(env);
    const has = (name: AnySection) => sections.includes(name);
    expect(config.contact !== undefined).toBe(has('contact'));
    expect(config.github !== undefined).toBe(has('github'));
    expect(config.calendar !== undefined).toBe(has('calendar'));
    expect(config.sites !== undefined).toBe(has('sites'));
    expect(config.alerts !== undefined).toBe(has('alerts') && has('github'));
    expect(config.guildId !== undefined).toBe(has('guild'));
    expect(config.uptime !== undefined).toBe(has('uptime'));
    // Seule incomplétude possible ici : des alertes sans github.
    expect(config.incomplete).toEqual(
      has('alerts') && !has('github')
        ? [{ module: 'alerts', missing: ['GITHUB_USERNAME', 'GITHUB_TOKEN'] }]
        : [],
    );
  });
});

describe('ConfigError dans le journal de démarrage', () => {
  it('nomme la variable sans sa valeur (chemin de index.ts)', async () => {
    const invalid = 'valeur-factice-invalide';
    const lines: string[] = [];
    const logger = new ConsoleLogger({ write: (_level, line) => lines.push(line) });
    // Même traitement que src/index.ts quand main() échoue.
    await main({ ...BASE, OWNER_USER_ID: invalid }, logger).catch((error: unknown) => {
      logger.error('démarrage impossible', { error: describeError(error) });
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('error="ConfigError [OWNER_USER_ID]"');
    expect(lines[0]).not.toContain(invalid);
  });

  it('SITES_CRON invalide : arrêt au démarrage, le message ne nomme que la variable', async () => {
    const invalid = 'cron-factice-invalide';
    const lines: string[] = [];
    const logger = new ConsoleLogger({ write: (_level, line) => lines.push(line) });
    let thrown: unknown;
    await main(
      {
        ...BASE,
        STATUS_URL: 'https://status.example.invalid/api/status',
        SITES_CRON: invalid,
      },
      logger,
    ).catch((error: unknown) => {
      thrown = error;
      logger.error('démarrage impossible', { error: describeError(error) });
    });
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as Error).message).toBe("SITES_CRON n'est pas une expression cron valide");
    const errors = lines.filter((line) => line.includes('démarrage impossible'));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('error="ConfigError [SITES_CRON]"');
    expect(lines.join('\n')).not.toMatch(/cron-factice|status\.example/);
  });

  it.each<[string, Env]>([
    ['DISCORD_TOKEN', { ...BASE, DISCORD_TOKEN: undefined }],
    ['DISCORD_GUILD_ID', { ...BASE, DISCORD_GUILD_ID: 'x' }],
    ['AGENT_PR_MARKER', { ...BASE, AGENT_PR_MARKER: 'x' }],
    [
      'ALERTS_REPOS',
      {
        ...BASE,
        GITHUB_USERNAME: 'u',
        GITHUB_TOKEN: 't',
        ALERTS_CHANNEL_ID: '600000000000000006',
        ALERTS_REPOS: 'x',
      },
    ],
    [
      'ALERTS_CHANNEL_ID',
      {
        ...BASE,
        GITHUB_USERNAME: 'u',
        GITHUB_TOKEN: 't',
        ALERTS_CHANNEL_ID: 'x',
        ALERTS_REPOS: 'a/b',
      },
    ],
    ['OWNER_USER_ID', { ...BASE, OWNER_USER_ID: 'x' }],
    ['TZ', { ...BASE, TZ: 'Mars/Olympus' }],
    ['CONTACT_CHANNEL_ID', { ...BASE, CONTACT_CHANNEL_ID: 'x', CONTACT_WEBHOOK_ID: 'y' }],
    [
      'CONTACT_WEBHOOK_ID',
      { ...BASE, CONTACT_CHANNEL_ID: '200000000000000002', CONTACT_WEBHOOK_ID: 'y' },
    ],
    [
      'GITHUB_RECAP_CRON',
      { ...BASE, GITHUB_USERNAME: 'u', GITHUB_TOKEN: 't', GITHUB_RECAP_CRON: 'x' },
    ],
    [
      'AGENDA_CRON',
      {
        ...BASE,
        GOOGLE_CALENDAR_ID: 'c',
        GOOGLE_APPLICATION_CREDENTIALS: '/fake.json',
        AGENDA_CRON: 'x',
      },
    ],
  ])('%s passe le filtre de code de describeError', (name, env) => {
    let thrown: unknown;
    try {
      load(env);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as ConfigError).code).toBe(name);
    expect(describeError(thrown)).toBe(`ConfigError [${name}]`);
  });
});

describe('.env.example', () => {
  const example = readFileSync('.env.example', 'utf8');
  /** `NOM=valeur`, y compris les lignes commentées `# NOM=valeur`. */
  const entries = [...example.matchAll(/^(#\s*)?([A-Z][A-Z0-9_]+)=(.*)$/gm)].map((m) => ({
    commented: m[1] !== undefined,
    name: m[2] ?? '',
    value: m[3] ?? '',
  }));

  it('documente chaque variable lue par config.ts', () => {
    const source = readFileSync('src/config.ts', 'utf8');
    const read = new Set([...source.matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1]));
    const documented = new Set(entries.map((e) => e.name));
    expect([...read].filter((name) => !documented.has(name ?? ''))).toEqual([]);
  });

  it('donne les valeurs par défaut de config.ts', () => {
    for (const [name, value] of Object.entries(DEFAULTS)) {
      expect(entries.find((e) => e.name === name)?.value, name).toBe(value);
    }
    expect(entries.find((e) => e.name === 'AGENT_PR_MARKER')).toEqual({
      commented: true,
      name: 'AGENT_PR_MARKER',
      value: DEFAULT_AGENT_PR_MARKER,
    });
  });

  it('copié tel quel, il se charge sans erreur (sections vides = désactivées)', () => {
    const env = Object.fromEntries(
      entries.filter((e) => !e.commented).map((e) => [e.name, e.value]),
    );
    const { config } = load(env);
    expect(config.incomplete).toEqual([]);
    expect(config.alerts).toBeUndefined();
    expect(config.guildId).toBeUndefined();
  });
});
