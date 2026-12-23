import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import patchLoadedTime from './artplayer-buffer-loader.cjs';

const entry = createRequire(import.meta.url).resolve('artplayer').replace(/\.js$/, '.mjs');
const source = readFileSync(entry, 'utf8');

it('reads a single buffered snapshot per Artplayer loadedTime calculation', () => {
  const patched = patchLoadedTime(source);
  const mix = patched.slice(patched.indexOf('function loadedMix('), patched.indexOf('function miniMix('));
  const mount = new Function('def', mix + '\nreturn loadedMix;')(Object.defineProperty);
  const counts = [2, 2, 3, 1, 0, 3];
  let reads = 0;
  const video = {
    duration: 100,
    get buffered() {
      const length = counts[reads++];
      return { length, end(i: number) {
        if (i >= length) throw new RangeError('stale buffer index');
        return (i + 1) * 10;
      }};
    },
  };
  const art = { template: { $video: video }, loadedTime: 0 };
  mount(art);
  expect(counts.map(() => art.loadedTime)).toEqual([20, 20, 30, 10, 0, 30]);
  expect(reads).toBe(counts.length);
});

it('requires review when the upstream getter changes', () => {
  expect(() => patchLoadedTime('')).toThrow(/Artplayer/);
  expect(() => patchLoadedTime(source + source)).toThrow(/Artplayer/);
});
