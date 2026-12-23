import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { Drawer } from './drawer';

vi.mock('./icon', () => ({ Icon: () => null }));
const effects = vi.hoisted(() => [] as (() => unknown)[]);
vi.mock('react', async load => ({
  ...await load<typeof import('react')>(),
  useEffect: (effect: () => unknown) => effects.push(effect),
}));

afterEach(() => {
  effects.length = 0;
  vi.unstubAllGlobals();
});

it('P7-19 leaves the history drawer open when Escape dismisses the pin confirmation', () => {
  const onClose = vi.fn();
  const window = new EventTarget();
  let overlay = 'dialog[open]';
  vi.stubGlobal('React', React);
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', {
    body: { style: {} },
    querySelector: (selector: string) => overlay && selector.split(/,\s*/).includes(overlay),
  });
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const props = { open: true, title: '观看历史', onClose, children: null };
  renderToStaticMarkup(React.createElement(Drawer, props));
  const cleanups = effects.map(effect => effect());
  const escape = () => window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
  escape();
  overlay = '[role="alertdialog"]';
  escape();
  expect(onClose).not.toHaveBeenCalled();
  overlay = '';
  escape();
  expect(onClose).toHaveBeenCalledTimes(1);
  for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();
});
