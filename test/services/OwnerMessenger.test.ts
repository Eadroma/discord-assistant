import { describe, expect, it } from 'vitest';
import { DiscordOwnerMessenger, type DmCapableClient } from '../../src/services/OwnerMessenger.js';

const OWNER_ID = '100000000000000001';

function fakeClient() {
  const fetched: string[] = [];
  const sent: { content: string; allowedMentions: { parse: [] } }[] = [];
  const client: DmCapableClient = {
    users: {
      fetch: (id) => {
        fetched.push(id);
        return Promise.resolve({
          send: (options) => {
            sent.push(options);
            return Promise.resolve();
          },
        });
      },
    },
  };
  return { client, fetched, sent };
}

describe('DiscordOwnerMessenger', () => {
  it('envoie en DM au propriétaire sans résoudre les mentions', async () => {
    const { client, fetched, sent } = fakeClient();
    await new DiscordOwnerMessenger({ client, ownerUserId: OWNER_ID }).send('@everyone salut');
    expect(fetched).toEqual([OWNER_ID]);
    expect(sent).toEqual([{ content: '@everyone salut', allowedMentions: { parse: [] } }]);
  });

  it('découpe un long texte en plusieurs messages, dans l’ordre', async () => {
    const { client, sent } = fakeClient();
    await new DiscordOwnerMessenger({ client, ownerUserId: OWNER_ID }).send('a'.repeat(4500));
    expect(sent.map((m) => m.content.length)).toEqual([2000, 2000, 500]);
  });

  it("n'envoie rien pour un texte vide ou fait d'espaces", async () => {
    const { client, fetched } = fakeClient();
    const messenger = new DiscordOwnerMessenger({ client, ownerUserId: OWNER_ID });
    await messenger.send('');
    await messenger.send('  \n ');
    expect(fetched).toEqual([]);
  });
});
