import { GatewayIntentBits } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { calendarModule, contactModule, githubModule, intentsFor } from '../src/main.js';
import { CalendarRecap } from '../src/modules/CalendarRecap.js';
import { ContactNotifier } from '../src/modules/ContactNotifier.js';
import { GitHubRecap } from '../src/modules/GitHubRecap.js';
import { FakeLogger } from './doubles/FakeLogger.js';
import { FakeMessenger } from './doubles/FakeMessenger.js';

describe('intentsFor', () => {
  it('se limite à Guilds sans module contact', () => {
    expect(intentsFor({ contact: undefined })).toEqual([GatewayIntentBits.Guilds]);
  });

  it('ajoute GuildMessages et MessageContent avec le module contact', () => {
    // Ids factices.
    const contact = { channelId: '200000000000000002', webhookId: '300000000000000003' };
    expect(intentsFor({ contact })).toEqual([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ]);
  });
});

describe('contactModule', () => {
  it('ne crée pas de module sans section contact', () => {
    expect(
      contactModule({ contact: undefined, timezone: 'UTC' }, new FakeMessenger(), new FakeLogger()),
    ).toBeUndefined();
  });

  it('crée le ContactNotifier avec la section contact', () => {
    // Ids factices.
    const contact = { channelId: '200000000000000002', webhookId: '300000000000000003' };
    const module = contactModule(
      { contact, timezone: 'UTC' },
      new FakeMessenger(),
      new FakeLogger(),
    );
    expect(module).toBeInstanceOf(ContactNotifier);
    expect(module?.name).toBe('contact');
  });
});

describe('githubModule', () => {
  it('ne crée pas de module sans section github', () => {
    expect(
      githubModule({ github: undefined }, new FakeMessenger(), new FakeLogger()),
    ).toBeUndefined();
  });

  it('crée le GitHubRecap avec la section github, sans appel réseau', () => {
    // Valeurs factices ; construire le client ne fait aucun appel.
    const github = { username: 'octo-user', token: 'fake-github-token', cron: '0 21 * * *' };
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const module = githubModule({ github }, new FakeMessenger(), new FakeLogger());
    expect(module).toBeInstanceOf(GitHubRecap);
    expect(module?.name).toBe('github-recap');
    expect(module?.tasks.map((t) => [t.name, t.cron])).toEqual([['daily-recap', '0 21 * * *']]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('calendarModule', () => {
  it('ne crée pas de module sans section calendar', () => {
    expect(
      calendarModule(
        { calendar: undefined, timezone: 'UTC' },
        new FakeMessenger(),
        new FakeLogger(),
      ),
    ).toBeUndefined();
  });

  it('crée le CalendarRecap avec la section calendar, sans lire la clé ni appeler Google', () => {
    // Valeurs factices ; le fichier de clé n'existe pas et n'est pas lu à la construction.
    const calendar = {
      calendarId: 'agenda-factice@example.invalid',
      credentialsPath: '/chemin/factice/cle.json',
      cron: '30 7 * * *',
    };
    const logger = new FakeLogger();
    const module = calendarModule({ calendar, timezone: 'UTC' }, new FakeMessenger(), logger);
    expect(module).toBeInstanceOf(CalendarRecap);
    expect(module?.name).toBe('calendar');
    expect(module?.tasks.map((t) => [t.name, t.cron])).toEqual([['morning-agenda', '30 7 * * *']]);
    expect(logger.entries).toEqual([]);
  });
});
