import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonFileStateStore, STATE_FILE } from '../../src/services/StateStore.js';
import { FakeLogger } from '../doubles/FakeLogger.js';

const KEY = 'lastContactMessageId';
// Id factice.
const ID = '500000000000000005';

describe('JsonFileStateStore', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'state-test-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function store(dir = root) {
    const logger = new FakeLogger();
    return { store: new JsonFileStateStore({ dir, logger }), logger };
  }

  it('relit ce qui a été écrit, y compris depuis une autre instance', async () => {
    const { store: first } = store();
    await first.set(KEY, ID);
    expect(await first.get(KEY)).toBe(ID);
    expect(await store().store.get(KEY)).toBe(ID);
    expect(JSON.parse(await readFile(join(root, STATE_FILE), 'utf8'))).toEqual({ [KEY]: ID });
  });

  it('garde les autres clés', async () => {
    const { store: s } = store();
    await s.set('autre', 'valeur');
    await s.set(KEY, ID);
    expect(await s.get('autre')).toBe('valeur');
  });

  it('renvoie undefined sans fichier, sans avertir', async () => {
    const { store: s, logger } = store();
    expect(await s.get(KEY)).toBeUndefined();
    expect(logger.entries).toEqual([]);
  });

  it.each([
    ['du JSON corrompu', '{"lastContactMessageId": '],
    ['un tableau', '["x"]'],
    ['une valeur non textuelle', '{"lastContactMessageId": 5}'],
  ])(
    'avertit sans le contenu et traite %s comme vide, puis le remplace',
    async (_label, content) => {
      await writeFile(join(root, STATE_FILE), content);
      const { store: s, logger } = store();
      expect(await s.get(KEY)).toBeUndefined();
      expect(logger.byLevel('warn')).toHaveLength(1);
      expect(JSON.stringify(logger.entries)).not.toContain(content);
      await s.set(KEY, ID);
      expect(await s.get(KEY)).toBe(ID);
    },
  );

  it('crée le dossier s’il manque', async () => {
    const dir = join(root, 'a', 'b');
    const { store: s } = store(dir);
    expect(await s.get(KEY)).toBeUndefined();
    await s.set(KEY, ID);
    expect(await s.get(KEY)).toBe(ID);
  });

  it.skipIf(process.platform === 'win32')('écrit le fichier en mode 600', async () => {
    const { store: s } = store();
    await s.set(KEY, ID);
    expect((await stat(join(root, STATE_FILE))).mode & 0o777).toBe(0o600);
  });

  it('ne laisse aucun fichier temporaire, même avec des écritures simultanées', async () => {
    const { store: s } = store();
    await Promise.all([s.set(KEY, '500000000000000001'), s.set(KEY, ID), s.set('autre', 'x')]);
    expect(await readdir(root)).toEqual([STATE_FILE]);
    expect(await s.get(KEY)).toBe(ID);
    expect(await s.get('autre')).toBe('x');
  });

  describe('écriture impossible (STATE_DIR est un fichier)', () => {
    async function blocked() {
      const dir = join(root, 'fichier');
      await writeFile(dir, '');
      return { dir, ...store(dir) };
    }

    it('garde l’état en mémoire : get, keys et delete le voient ; une seule erreur au journal', async () => {
      const { store: s, logger } = await blocked();
      await s.set(KEY, ID);
      await s.set('weekly:a', '1');
      await s.set('weekly:b', '2');
      await s.delete('weekly:a');
      expect(await s.get(KEY)).toBe(ID);
      expect(await s.get('weekly:a')).toBeUndefined();
      expect(await s.keys('weekly:')).toEqual(['weekly:b']);
      expect(s.issue()).toMatch(/^E[A-Z]+$/);
      expect(logger.byLevel('error').map((e) => e.context)).toEqual([{ code: s.issue() }]);
      expect(JSON.stringify(logger.entries)).not.toContain(root);
    });

    it('écrit tout ce qui était en attente dès que le dossier redevient inscriptible', async () => {
      const { dir, store: s, logger } = await blocked();
      await s.set(KEY, ID);
      await s.set('supprimee', 'x');
      await s.delete('supprimee');
      await rm(dir);
      await s.set('autre', 'y');
      expect(s.issue()).toBeUndefined();
      expect(JSON.parse(await readFile(join(dir, STATE_FILE), 'utf8'))).toEqual({
        [KEY]: ID,
        autre: 'y',
      });
      expect(logger.byLevel('info')).toHaveLength(1);
    });

    it('checkWritable réussi avec un changement en attente : issue() garde le code jusqu’à l’écriture', async () => {
      const { dir, store: s, logger } = await blocked();
      await s.set(KEY, ID);
      const code = s.issue();
      expect(code).toMatch(/^E[A-Z]+$/);
      await rm(dir);
      await s.checkWritable();
      expect(s.issue()).toBe(code);
      expect(logger.byLevel('info')).toEqual([]);
      await s.set('autre', 'y');
      expect(s.issue()).toBeUndefined();
    });

    it('une tâche qui rejette (journal en panne) : erreur rendue à l’appelant, la file continue', async () => {
      const { dir, store: s, logger } = await blocked();
      logger.error = () => {
        throw new Error('journal en panne');
      };
      await expect(s.set(KEY, ID)).rejects.toThrow('journal en panne');
      await rm(dir);
      await s.set('autre', 'y');
      expect(await s.get('autre')).toBe('y');
      expect(await s.get(KEY)).toBe(ID);
    });

    it('checkWritable le détecte avant toute écriture, sans rejeter', async () => {
      const { store: s } = await blocked();
      expect(s.issue()).toBeUndefined();
      await s.checkWritable();
      expect(s.issue()).toMatch(/^E[A-Z]+$/);
      // Le fichier d'état est illisible lui aussi : vide, pas une erreur pour le module.
      expect(await s.get(KEY)).toBeUndefined();
    });
  });

  it('checkWritable sur un dossier inscriptible : rien au journal, aucun fichier laissé', async () => {
    const { store: s, logger } = store();
    await s.checkWritable();
    expect(s.issue()).toBeUndefined();
    expect(logger.entries).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  // root ignore les droits : le test n'aurait pas de sens.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'dossier en lecture seule : l’état existant reste lu, les changements s’y ajoutent en mémoire',
    async () => {
      await store().store.set('ancienne', 'valeur');
      const before = await readFile(join(root, STATE_FILE), 'utf8');
      await chmod(root, 0o500);
      try {
        const { store: s } = store();
        await s.checkWritable();
        expect(s.issue()).toBe('EACCES');
        await s.set(KEY, ID);
        expect([await s.get('ancienne'), await s.get(KEY)]).toEqual(['valeur', ID]);
        expect(await readFile(join(root, STATE_FILE), 'utf8')).toBe(before);
      } finally {
        await chmod(root, 0o700);
      }
    },
  );

  it('state.json en mode 000 dans un dossier inscriptible : compté comme vide, jamais remplacé', async () => {
    const file = join(root, STATE_FILE);
    await store().store.set('ancienne', 'valeur');
    await chmod(file, 0o000);
    const { store: s } = store();
    // Sans effet pour root (et sous Windows) : l'erreur de lecture est alors simulée.
    const readable = await readFile(file).then(
      () => true,
      () => false,
    );
    const simulated = readable
      ? vi
          .spyOn(s as unknown as { read(): Promise<Record<string, string>> }, 'read')
          .mockRejectedValue(Object.assign(new Error('lecture refusée'), { code: 'EACCES' }))
      : undefined;

    await s.checkWritable();
    expect(s.issue()).toBe('EACCES');
    // Choix voulu : un fichier illisible compte comme vide, comme un fichier corrompu. get ne rejette
    // pas et ne connaît plus l'ancienne valeur ; le DM de santé l'annonce au démarrage.
    await expect(s.get('ancienne')).resolves.toBeUndefined();
    await expect(s.set(KEY, ID)).resolves.toBeUndefined();
    expect(await s.get(KEY)).toBe(ID);

    simulated?.mockRestore();
    await chmod(file, 0o600);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ancienne: 'valeur' });
    // Lisible de nouveau : la prochaine écriture complète le fichier.
    await s.set('autre', 'y');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      ancienne: 'valeur',
      [KEY]: ID,
      autre: 'y',
    });
  });

  it('delete supprime la clé et garde les autres, y compris depuis une autre instance', async () => {
    const { store: first } = store();
    await first.set('weekly:2026-12-01', '{}');
    await first.set(KEY, ID);
    await first.delete('weekly:2026-12-01');
    const { store: second } = store();
    expect(await second.get('weekly:2026-12-01')).toBeUndefined();
    expect(await second.get(KEY)).toBe(ID);
  });

  it('delete d’une clé absente : sans effet, fichier non réécrit', async () => {
    const { store: s } = store();
    await s.delete('absente');
    await expect(readdir(root)).resolves.toEqual([]);
  });

  it('keys ne renvoie que les clés du préfixe, triées', async () => {
    const { store: s } = store();
    await s.set('weekly:2026-12-02', '{}');
    await s.set(KEY, ID);
    await s.set('weekly:2026-12-01', '{}');
    await s.set('weeklyx', '{}');
    expect(await s.keys('weekly:')).toEqual(['weekly:2026-12-01', 'weekly:2026-12-02']);
    expect(await s.keys('inconnu:')).toEqual([]);
  });

  it('keys refuse un préfixe vide', async () => {
    const { store: s } = store();
    await expect(s.keys('')).rejects.toThrow(RangeError);
  });

  it('set, delete et keys passent par la même file : keys voit les écritures demandées avant', async () => {
    const { store: s } = store();
    const writes = [
      s.set('weekly:a', '1'),
      s.set('weekly:b', '2'),
      s.delete('weekly:a'),
      s.set('weekly:c', '3'),
    ];
    const listed = s.keys('weekly:');
    await Promise.all(writes);
    expect(await listed).toEqual(['weekly:b', 'weekly:c']);
  });
});
