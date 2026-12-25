import { GatewayIntentBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { contactModule, intentsFor } from '../src/main.js';
import { ContactNotifier } from '../src/modules/ContactNotifier.js';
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
