import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const entrypoint = resolve(dirname(fileURLToPath(import.meta.url)), '../containers/photon/entrypoint.sh');
const image = 'jdc-route-planner-setup-update-geocode-database';

test('Photon update reports unwritable storage before downloading', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'photon-permissions-'));
  const data = join(directory, 'geocoder');
  try {
    await chmod(directory, 0o755);
    await mkdir(data, { mode: 0o755 });

    const runUpdate = () => {
      const result = spawnSync('docker', [
        'run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp',
        '--mount', `type=bind,src=${data},dst=/geocoder`,
        '--mount', `type=bind,src=${entrypoint},dst=/app/entrypoint.sh,readonly`,
        '-e', 'GEOCODER_DATA_ROOT=/geocoder', '--entrypoint', 'bash', image, '/app/entrypoint.sh', 'update'
      ], { encoding: 'utf8' });
      if (result.error) throw result.error;
      assert.equal(result.status, 1, result.stderr);
      return result.stderr;
    };

    assert.match(runUpdate(), /Geocoder data directory '\/geocoder' is not writable/);
    await chmod(data, 0o777);
    await mkdir(join(data, 'downloads'), { mode: 0o755 });
    assert.match(runUpdate(), /Photon downloads directory '\/geocoder\/downloads' is not writable/);
    await chmod(join(data, 'downloads'), 0o777);
    assert.match(runUpdate(), /Could not download the Photon dump checksum/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
