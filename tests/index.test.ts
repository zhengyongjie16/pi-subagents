import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { visibleWidth, type Component, type TuiMode } from '@earendil-works/pi-tui';
import { Value } from 'typebox/value';
import type {
  AgentCompletionEvent,
  AgentInfo,
  AgentManagerOptions,
  SubagentConfig,
} from '../src/core.js';
import { useTestAgentDir } from './utils.js';

const agentDir = useTestAgentDir();
const { AgentManager, parentScopeKey } = await import('../src/core.js');
const { default: registerExtension } = await import('../src/index.js');
const configFile = path.join(agentDir, 'pi-subagents', 'config.json');

type EventHandler = (event: object, ctx: ExtensionContext) => unknown;
type CompletionMessage = Parameters<ExtensionAPI['sendMessage']>[0] & {
  content: string;
  details: {
    agent_name: string;
    status: 'completed' | 'errored';
    notificationId: string;
    fullOutputPath?: string;
  };
};
type Delivery = Parameters<ExtensionAPI['sendMessage']>[1];
type Panel = Component & { dispose?(): void };

function createHost() {
  const storageDir = fs.mkdtempSync(path.join(agentDir, 'index-'));
  const previousConfig = fs.existsSync(configFile) ? fs.readFileSync(configFile) : undefined;
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  function configure(config: Partial<SubagentConfig> = {}) {
    fs.writeFileSync(configFile, JSON.stringify({ storageDir, retentionDays: 0, ...config }));
  }
  configure();

  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, EventHandler[]>();
  const commands = new Map<string, Parameters<ExtensionAPI['registerCommand']>[1]>();
  const shortcuts = new Map<string, Parameters<ExtensionAPI['registerShortcut']>[1]>();
  const messages: Array<{ message: CompletionMessage; delivery: Delivery }> = [];
  const diagnostics: Array<{ text: string; level?: string }> = [];
  const activeAgents = new Map<
    string,
    ReturnType<InstanceType<typeof AgentManager>['getActiveAgents']>
  >();
  const theme = { fg: (_color: string, text: string) => text };
  const tui = {
    mode: 'regular' as TuiMode,
    terminal: { columns: 100, rows: 24 },
    requestRender() {},
  };
  type WidgetFactory = (terminalUi: typeof tui, palette: typeof theme) => Panel;
  const widgets = new Map<string, WidgetFactory>();
  const panels: Array<{ component: Panel; overlay: boolean; closed: boolean; close(): void }> = [];
  let deferCustom = false;
  function custom(
    factory: (
      terminalUi: typeof tui,
      palette: typeof theme,
      keys: object,
      done: (value?: unknown) => void,
    ) => Panel,
    options?: { overlay?: boolean; onHandle?(): void },
  ) {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    let closed = false;
    const close = (value?: unknown) => {
      if (closed) return;
      closed = true;
      component.dispose?.();
      resolve(value);
    };
    const component = factory(tui, theme, {}, close);
    const mount = () => {
      if (closed) return;
      panels.push({
        component,
        overlay: options?.overlay === true,
        get closed() {
          return closed;
        },
        close,
      });
      if (options?.overlay) options.onHandle?.();
    };
    if (deferCustom) {
      deferCustom = false;
      queueMicrotask(mount);
    } else mount();
    return promise;
  }
  const ui = {
    custom,
    notify(text: string, level?: string) {
      diagnostics.push({ text, level });
    },
    setWidget(key: string, factory?: WidgetFactory) {
      if (factory) widgets.set(key, factory);
      else widgets.delete(key);
    },
  };
  function context(parentId: string) {
    return {
      cwd: agentDir,
      mode: 'rpc' as ExtensionContext['mode'],
      hasUI: true,
      isIdle: () => true,
      hasPendingMessages: () => false,
      isProjectTrusted: () => true,
      signal: undefined as AbortSignal | undefined,
      model: { provider: 'parent-provider', id: 'parent-model' },
      modelRegistry: { getAvailable: (): Array<{ provider: string; id: string }> => [] },
      scopedModels: [] as Array<{ model: { provider: string; id: string } }>,
      sessionManager: {
        getSessionId: () => parentId,
        getSessionFile: () => path.join(agentDir, parentId + '.jsonl'),
        getSessionDir: (): string | undefined => undefined,
      },
      ui,
    };
  }
  const ctx = context('parent');
  let current: typeof ctx | undefined;
  let registered = false;
  const api = {
    on(event: string, handler: EventHandler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, command: Parameters<ExtensionAPI['registerCommand']>[1]) {
      commands.set(name, command);
    },
    registerShortcut(key: string, shortcut: Parameters<ExtensionAPI['registerShortcut']>[1]) {
      shortcuts.set(key, shortcut);
    },
    registerMessageRenderer() {},
    getSettings: () => ({}),
    getThinkingLevel: () => 'high',
    sendMessage(message: CompletionMessage, delivery: Delivery) {
      messages.push({ message, delivery });
    },
  };

  const spies: Array<{ mockRestore(): void }> = [];
  function restoreAfter<T extends { mockRestore(): void }>(spy: T): T {
    spies.push(spy);
    return spy;
  }
  let managerOptions: AgentManagerOptions;
  const ready = AgentManager.prototype.ready;
  restoreAfter(spyOn(AgentManager.prototype, 'ready')).mockImplementation(async function () {
    managerOptions = (this as unknown as { options: AgentManagerOptions }).options;
    await ready.call(this);
  });
  restoreAfter(spyOn(AgentManager.prototype, 'getActiveAgents')).mockImplementation(
    (parentId) => activeAgents.get(parentId) ?? [],
  );

  async function emit(event: string, data: object = {}, parent = current ?? ctx) {
    const results = [];
    for (const handler of handlers.get(event) ?? []) {
      results.push(await handler({ type: event, ...data }, parent as unknown as ExtensionContext));
    }
    return results;
  }
  function call(name: string, args: object, signal?: AbortSignal, parent = current ?? ctx) {
    return tools
      .get(name)!
      .execute('test-call', args, signal, undefined, parent as unknown as ExtensionToolContext);
  }
  async function stop() {
    if (!current) return;
    const parent = current;
    current = undefined;
    await emit('session_shutdown', { reason: 'quit' }, parent);
  }

  return {
    ctx,
    context,
    storageDir,
    configure,
    tools,
    messages,
    diagnostics,
    activeAgents,
    widgets,
    panels,
    deferNextCustom() {
      deferCustom = true;
    },
    theme,
    tui,
    shortcuts,
    restoreAfter,
    call,
    emit,
    stop,
    get managerOptions() {
      return managerOptions;
    },
    async start(parent = ctx) {
      if (!registered) {
        await registerExtension(api as unknown as ExtensionAPI);
        registered = true;
      }
      current = parent;
      await emit('session_start', {}, parent);
    },
    wait(signal = AbortSignal.timeout(1000)) {
      return call('wait_agent', {}, signal);
    },
    complete(taskName: string, finalResponse: string | null = 'answer', parent = current ?? ctx) {
      const completion: AgentCompletionEvent = {
        parentSessionId: parent.sessionManager.getSessionId(),
        taskName,
        status: 'completed',
        finalResponse,
      };
      managerOptions.onCompletion!(completion);
    },
    record(taskName: string, overrides: Partial<AgentInfo> = {}, parent = current ?? ctx) {
      const parentSessionId = parent.sessionManager.getSessionId();
      const directory = path.join(storageDir, parentScopeKey(parentSessionId));
      fs.mkdirSync(directory, { recursive: true });
      const id = randomUUID();
      const time = Date.now();
      const info: AgentInfo = {
        id,
        taskName,
        parentSessionId,
        status: 'completed',
        cwd: parent.cwd,
        provider: 'fixture',
        modelId: 'model',
        model: 'fixture:model',
        sessionFile: path.join(directory, id + '.jsonl'),
        infoFile: path.join(directory, id + '.info.json'),
        logFile: path.join(directory, id + '.log'),
        createdAt: time,
        updatedAt: time,
        messageCount: 0,
        ...overrides,
      };
      fs.writeFileSync(info.infoFile, JSON.stringify(info));
      return info;
    },
    browse(args = '', parent = current ?? ctx) {
      return commands.get('subagents')!.handler(args, parent as unknown as ExtensionCommandContext);
    },
    async dispose() {
      try {
        for (const panel of [...panels].reverse()) panel.close();
        await stop();
      } finally {
        for (const spy of spies.reverse()) spy.mockRestore();
        if (previousConfig) fs.writeFileSync(configFile, previousConfig);
        else fs.rmSync(configFile, { force: true });
      }
    },
  };
}

let host: ReturnType<typeof createHost>;
beforeEach(() => {
  host = createHost();
});
afterEach(async () => {
  await host.dispose();
});

const completed = { message: 'Wait completed.' };
const steered = { message: 'Wait interrupted by new input.' };
const worker = { agent_name: 'worker', agent_status: 'pending_init' } as const;

function deliveredMessage(message: CompletionMessage) {
  return { ...message, role: 'custom', timestamp: 0 };
}

function notificationBody(message: CompletionMessage) {
  return JSON.parse(
    message.content.slice(message.content.indexOf('{'), message.content.lastIndexOf('}') + 1),
  );
}

test('registers and forwards scoped spawn, follow-up, and interrupt requests', async () => {
  await host.start();
  expect([...host.tools.keys()].sort()).toEqual([
    'send_message',
    'spawn_agent',
    'stop_agent',
    'wait_agent',
  ]);
  const args = { task_name: 'review/parser', message: 'Check parsing', agent_type: 'explorer' };
  const record = host.record(args.task_name, { thinking: 'medium' });
  const spawn = host
    .restoreAfter(spyOn(AgentManager.prototype, 'spawnAgent'))
    .mockResolvedValue({ task_name: args.task_name, nickname: null });
  const send = host
    .restoreAfter(spyOn(AgentManager.prototype, 'sendMessage'))
    .mockResolvedValue({ delivery: 'steer' });
  const interrupt = host
    .restoreAfter(spyOn(AgentManager.prototype, 'interruptAgent'))
    .mockResolvedValue({ previous_status: 'running' });

  await expect(host.call('spawn_agent', { ...args, thinking: 'low' })).rejects.toThrow(
    'configured spawn models',
  );
  expect(spawn).not.toHaveBeenCalled();
  const spawned = await host.call('spawn_agent', args);
  expect(spawn).toHaveBeenCalledWith({
    ...args,
    cwd: host.ctx.cwd,
    parentSessionId: 'parent',
    parentSessionFile: host.ctx.sessionManager.getSessionFile(),
    inheritedProvider: host.ctx.model.provider,
    inheritedModelId: host.ctx.model.id,
    inheritedThinking: 'high',
    model: undefined,
    thinking: undefined,
  });
  expect(spawned.details).toEqual({
    task_name: args.task_name,
    nickname: null,
    provider: record.provider,
    modelId: record.modelId,
    thinking: 'medium',
  });
  const followUp = await host.call('send_message', {
    target: args.task_name,
    message: 'Also check Unicode',
  });
  expect(send).toHaveBeenCalledWith('parent', args.task_name, 'Also check Unicode');
  expect(followUp.details).toEqual({ target: args.task_name, delivery: 'steer' });
  const stopped = await host.call('stop_agent', { target: args.task_name });
  expect(interrupt).toHaveBeenCalledWith('parent', args.task_name);
  expect(stopped.details).toEqual({ previous_status: 'running' });
});

test('resolves exact allowed models ahead of thinking suffixes and rechecks availability', async () => {
  const literal = { provider: 'vendor', id: 'model:high' };
  const scoped = { provider: 'other', id: 'scoped' };
  const available = [
    { provider: 'vendor', id: 'model' },
    literal,
    { provider: 'vendor', id: 'team/model' },
    { provider: 'vendor/team', id: 'model' },
    scoped,
  ];
  host.configure({
    models: ['vendor/model:high', 'vendor/model:low', 'vendor/team/model', 'vendor/*'],
    modelsFromEnabledModels: true,
  });
  host.ctx.modelRegistry.getAvailable = () => available;
  host.ctx.scopedModels = [{ model: scoped }];
  await host.start();
  const args = { task_name: 'worker', message: 'Review' };
  host.record(args.task_name);
  const spawn = host
    .restoreAfter(spyOn(AgentManager.prototype, 'spawnAgent'))
    .mockResolvedValue({ task_name: args.task_name, nickname: null });

  const schema = host.tools.get('spawn_agent')!.parameters;
  for (const [model, provider, modelId] of [
    ['vendor/model:high', 'vendor', 'model:high'],
    ['vendor/model', 'vendor', 'model'],
    ['vendor/team/model', 'vendor/team', 'model'],
    ['other/scoped', 'other', 'scoped'],
  ]) {
    expect(Value.Check(schema, { ...args, model })).toBe(true);
    await host.call('spawn_agent', { ...args, model });
    expect(spawn).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: { provider, modelId }, thinking: undefined }),
    );
  }
  expect(Value.Check(schema, { ...args, model: 'vendor/*' })).toBe(false);
  await expect(host.call('spawn_agent', { ...args, model: 'vendor/*' })).rejects.toThrow(
    'configured spawn models',
  );
  host.ctx.modelRegistry.getAvailable = () => available.filter((model) => model !== literal);
  await expect(host.call('spawn_agent', { ...args, model: 'vendor/model:high' })).rejects.toThrow(
    'not currently available',
  );
  expect(spawn).toHaveBeenCalledTimes(4);
});

test('scopes project trust and warns when child storage overlaps the parent session directory', async () => {
  host.ctx.sessionManager.getSessionDir = () => host.storageDir;
  await host.start();
  expect(host.diagnostics).toEqual([
    { text: expect.stringContaining(host.storageDir), level: 'error' },
  ]);
  const trust = host.managerOptions.projectTrusted!;
  expect(trust(host.ctx.cwd)).toBe(true);
  const current = { ...host.ctx, isProjectTrusted: () => false };
  host
    .restoreAfter(spyOn(AgentManager.prototype, 'sendMessage'))
    .mockResolvedValue({ delivery: 'prompt' });
  await host.call('send_message', { target: 'worker', message: 'Resume' }, undefined, current);
  expect(trust(path.join(host.ctx.cwd, '.'))).toBe(false);
  expect(trust(path.join(host.ctx.cwd, 'other-project'))).toBeUndefined();
});

test('wait accepts empty arguments and rejects idle calls with no pending activity', async () => {
  await host.start();
  host.activeAgents.set('other-parent', [worker]);
  const wait = host.tools.get('wait_agent')!;
  const args = { timeout_ms: 1 };
  expect(Value.Check(wait.parameters, {})).toBe(true);
  expect(Value.Check(wait.parameters, args)).toBe(false);
  await expect(host.call('wait_agent', args, AbortSignal.timeout(1000))).rejects.toThrow(
    'no arguments',
  );
  await expect(host.wait()).rejects.toThrow('No active subagents');

  host.complete('worker');
  const result = await host.wait();
  expect(result.structuredContent).toEqual(completed);
  expect(result.details).toEqual(result.structuredContent);
  expect(result.content[0]).toMatchObject({
    type: 'text',
    text: JSON.stringify(result.structuredContent),
  });
  expect(Value.Check(wait.outputSchema!, result.structuredContent)).toBe(true);
  expect(Value.Check(wait.outputSchema!, { ...completed, active_agents: [] })).toBe(false);
});

test('coalesces notifications while retaining undelivered entries across contexts', async () => {
  await host.start();
  host.complete('worker', 'First answer');
  host.complete('worker', 'Second answer');
  const [first, second] = host.messages.map(({ message }) => deliveredMessage(message));
  expect(first.details.notificationId).not.toBe(second.details.notificationId);

  expect((await host.wait()).structuredContent).toEqual(completed);
  await expect(host.wait()).rejects.toThrow('No active subagents');
  await host.emit('context', { messages: [first] });
  expect((await host.wait()).structuredContent).toEqual(completed);
  await expect(host.wait()).rejects.toThrow('No active subagents');
  await host.emit('context', { messages: [first, second] });
  await expect(host.wait()).rejects.toThrow('No active subagents');
  expect(host.messages).toHaveLength(2);
});

test('wakes on original input and tracks a steer queued after the context hook', async () => {
  await host.start();
  host.activeAgents.set('parent', [worker]);
  let queued = false;
  host.ctx.hasPendingMessages = () => queued;
  const input = Object.freeze({
    text: 'Keep this text and its attachment',
    source: 'rpc',
    streamingBehavior: 'steer',
    images: Object.freeze([Object.freeze({ type: 'image', data: 'eA==', mimeType: 'image/png' })]),
  });
  const pending = host.wait();
  const outcomes = await host.emit('input', input);
  expect(
    outcomes.every(
      (outcome) => outcome === undefined || (outcome as { action?: string })?.action === 'continue',
    ),
  ).toBe(true);
  expect((await pending).structuredContent).toEqual(steered);
  expect(host.messages).toHaveLength(0);

  host.activeAgents.clear();
  await host.emit('context', { messages: [] });
  queued = true;
  expect((await host.wait()).structuredContent).toEqual(steered);
  queued = false;
  const message = { role: 'user', content: input.text };
  await host.emit('message_end', { message });
  await host.emit('context', { messages: [message] });
  await expect(host.wait()).rejects.toThrow('No active subagents');

  host.complete('worker');
  await host.emit('input', input);
  expect((await host.wait()).structuredContent).toEqual(steered);
});

test('cancels a wait through either signal and leaves the child available', async () => {
  await host.start();
  host.activeAgents.set('parent', [worker]);
  const interrupt = host.restoreAfter(spyOn(AgentManager.prototype, 'interruptAgent'));
  const parent = new AbortController();
  host.ctx.signal = parent.signal;

  const caller = new AbortController();
  const callerReason = new Error('Caller stopped waiting');
  const callerCanceled = assert.rejects(
    host.wait(caller.signal),
    (error) => error === callerReason,
  );
  const reason = new Error('Parent run ended');
  const nested = new AbortController();
  caller.abort(callerReason);
  await callerCanceled;
  const canceled = assert.rejects(host.wait(nested.signal), (error) => error === reason);
  parent.abort(reason);
  await canceled;
  expect(nested.signal.aborted).toBe(false);
  expect(interrupt).not.toHaveBeenCalled();

  host.ctx.signal = undefined;
  const resumed = host.wait();
  host.complete('worker');
  expect((await resumed).structuredContent).toEqual(completed);
});

test('clears waits and pending activity when the parent session changes', async () => {
  await host.start();
  host.activeAgents.set('parent', [worker]);
  const oldWait = assert.rejects(host.wait(), { name: 'AbortError' });
  const next = host.context('next-parent');
  await host.start(next);
  await oldWait;

  host.complete('worker', 'Late from old parent', host.ctx);
  expect(host.messages).toHaveLength(0);
  host.complete('worker', 'Queued in the next parent', next);
  await host.start(host.context('third-parent'));
  await expect(host.wait()).rejects.toThrow('No active subagents');

  host.activeAgents.set('third-parent', [worker]);
  const closing = assert.rejects(host.wait(), { name: 'AbortError' });
  await host.stop();
  await closing;
});

test('delivers scoped results and chooses continuation based on whether a wait is active', async () => {
  await host.start();
  host.activeAgents.set('parent', [worker]);
  host.ctx.isIdle = () => false;
  const pending = host.wait();
  host.complete('worker', 'Foreign result', host.context('foreign'));
  host.managerOptions.onActivityChange!({
    parentSessionId: 'parent',
    taskName: 'sibling',
    status: 'interrupted',
  });
  expect(host.messages).toHaveLength(0);

  host.complete('worker', null);
  expect((await pending).structuredContent).toEqual(completed);
  const first = host.messages[0];
  expect(first.delivery).toEqual({ deliverAs: 'steer', triggerTurn: false });
  expect(notificationBody(first.message)).toEqual({
    agent_name: 'worker',
    status: 'completed',
    final_response: null,
  });
  await host.emit('context', { messages: [deliveredMessage(first.message)] });

  host.ctx.isIdle = () => true;
  const idleWait = host.wait();
  host.managerOptions.onCompletion!({
    parentSessionId: 'parent',
    taskName: 'worker',
    status: 'errored',
    error: 'Worker failure',
  });
  expect((await idleWait).structuredContent).toEqual(completed);
  expect(host.messages[1].delivery?.triggerTurn).toBe(true);
  expect(notificationBody(host.messages[1].message)).toEqual({
    agent_name: 'worker',
    status: 'errored',
    error: 'Worker failure',
  });
});

test('retains notifications without restarting an interrupted parent', async () => {
  await host.start();
  const run = new AbortController();
  host.ctx.signal = run.signal;
  await host.emit('agent_start');
  run.abort();
  host.ctx.signal = undefined;
  await host.emit('agent_settled', { aborted: false });
  await host.emit('before_agent_start', { prompt: 'Input preflight' });

  host.complete('worker', 'Saved for later');
  expect(host.messages[0].delivery?.triggerTurn).toBe(false);
  expect(notificationBody(host.messages[0].message).final_response).toBe('Saved for later');

  host.ctx.signal = new AbortController().signal;
  await host.emit('agent_start');
  host.complete('worker');
  expect(host.messages[1].delivery?.triggerTurn).toBe(true);
});

test('bounds notification bytes and preserves the complete result on disk', async () => {
  await host.start();
  const answer = '大'.repeat(25_000);
  host.complete('worker', answer);
  const { message } = host.messages[0];
  expect(Buffer.byteLength(message.content)).toBeLessThanOrEqual(50 * 1024);
  const outputPath = message.details.fullOutputPath;
  expect(outputPath).toBeDefined();
  expect(path.dirname(outputPath!)).toBe(path.join(host.storageDir, '_outputs'));
  expect(JSON.parse(fs.readFileSync(outputPath!, 'utf8'))).toEqual({
    agent_name: 'worker',
    status: 'completed',
    final_response: answer,
  });
});

test('delivers a bounded notification and wakes the wait when saving full output fails', async () => {
  await host.start();
  host.activeAgents.set('parent', [worker]);
  fs.writeFileSync(path.join(host.storageDir, '_outputs'), 'Not a directory');

  const pending = host.wait();
  host.complete('worker', 'x'.repeat(100_000));
  expect((await pending).structuredContent).toEqual(completed);
  expect(host.messages).toHaveLength(1);
  const { message } = host.messages[0];
  expect(message.details).toMatchObject({ agent_name: 'worker', status: 'completed' });
  expect(message.details.fullOutputPath).toBeUndefined();
  expect(Buffer.byteLength(message.content)).toBeLessThanOrEqual(50 * 1024);
});

function browserRows(panel: Panel): string[] {
  return panel.render(100).flatMap((line) => {
    const row = line.match(
      /(?:^|\s)(\S+)\s+(?:pending_init|running|completed|errored|interrupted)\b/,
    );
    return row ? [row[1]] : [];
  });
}

test('orders and pages active and settled records in the current parent', async () => {
  host.ctx.mode = 'tui';
  await host.start();
  const old = host.record('active-old', { status: 'running', createdAt: 20 });
  host.record('active-new', {
    status: 'pending_init',
    createdAt: 30,
    lastTaskMessage: '\x1b]8;;hidden-target\x07Task preview\x1b]8;;\x07',
  });
  host.record('finished', { createdAt: 40, updatedAt: 300, completedAt: 210 });
  host.record('legacy', { createdAt: 60, updatedAt: 220 });
  for (let i = 8; i > 0; i--) host.record('older-' + i, { createdAt: i, completedAt: i });
  host.record('foreign', { completedAt: 999 }, host.context('foreign'));

  const browsing = host.browse();
  expect(host.panels[0].overlay).toBe(false);
  const browser = host.panels[0].component;
  expect(browserRows(browser)).toEqual([
    'active-new',
    'active-old',
    'legacy',
    'finished',
    'older-8',
    'older-7',
    'older-6',
    'older-5',
    'older-4',
    'older-3',
  ]);
  const narrow = browser.render(38);
  expect(narrow.join('\n')).toContain('Task preview');
  expect(narrow.join('\n')).not.toContain('\x1b]');
  expect(narrow.every((line) => visibleWidth(line) <= 38)).toBe(true);

  fs.writeFileSync(old.infoFile, JSON.stringify({ ...old, status: 'completed', completedAt: 200 }));
  browser.handleInput!('r');
  expect(browserRows(browser).slice(0, 4)).toEqual([
    'active-new',
    'legacy',
    'finished',
    'active-old',
  ]);
  for (let i = 0; i < 11; i++) browser.handleInput!('j');
  expect(browserRows(browser).slice(-2)).toEqual(['older-2', 'older-1']);
  browser.handleInput!('q');
  await browsing;
});

test('retains the selected record across detail navigation and rejects a disappeared target', async () => {
  host.ctx.mode = 'tui';
  host.configure({ shortcut: 'ctrl+shift+a' });
  await host.start();
  const selected = host.record('selected', { completedAt: 1 });
  host.record('other', { completedAt: 2 });
  const foreign = host.record('selected', { completedAt: 3 }, host.context('foreign'));
  const foreignBefore = fs.readFileSync(foreign.infoFile, 'utf8');
  const read = host.restoreAfter(spyOn(AgentManager.prototype, 'getAgentInfo'));
  const browsing = host.shortcuts
    .get('ctrl+shift+a')!
    .handler(host.ctx as unknown as ExtensionContext);
  const browser = host.panels[0].component;
  browser.render(100);
  browser.handleInput!('j');
  browser.render(100);
  browser.handleInput!('\r');
  expect(host.panels[1]?.overlay).toBe(true);
  expect(read).toHaveBeenLastCalledWith('selected', 'parent');

  fs.writeFileSync(selected.infoFile, JSON.stringify({ ...selected, completedAt: 10 }));
  host.panels[1].component.handleInput!('q');
  await setImmediate();
  browser.render(100);
  fs.unlinkSync(selected.infoFile);
  browser.handleInput!('\r');
  await setImmediate();
  expect(read.mock.calls).toEqual([
    ['selected', 'parent'],
    ['selected', 'parent'],
  ]);
  expect(host.panels).toHaveLength(2);
  expect(host.diagnostics.some(({ level }) => level === 'error')).toBe(true);
  expect(fs.readFileSync(foreign.infoFile, 'utf8')).toBe(foreignBefore);
  browser.handleInput!('q');
  await browsing;
});

test('seeds the widget from saved history and updates it from current-session activity', async () => {
  host.ctx.mode = 'tui';
  host.record('saved');
  await host.start();
  const widget = host.widgets.get('pi-subagents')!(host.tui, host.theme);
  expect(widget.render(100).join('\n')).toContain('1 completed');

  const activity = host.managerOptions.onActivityChange!;
  activity({ parentSessionId: 'foreign', taskName: 'ignored', status: 'running' });
  activity({ parentSessionId: 'parent', taskName: 'new-worker', status: 'pending_init' });
  const active = widget.render(100).join('\n');
  expect(active).toContain('new-worker');
  expect(active).not.toContain('ignored');
  activity({ parentSessionId: 'parent', taskName: 'new-worker', status: 'completed' });
  expect(widget.render(100).join('\n')).toContain('2 completed');

  await host.stop();
  expect(host.widgets.has('pi-subagents')).toBe(false);
  expect(widget.render(100)).toEqual([]);
});

test('toggles the full widget with the effective manager capacity in regular TUI mode', async () => {
  host.ctx.mode = 'tui';
  host.tui.terminal.rows = 36;
  host.configure({ maxAgents: 12 });
  await host.start();

  // An edit on disk does not change the cap the running manager was initialized with.
  host.configure({ maxAgents: 5 });
  for (let i = 1; i <= 12; i++) {
    host.managerOptions.onActivityChange!({
      parentSessionId: 'parent',
      taskName: `worker-${i}`,
      status: 'running',
    });
  }
  const widget = host.widgets.get('pi-subagents')!(host.tui, host.theme);
  expect(widget.render(100).at(-1)).toContain('+7 more · show more ▸');

  // Pi can provide a different UI wrapper for the same parent session.
  const expanding = host.browse('toggle', { ...host.ctx, ui: { ...host.ctx.ui } });
  expect(host.panels).toHaveLength(0);
  await expanding;
  const expanded = widget.render(100);
  expect(expanded).toHaveLength(26);
  expect(expanded[23]).toContain('worker-12');
  expect(expanded[24]).toContain('Thinking...');
  expect(expanded.at(-1)).toContain('show less ▴');

  await host.browse('toggle');
  expect(widget.render(100).at(-1)).toContain('+7 more · show more ▸');
  expect(host.panels).toHaveLength(0);
});

test('opens the existing browser from the footer or command when the full list cannot fit', async () => {
  host.ctx.mode = 'tui';
  host.tui.mode = 'fullscreen';
  host.configure({ maxAgents: 12 });
  await host.start();
  for (let i = 1; i <= 12; i++) {
    const taskName = `worker-${i}`;
    host.record(taskName, { status: 'running', createdAt: i, lastTaskMessage: 'Task preview' });
    host.managerOptions.onActivityChange!({ parentSessionId: 'parent', taskName, status: 'running' });
  }
  const widget = host.widgets.get('pi-subagents')!(host.tui, host.theme);
  const clickFooter = () => {
    const lines = widget.render(100);
    expect(lines.at(-1)).toContain('+7 more · show more ▸');
    const y = lines.length - 1;
    const pointer = {
      button: 'left' as const,
      x: 99,
      y,
      screenX: 99,
      screenY: y,
      width: 100,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
    };
    widget.handleMouse!({ ...pointer, type: 'press' });
    widget.handleMouse!({ ...pointer, type: 'click' });
  };
  clickFooter();
  clickFooter();
  await setImmediate();
  expect(host.panels).toHaveLength(1);
  expect(host.panels[0].overlay).toBe(true);
  const browser = host.panels[0].component;
  browser.render(100);
  for (let i = 0; i < 11; i++) browser.handleInput!('j');
  for (const rows of [24, 20]) {
    host.tui.terminal.rows = rows;
    const page = browser.render(100);
    expect(page.length).toBeLessThanOrEqual(rows);
    expect(page.some((line) => line.startsWith('› worker-1 '))).toBe(true);
    expect(page.at(-1)).toContain('q/esc: close');
  }
  host.panels[0].close();
  await setImmediate();

  const browsing = host.browse('toggle');
  expect(host.panels).toHaveLength(2);
  expect(host.panels[1].overlay).toBe(true);
  // Pi can drop the component without finishing its custom() promise on a UI reset.
  host.panels[1].component.dispose?.();
  let returned = false;
  void browsing.then(() => {
    returned = true;
  });
  await setImmediate();
  expect(returned).toBe(true);

  // A footer-triggered overlay that is still mounting must not survive a widget reset.
  host.tui.terminal.rows = 24;
  host.deferNextCustom();
  clickFooter();
  widget.dispose?.();
  await setImmediate();
  expect(host.panels).toHaveLength(3);
  expect(host.panels[2].closed).toBe(true);
});
