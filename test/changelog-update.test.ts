import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const TESTS = fileURLToPath(
  new URL('../.github/scripts/changelog-update_test.sh', import.meta.url),
);

// Les cas sont dans le script bash, commun aux dépôts qui ont ce workflow.
it('changelog-update.sh : tous les cas de changelog-update_test.sh passent', () => {
  const { status, stdout, stderr } = spawnSync('bash', [TESTS], { encoding: 'utf8' });
  expect(stdout + stderr).toMatch(/changelog-update\.sh : \d+ cas OK\n$/);
  expect(status).toBe(0);
}, 60_000);
