import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const entrypoint = resolve(dirname(fileURLToPath(import.meta.url)), '../containers/photon/entrypoint.sh');
const image = process.env.PHOTON_TEST_IMAGE || 'jdc-route-planner-setup-update-geocode-database';

function dataMount(path, readOnly = false) {
  const volume = process.env.TEST_SCRATCH_VOLUME;
  if (!volume) return `type=bind,src=${path},dst=/geocoder${readOnly ? ',readonly' : ''}`;
  const subpath = relative('/scratch', path);
  if (!subpath || isAbsolute(subpath) || subpath === '..' || subpath.startsWith('../'))
    throw new Error('Photon test data must be inside the test scratch volume.');
  return `type=volume,src=${volume},volume-subpath=${subpath},dst=/geocoder${readOnly ? ',readonly' : ''}`;
}

test('Photon update reports unwritable storage before downloading', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'photon-permissions-'));
  const data = join(directory, 'geocoder');
  const entrypointFixture = join(directory, 'entrypoint.sh');
  try {
    await chmod(directory, 0o755);
    await mkdir(data, { mode: 0o755 });
    if (!process.env.TEST_SCRATCH_VOLUME) {
      await writeFile(entrypointFixture, (await readFile(entrypoint, 'utf8')).replace(/\r\n/g, '\n'));
    }

    const run = (mode, root = false) => {
      const result = spawnSync('docker', [
        'run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp',
        ...(root ? ['--user', '0:0', '--cap-drop', 'ALL', '--cap-add', 'CHOWN',
          '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER'] : []),
        '--mount', dataMount(data),
        ...(!process.env.TEST_SCRATCH_VOLUME ? ['--mount', `type=bind,src=${entrypointFixture},dst=/app/entrypoint.sh,readonly`] : []),
        '-e', 'GEOCODER_DATA_ROOT=/geocoder', '--entrypoint', 'bash', image, '/app/entrypoint.sh', mode
      ], { encoding: 'utf8' });
      if (result.error) throw result.error;
      return result;
    };

    let result = run('update');
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Geocoder data directory '\/geocoder' is not writable/);
    await chmod(data, 0o777);
    await mkdir(join(data, 'downloads'), { mode: 0o755 });
    result = run('update');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Photon downloads directory '\/geocoder\/downloads' is not writable/);

    await symlink(directory, join(data, 'current'));
    result = run('prepare-storage', true);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expected a directory, not a symlink or file/);
    await unlink(join(data, 'current'));

    await mkdir(join(data, 'current', 'photon_data'), { recursive: true });
    await writeFile(join(data, 'downloads', 'cached'), 'cached data', { mode: 0o400 });
    await writeFile(join(data, 'current', 'photon_data', 'index'), 'index data', { mode: 0o400 });
    await mkdir(join(data, 'previous-test'));
    await writeFile(join(directory, 'outside'), 'outside');
    await symlink(join(directory, 'outside'), join(data, 'current', 'link'));
    const previousOwner = (await stat(join(data, 'previous-test'))).uid;
    const outsideOwner = (await stat(join(directory, 'outside'))).uid;

    for (let attempt = 0; attempt < 2; attempt++) {
      result = run('prepare-storage', true);
      assert.equal(result.status, 0, result.stderr);
    }
    const owners = spawnSync('docker', [
      'run', '--rm', '--network', 'none',
      '--mount', dataMount(data, true),
      '--entrypoint', 'stat', image, '-c', '%u:%g',
      '/geocoder', '/geocoder/downloads', '/geocoder/downloads/cached',
      '/geocoder/current/photon_data/index'
    ], { encoding: 'utf8' });
    if (owners.error) throw owners.error;
    assert.equal(owners.status, 0, owners.stderr);
    assert.deepEqual(owners.stdout.trim().split('\n'), Array(4).fill('10001:10001'));
    assert.equal((await stat(join(data, 'previous-test'))).uid, previousOwner);
    assert.equal((await stat(join(directory, 'outside'))).uid, outsideOwner);
    const readIndex = spawnSync('docker', [
      'run', '--rm', '--network', 'none',
      '--mount', dataMount(data, true),
      '--entrypoint', 'cat', image, '/geocoder/current/photon_data/index'
    ], { encoding: 'utf8' });
    if (readIndex.error) throw readIndex.error;
    assert.equal(readIndex.status, 0, readIndex.stderr);
    assert.equal(readIndex.stdout, 'index data');
    result = run('update');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Could not download the Photon dump checksum/);
  } finally {
    const cleanup = spawnSync('docker', [
      'run', '--rm', '--network', 'none', '--user', '0:0',
      '--mount', dataMount(data),
      '--entrypoint', 'sh', image, '-c',
      'rm -rf /geocoder/downloads /geocoder/current /geocoder/previous-test'
    ], { encoding: 'utf8' });
    if (cleanup.error) throw cleanup.error;
    assert.equal(cleanup.status, 0, cleanup.stderr);
    await rm(directory, { recursive: true, force: true });
  }
});
