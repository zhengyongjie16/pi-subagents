import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { visibleWidth, type TUI } from '@earendil-works/pi-tui';
import { stripVTControlCharacters } from 'node:util';
import type { AgentWidgetSnapshot } from '../src/core.js';
import { AgentSummaryWidget, type AgentStatusCounts } from '../src/widget.js';

type Widget = { render(width: number): string[]; invalidate(): void; dispose(): void };
type Factory = (tui: TUI, theme: Theme) => Widget;

const plainTheme = { fg: (_color: string, text: string) => text } as Theme;
const emptyCounts = { running: 0, completed: 0, errored: 0, interrupted: 0 };
const controllers: AgentSummaryWidget[] = [];
const timers = new Map<unknown, () => void>();
let restoreTimers: () => void;

beforeEach(() => {
  const schedule = spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void) => {
    const timer = { unref() {} };
    timers.set(timer, run);
    return timer;
  }) as typeof setInterval);
  const cancel = spyOn(globalThis, 'clearInterval').mockImplementation((timer) => {
    timers.delete(timer);
  });
  restoreTimers = () => {
    cancel.mockRestore();
    schedule.mockRestore();
    timers.clear();
  };
});

afterEach(() => {
  for (const widget of controllers.splice(0)) widget.dispose();
  restoreTimers();
});

function tickTimers() {
  for (const run of [...timers.values()]) run();
}

function snapshot(extra: Partial<AgentWidgetSnapshot> = {}): AgentWidgetSnapshot {
  return { taskName: 'worker', status: 'running', activeTools: [], ...extra };
}

function controller(
  getSnapshots: () => readonly AgentWidgetSnapshot[],
  getStatusCounts?: () => AgentStatusCounts,
  onError = mock((_error: unknown) => {}),
) {
  const widget = new AgentSummaryWidget(getSnapshots, onError, getStatusCounts);
  controllers.push(widget);
  return widget;
}

function host({
  mode = 'tui',
  parentId = 'parent',
  rows = 24,
}: {
  mode?: ExtensionContext['mode'];
  parentId?: string;
  rows?: number;
} = {}) {
  let component: Widget | undefined;
  const tui = { terminal: { rows }, requestRender: mock(() => {}) } as unknown as TUI;
  const setWidget = mock((_key: string, factory?: Factory) => {
    component?.dispose();
    component = factory?.(tui, plainTheme);
  });
  const ui = { theme: plainTheme, setWidget };
  const ctx = {
    mode,
    ui,
    sessionManager: { getSessionId: () => parentId },
  } as unknown as ExtensionContext;
  return {
    ctx,
    ui,
    get component() {
      return component;
    },
    render(width = 120) {
      return component?.render(width) ?? [];
    },
    text(width = 120) {
      return this.render(width).map(stripVTControlCharacters).join('\n');
    },
  };
}

test('shows initialization, then deduplicated active tools, then the first public line', () => {
  const preview = '\n\x1b]8;;https://example.invalid\x07公开 😀\x1b]8;;\x07\x85private second line';
  let agent = snapshot({
    status: 'pending_init',
    activeTools: ['mcp__read', 'mcp__read'],
    responsePreview: preview,
  });
  const view = host();
  const widget = controller(() => [agent]);
  widget.attach(view.ctx);
  expect(view.text()).toMatch(/initializ/);
  expect(view.text()).not.toContain('mcp__read');

  agent = { ...agent, status: 'running' };
  widget.refresh();
  const active = view.text();
  expect(active.match(/mcp__read/g)).toHaveLength(1);
  expect(active).not.toContain('公开');

  agent = { ...agent, activeTools: [] };
  widget.refresh();
  expect(view.text()).toContain('公开 😀');
  expect(view.text()).not.toMatch(/private second line|https:\/\/|\x85/);
});

test('updates elapsed time across minute and hour boundaries without padding', () => {
  let elapsedMs: number | undefined;
  const view = host();
  controller(() => [snapshot({ elapsedMs })]).attach(view.ctx);

  const cases = [
    [undefined, ''],
    [-1, ''],
    [NaN, ''],
    [Infinity, ''],
    [0, '0s'],
    [999, '0s'],
    [1_999, '1s'],
    [59_999, '59s'],
    [60_000, '1m 0s'],
    [61_999, '1m 1s'],
    [3_599_999, '59m 59s'],
    [3_600_000, '1h 0s'],
    [3_601_000, '1h 1s'],
    [3_661_000, '1h 1m 1s'],
    [90_121_000, '25h 2m 1s'],
  ] as const;
  for (const [ms, duration] of cases) {
    elapsedMs = ms;
    tickTimers();
    const row = stripVTControlCharacters(view.render()[1]);
    expect(row).toEndWith(duration ? `worker · ${duration}` : 'worker');
  }
});

test.each([
  [32, 4_500, '4s'],
  [36, 39_599_000, '10h 59m 59s'],
] as const)('preserves thinking, context and elapsed data at width %i', (width, elapsedMs, duration) => {
  const view = host();
  const modelId = '中文-very-long-model-id'.repeat(10);
  controller(() => [
    snapshot({
      provider: 'provider',
      modelId,
      thinking: 'high',
      color: 'blue',
      tokens: 8_200,
      contextUsage: { contextWindow: 500_000, tokens: 0, percent: 0 },
      compactionCount: 2,
      elapsedMs,
    }),
  ]).attach(view.ctx);

  const row = view.render(width)[1];
  expect(visibleWidth(row)).toBeLessThanOrEqual(width);
  for (const value of ['worker', '/high', '8.2k', '0%', '↓2']) {
    expect(row).toContain(value);
  }
  expect(row).not.toContain(modelId);
  expect(stripVTControlCharacters(row)).toEndWith(` ${duration}`);
});

test('keeps the whole timer on the compact status row when space permits', () => {
  const view = host();
  controller(() => [
    snapshot({ thinking: 'high', tokens: 8_200, elapsedMs: 39_599_000 }),
  ]).attach(view.ctx);

  expect(stripVTControlCharacters(view.render(26)[1])).toBe('worker running 10h 59m 59s');
  expect(stripVTControlCharacters(view.render(25)[1])).toBe('worker running');
});

test('counts all agents while reserving editor space in a short terminal', () => {
  const agents = Array.from({ length: 8 }, (_, index) => snapshot({ taskName: 'worker-' + index }));
  const view = host({ rows: 16 });
  controller(
    () => agents,
    () => ({ ...emptyCounts, running: agents.length, completed: 3 }),
  ).attach(view.ctx);

  expect(view.render()).toHaveLength(6);
  expect(view.text()).toContain('8 running');
  expect(view.text()).toContain('3 completed');
  expect(view.text()).toContain('worker-0');
  expect(view.text()).not.toContain('worker-7');
  expect(view.text()).toContain('+6');
});

test('samples on timer ticks and keeps the same mount across parent contexts', () => {
  let name = 'before';
  const sample = mock(() => [snapshot({ taskName: name })]);
  const view = host();
  const widget = controller(sample);
  widget.attach(view.ctx);
  const mounted = view.component;
  widget.attach({ ...view.ctx });

  const samples = sample.mock.calls.length;
  name = 'after';
  mounted!.invalidate();
  expect(view.text()).toContain('before');
  expect(sample).toHaveBeenCalledTimes(samples);
  expect(view.component).toBe(mounted);

  tickTimers();
  expect(view.text()).toContain('after');
  expect(sample).toHaveBeenCalledTimes(samples + 1);
  expect(view.ui.setWidget).toHaveBeenCalledTimes(1);
});

test('stops sampling on settlement and rejects stale callbacks after unmount', () => {
  let agents = [snapshot()];
  let counts = { ...emptyCounts, running: 1 };
  const sample = mock(() => agents);
  const view = host();
  const widget = controller(sample, () => counts);
  widget.attach(view.ctx);
  const mounted = view.component;
  const stale = [...timers.values()];

  agents = [];
  counts = { ...emptyCounts, completed: 1 };
  tickTimers();
  expect(timers.size).toBe(0);
  expect(view.render()).toHaveLength(1);
  expect(view.text()).toContain('1 completed');

  counts = emptyCounts;
  widget.refresh();
  expect(view.component).toBeUndefined();
  const samples = sample.mock.calls.length;
  for (const run of stale) run();
  expect(sample).toHaveBeenCalledTimes(samples);
  expect(mounted!.render(120)).toEqual([]);
});

test('releases the old widget on parent or mode changes', () => {
  const first = host({ parentId: 'first' });
  const next = host({ parentId: 'next' });
  const rpc = host({ mode: 'rpc' });
  let name = 'first worker';
  const sample = mock(() => [snapshot({ taskName: name })]);
  const widget = controller(sample);
  widget.attach(first.ctx);

  name = 'next worker';
  widget.attach(next.ctx);
  expect(first.component).toBeUndefined();
  expect(next.text()).toContain(name);

  const samples = sample.mock.calls.length;
  widget.attach(rpc.ctx);
  expect(next.component).toBeUndefined();
  expect(rpc.ui.setWidget).not.toHaveBeenCalled();
  expect(sample).toHaveBeenCalledTimes(samples);
  expect(timers.size).toBe(0);
});

test('retries sampling errors and keeps the last good snapshot until a complete sample succeeds', () => {
  let name = 'initial worker';
  let failed = true;
  const failure = new Error('status source failed');
  const errors = mock((_error: unknown) => {});
  const view = host();
  controller(
    () => [snapshot({ taskName: name })],
    () => {
      if (failed) throw failure;
      return { ...emptyCounts, running: 1 };
    },
    errors,
  ).attach(view.ctx);

  expect(view.component).toBeUndefined();
  tickTimers();
  expect(errors).toHaveBeenCalledTimes(1);

  failed = false;
  tickTimers();
  expect(view.text()).toContain(name);

  name = 'updated worker';
  failed = true;
  tickTimers();
  expect(view.text()).toContain('initial worker');
  failed = false;
  tickTimers();
  expect(view.text()).toContain(name);
});

test('a broken renderer keeps the browser shortcut and reports outside the render call', async () => {
  const failure = new Error('theme failed');
  const errors = mock((_error: unknown) => {});
  const view = host();
  controller(() => [snapshot()], undefined, errors).attach(view.ctx);
  view.ui.theme = {
    fg() {
      throw failure;
    },
  } as Theme;

  expect(view.text()).toBe('/subagents');
  expect(view.text()).toBe('/subagents');
  expect(errors).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(errors).toHaveBeenCalledTimes(1);
  expect(errors).toHaveBeenCalledWith(failure);

  view.ui.theme = plainTheme;
  expect(view.text()).toContain('worker');
  expect(view.ui.setWidget).toHaveBeenCalledTimes(1);
});
