import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, type Env } from '../src/config.js';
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
    });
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
        new ConfigError(`Variable d'environnement manquante : ${name}`),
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
  });

  it('refuse un fuseau horaire inconnu', () => {
    expect(() => load({ ...BASE, TZ: 'Mars/Olympus' })).toThrow('TZ');
  });
});
