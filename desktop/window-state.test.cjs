const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { visibleBounds, rememberPlacement } = require('./window-state.cjs');

const primary = { workArea: { x: 0, y: 0, width: 1080, height: 720 } };
const secondary = { workArea: { x: -1920, y: 0, width: 1920, height: 1080 } };
const screen = Object.assign(new EventEmitter(), {
  getPrimaryDisplay: () => primary,
  getDisplayMatching: rect => rect.x < 0 ? secondary : primary,
});

test('placement preserves negative secondary positions, clamps resized screens and rejects corrupt bounds', () => {
  const bounds = { x: -1800, y: 70, width: 900, height: 600 };
  assert.deepEqual(visibleBounds(bounds, screen), bounds);
  assert.deepEqual(visibleBounds({ ...bounds, x: 1000, width: 1510 }, screen),
    { x: 0, y: 70, width: 1080, height: 600 });
  assert.deepEqual(visibleBounds({ ...bounds, x: 'invalid' }, screen), primary.workArea);
});

test('removal during fullscreen restores a visible window after exit and detaches screen listeners', async () => {
  let current = { x: -1800, y: 70, width: 900, height: 600 };
  const monitor = Object.assign(new EventEmitter(), { getDisplayMatching: () => primary });
  const win = Object.assign(new EventEmitter(), {
    isFullScreen: () => false, isMinimized: () => false, isMaximized: () => false, isDestroyed: () => false,
    getNormalBounds: () => current, setBounds: bounds => { current = bounds; }, webContents: new EventEmitter(),
  });
  rememberPlacement(win, '', monitor, { bounds: current, maximized: false }, () => {});
  win.emit('enter-full-screen');
  monitor.emit('display-removed');
  assert.equal(current.x, -1800);
  win.emit('leave-full-screen');
  await wait(160);
  assert.deepEqual(current, { x: 0, y: 70, width: 900, height: 600 });
  win.emit('closed');
  assert.equal(monitor.listenerCount('display-removed'), 0);
});
