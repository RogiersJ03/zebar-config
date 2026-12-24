// Builds the media helper for this system and puts it in `bin`. The bar works
// without it, so a missing Rust doesn't fail the build.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const helper = import.meta.dirname;
const bin = join(helper, '..', 'bin');
const name = process.platform === 'win32' ? 'media-helper.exe' : 'media-helper';

function build() {
  if (!['win32', 'darwin'].includes(process.platform)) {
    console.warn('\nSkipped the media helper: it does not support this system yet. See "Linux" in the README.');
    return;
  }

  const target = join(helper, 'target');
  const { error, status } = spawnSync(
    'cargo',
    ['build', '--release', '--locked', '--manifest-path', join(helper, 'Cargo.toml'), '--target-dir', target],
    { stdio: 'inherit' },
  );
  if (error?.code === 'ENOENT') {
    console.warn('\nSkipped the media helper: install Rust from https://rustup.rs to build it.');
    return;
  }
  if (error) throw error;
  if (status !== 0) {
    process.exitCode = status ?? 1;
    return;
  }

  mkdirSync(bin, { recursive: true });
  for (const file of readdirSync(bin)) {
    if (!file.endsWith('.old')) continue;
    try {
      rmSync(join(bin, file));
    } catch {
      // It is still running.
    }
  }
  // Windows can't replace a program that is running, but it can rename it.
  try {
    renameSync(join(bin, name), join(bin, `${name}.${Date.now()}.old`));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  copyFileSync(join(target, 'release', name), join(bin, name));
  console.log(`\nBuilt bin/${name}. Reopen the bar in Zebar to use it.`);
}

build();
