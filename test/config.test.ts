import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, type Env } from '../src/config.js';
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
      timezone: 'Europe/Paris',
      stateDir: './state',
      contact: undefined,
      github: undefined,
      calendar: undefined,
      sites: undefined,
      incidents: { cron: '*/15 * * * *' },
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

  it.each<[string, Env]>([
    ['DEPENDABOT_CRON', GITHUB],
    ['HEALTH_CRON', GITHUB],
    ['SITES_CRON', SITES],
    ['INCIDENTS_CRON', {}],
    ['WEEKLY_CRON', {}],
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

  it.each<[string, Env]>([
    ['DISCORD_TOKEN', { ...BASE, DISCORD_TOKEN: undefined }],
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
