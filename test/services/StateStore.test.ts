import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

  it('rejette une écriture impossible sans bloquer les suivantes', async () => {
    // Le dossier d'état est un fichier : mkdir échoue.
    const blocker = join(root, 'fichier');
    await writeFile(blocker, '');
    const { store: broken } = store(blocker);
    await expect(broken.set(KEY, ID)).rejects.toThrow();
    await rm(blocker);
    await broken.set(KEY, ID);
    expect(await broken.get(KEY)).toBe(ID);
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
