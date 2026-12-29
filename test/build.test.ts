import { expect, test } from 'bun:test';
import { buildTargets, releaseAsset } from '../scripts/build';

test('release assets match the Archon installer and the native CI matrix', async () => {
  const assets = buildTargets(['--all']).map(releaseAsset).sort();
  expect(assets).toEqual([
    'archon-forge-gitlab-darwin-arm64',
    'archon-forge-gitlab-darwin-x64',
    'archon-forge-gitlab-linux-arm64',
    'archon-forge-gitlab-linux-x64',
    'archon-forge-gitlab-windows-x64.exe',
  ]);
  const workflow = Bun.YAML.parse(
    await Bun.file(new URL('../.github/workflows/release.yml', import.meta.url)).text(),
  );
  const matrix = workflow.jobs.build.strategy.matrix.include;
  expect(matrix.map(({ platform, extension = '' }) =>
    `archon-forge-gitlab-${platform}${extension}`
  ).sort()).toEqual(assets);
});

test('compile for the current computer by default or a specific supported target', () => {
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  expect(buildTargets([])).toEqual([`bun-${platform}-${process.arch}`]);
  expect(buildTargets(['--target=bun-linux-arm64'])).toEqual(['bun-linux-arm64']);
  expect(() => buildTargets(['--all', '--target=bun-linux-arm64'])).toThrow();
  expect(() => releaseAsset('bun-../../unexpected')).toThrow();
});
