// Test-only adapter: substitute artifact download, external Apache smoke and
// production frontend HTTP checks; execute the actual atomic frontend switch.
import fs from 'node:fs';
import path from 'node:path';
import { activatePreparedRelease, recoverActivation } from '../atomic-frontend.mjs';
export { contractFromVerifiedRelease } from '../atomic-production.mjs';

export function stageAtomicProduction({ commit, releases }) {
  const release = path.join(releases, commit);
  if (!fs.statSync(release).isDirectory()) throw new Error('Missing isolated prepared frontend');
  return { release };
}
export async function deployAtomicProduction({ commit, previousCommit, releases, pointer, state, sharedAssets, stableTest }) {
  const candidate = path.join(releases, commit);
  const previous = path.join(releases, previousCommit);
  if (fs.realpathSync(pointer) !== previous) throw new Error('Frontend previous identity drifted');
  const inventory = JSON.parse(fs.readFileSync(path.join(candidate, '.frontend-inventory.json'), 'utf8'));
  return activatePreparedRelease({
    releases, pointer, state, sharedAssets, stableTest, candidate, inventory,
    preflight: async () => ({ ok: true }),
    smoke: async () => {
      if (process.env.REHEARSAL_FAIL_ACTIVATION === '1') return { ok: false };
      return { ok: true };
    },
    rollbackSmoke: async () => ({ ok: true })
  });
}
export async function recoverAtomicProduction({ releases, state, pointer }) {
  return recoverActivation({ releases, state, pointer, rollbackSmoke: async () => ({ ok: true }) });
}
