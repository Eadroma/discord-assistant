import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INCIDENTS_CRON,
  incidentsStateKey,
  ServiceIncidents,
  TRACKED_COMPONENTS,
} from '../../src/modules/ServiceIncidents.js';
import type { OwnerMessenger } from '../../src/services/OwnerMessenger.js';
import {
  HttpStatusPageClient,
  STATUS_SERVICES,
  type StatusService,
} from '../../src/services/StatusPageClient.js';
import type { StateStore } from '../../src/services/StateStore.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';
import { fakeStatusFetch, incident, summary } from '../fixtures/statuspage/summary.js';

const ACTIONS = 'br0l2tvcx85d';
const COPILOT = 'pjmpxvq2cmr2';

function setup(options: { state?: StateStore; messenger?: OwnerMessenger } = {}): {
  pages: Partial<Record<StatusService, unknown>>;
  messenger: FakeMessenger;
  state: InMemoryStateStore;
  logger: FakeLogger;
  module: ServiceIncidents;
  run: () => Promise<void>;
} {
  const pages: Partial<Record<StatusService, unknown>> = {};
  const { fetch } = fakeStatusFetch(pages);
  const messenger = new FakeMessenger();
  const state = new InMemoryStateStore();
  const logger = new FakeLogger();
  const module = new ServiceIncidents({
    statusPages: new HttpStatusPageClient({ fetch }),
    messenger: options.messenger ?? messenger,
    state: options.state ?? state,
    config: { cron: DEFAULT_INCIDENTS_CRON },
    logger,
  });
  const run = async () => {
    const task = module.tasks[0];
    if (task === undefined) throw new Error('tâche absente');
    await task.run();
  };
  return { pages, messenger, state, logger, module, run };
}

describe('TRACKED_COMPONENTS', () => {
  it.each(STATUS_SERVICES)(
    'chaque id suivi de %s figure dans la fixture tirée du vrai summary.json',
    (service) => {
      const components = summary(service).components as { id: string; group: boolean }[];
      const ids = new Set(components.filter((c) => !c.group).map((c) => c.id));
      const missing = [...TRACKED_COMPONENTS[service]].filter((id) => !ids.has(id));
      expect(missing).toEqual([]);
    },
  );
});

describe('ServiceIncidents', () => {
  it('déclare la tâche check avec le cron reçu (15 min par défaut)', () => {
    const { module } = setup();
    expect(DEFAULT_INCIDENTS_CRON).toBe('*/15 * * * *');
    expect(module.tasks.map((t) => [t.name, t.cron])).toEqual([['check', '*/15 * * * *']]);
  });

  it('incident sur Actions : 1 DM, rien au passage suivant, puis 1 DM quand il disparaît', async () => {
    const { pages, messenger, state, run } = setup();
    pages.github = summary('github', [
      incident('abcd1234', [{ id: ACTIONS }], { name: 'Actions dégradées' }),
    ]);

    await run();
    expect(messenger.sent).toEqual([
      '**Incident GitHub** : Actions dégradées\n<https://stspg.io/abcd1234>',
    ]);
    expect(state.values.get(incidentsStateKey('github'))).toBe('["abcd1234"]');

    await run();
    expect(messenger.sent).toHaveLength(1);

    pages.github = summary('github');
    await run();
    expect(messenger.sent).toHaveLength(2);
    expect(messenger.sent[1]).toBe(
      '**Incident GitHub résolu** : Actions dégradées\n<https://www.githubstatus.com/incidents/abcd1234>',
    );
    expect(state.values.get(incidentsStateKey('github'))).toBe('[]');

    await run();
    expect(messenger.sent).toHaveLength(2);
  });

  it('incident passé à resolved : 1 DM de résolution', async () => {
    const { pages, messenger, run } = setup();
    pages.discord = summary('discord', [incident('abcd1234', [{ id: 'x7rnz0t7dpnp' }])]);
    await run();
    pages.discord = summary('discord', [
      incident('abcd1234', [{ id: 'x7rnz0t7dpnp' }], { status: 'resolved' }),
    ]);
    await run();
    expect(messenger.sent).toHaveLength(2);
    expect(messenger.sent[1]).toContain('**Incident Discord résolu**');
  });

  it('incident sur Copilot seulement : aucun DM, rien d’enregistré', async () => {
    const { pages, messenger, state, run } = setup();
    pages.github = summary('github', [incident('abcd1234', [{ id: COPILOT }])]);
    await run();
    expect(messenger.sent).toEqual([]);
    expect(state.writes).toEqual([]);
  });

  it('incident sans composant : aucun DM', async () => {
    const { pages, messenger, run } = setup();
    pages.github = summary('github', [incident('abcd1234', [])]);
    await run();
    expect(messenger.sent).toEqual([]);
  });

  it('deux composants de même nom (Builds) dans deux groupes : seul l’id suivi compte', async () => {
    const { pages, messenger, run } = setup();
    // « Builds » de Secure Compute : non suivi.
    pages.vercel = summary('vercel', [
      incident('aaaa1111', [{ id: 'pgvldl1nj3pn', group_id: '97734y7cq19g' }]),
    ]);
    await run();
    expect(messenger.sent).toEqual([]);

    // « Builds » de Build & Deploy : suivi.
    pages.vercel = summary('vercel', [
      incident('bbbb2222', [{ id: '7ckq6xr6nsbv', group_id: '47ltvgp4g9fb' }]),
    ]);
    await run();
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('**Incident Vercel**');
  });

  it('Secure Compute > Builds ou une région CDN hors d’Europe : aucun DM', async () => {
    const { pages, messenger, state, run } = setup();
    pages.vercel = summary('vercel', [
      incident('aaaa1111', [{ id: 'pgvldl1nj3pn', group_id: '97734y7cq19g' }]), // Builds, Secure Compute
      incident('bbbb2222', [{ id: 'jrd979g6ssl0', group_id: 'j7g76bfzc8hw' }]), // IAD1, Washington DC
    ]);
    await run();
    expect(messenger.sent).toEqual([]);
    expect(state.writes).toEqual([]);
  });

  it.each([
    ['Functions', 'kgcsn9c73xzf', null],
    ['CDG1', 'b6cvk63t98ky', 'j7g76bfzc8hw'],
  ])('incident sur %s : 1 DM à l’ouverture, 1 DM à la résolution', async (_name, id, group) => {
    const { pages, messenger, run } = setup();
    pages.vercel = summary('vercel', [incident('abcd1234', [{ id, group_id: group }])]);
    await run();
    await run();
    expect(messenger.sent).toEqual([
      '**Incident Vercel** : Incident abcd1234\n<https://stspg.io/abcd1234>',
    ]);
    pages.vercel = summary('vercel');
    await run();
    expect(messenger.sent).toHaveLength(2);
    expect(messenger.sent[1]).toBe(
      '**Incident Vercel résolu** : Incident abcd1234\n<https://www.vercel-status.com/incidents/abcd1234>',
    );
  });

  it('écriture de l’état en échec : ids gardés en mémoire, pas de DM en double, nouvel essai', async () => {
    const state = new InMemoryStateStore();
    let failWrites = true;
    const failing: StateStore = {
      get: (key) => state.get(key),
      set: (key, value) =>
        failWrites
          ? Promise.reject(Object.assign(new Error('disque'), { code: 'ENOSPC' }))
          : state.set(key, value),
      delete: (key) => state.delete(key),
      keys: (prefix) => state.keys(prefix),
    };
    const { pages, messenger, logger, run } = setup({ state: failing });
    pages.github = summary('github', [incident('abcd1234', [{ id: ACTIONS }])]);

    await run();
    expect(messenger.sent).toHaveLength(1);
    expect(logger.byLevel('error').map((e) => e.context)).toEqual([
      { service: 'github', code: 'ENOSPC' },
    ]);

    // Tour suivant, écriture toujours en échec : aucun DM de plus, l'écriture est retentée.
    await run();
    expect(messenger.sent).toHaveLength(1);
    expect(logger.byLevel('error')).toHaveLength(2);

    failWrites = false;
    await run();
    expect(messenger.sent).toHaveLength(1);
    expect(state.values.get(incidentsStateKey('github'))).toBe('["abcd1234"]');

    // Écrit : plus de nouvel essai tant que rien ne change.
    await run();
    expect(state.writes).toHaveLength(1);
  });

  it('page en erreur 500 pendant un incident suivi : aucun DM de résolution, une ligne de journal', async () => {
    const { pages, messenger, state, logger, run } = setup();
    pages.github = summary('github', [incident('abcd1234', [{ id: ACTIONS }])]);
    await run();
    const writes = state.writes.length;

    pages.github = new Response('erreur', { status: 500 });
    await run();
    expect(messenger.sent).toHaveLength(1);
    expect(state.writes).toHaveLength(writes);
    expect(state.values.get(incidentsStateKey('github'))).toBe('["abcd1234"]');
    expect(logger.byLevel('warn')).toEqual([
      {
        level: 'warn',
        scope: undefined,
        message: 'page de statut illisible',
        context: { service: 'github', code: '500' },
      },
    ]);
  });

  it('délai, réseau ou JSON invalide : journalisé avec le service et le code, aucun DM', async () => {
    const { pages, messenger, logger, run } = setup();
    pages.github = new DOMException('délai', 'TimeoutError');
    pages.discord = new TypeError('fetch failed');
    pages.vercel = new Response('<html>', { status: 200 });
    await run();
    expect(messenger.sent).toEqual([]);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { service: 'github', code: 'timeout' },
      { service: 'discord', code: 'network' },
      { service: 'vercel', code: 'invalid-response' },
    ]);
  });

  it('une page en panne n’empêche pas les autres', async () => {
    const { pages, messenger, run } = setup();
    pages.github = new Response('erreur', { status: 503 });
    pages.discord = summary('discord', [incident('abcd1234', [{ id: 'rhznvxg4v7yh' }])]);
    await run();
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('**Incident Discord**');
  });

  it('incident déjà signalé avant un redémarrage : aucun nouveau DM, résolution sans titre', async () => {
    const state = new InMemoryStateStore({ [incidentsStateKey('github')]: '["abcd1234"]' });
    const { pages, messenger, run } = setup({ state });
    pages.github = summary('github', [incident('abcd1234', [{ id: ACTIONS }])]);
    await run();
    expect(messenger.sent).toEqual([]);

    pages.github = summary('github');
    await run();
    expect(messenger.sent).toEqual([
      '**Incident GitHub résolu**\n<https://www.githubstatus.com/incidents/abcd1234>',
    ]);
  });

  it('état invalide : traité comme vide, avec un avertissement', async () => {
    const state = new InMemoryStateStore({ [incidentsStateKey('github')]: '["../x"]' });
    const { pages, messenger, logger, run } = setup({ state });
    pages.github = summary('github', [incident('abcd1234', [{ id: ACTIONS }])]);
    await run();
    expect(messenger.sent).toHaveLength(1);
    expect(logger.byLevel('warn').map((e) => e.message)).toEqual([
      'état des incidents invalide, traité comme vide',
    ]);
  });

  it('DM en échec : l’incident n’est pas marqué signalé et repart au tour suivant', async () => {
    const sent: string[] = [];
    let fail = true;
    const messenger: OwnerMessenger = {
      send: (text) => {
        if (fail) return Promise.reject(Object.assign(new Error('x'), { code: 50007 }));
        sent.push(text);
        return Promise.resolve();
      },
    };
    const { pages, state, logger, run } = setup({ messenger });
    pages.github = summary('github', [incident('abcd1234', [{ id: ACTIONS }])]);
    await run();
    expect(state.writes).toEqual([]);
    expect(logger.byLevel('error').map((e) => e.context)).toEqual([
      { service: 'github', code: '50007' },
    ]);

    fail = false;
    await run();
    expect(sent).toHaveLength(1);
  });

  it('titre hostile : mentions, liens masqués et URL neutralisés', async () => {
    const { pages, messenger, run } = setup();
    pages.github = summary('github', [
      incident('abcd1234', [{ id: ACTIONS }], {
        name: '@everyone [clic](https://evil.example) https://evil.example <@123>',
      }),
    ]);
    await run();
    const text = messenger.sent[0] ?? '';
    expect(text).not.toMatch(/(?<!\\)@everyone/);
    expect(text).not.toContain('](');
    expect(text).not.toContain('https://evil');
    expect(text).not.toContain('<@');
  });
});
