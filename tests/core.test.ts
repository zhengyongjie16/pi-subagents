import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  AgentSession,
  AgentSessionEvent,
  PromptOptions,
} from '@earendil-works/pi-coding-agent';
import type {
  AgentActivityEvent,
  AgentCompletionEvent,
  AgentInfo,
  AgentManagerOptions,
  SpawnAgentParams,
  SubagentConfig,
} from '../src/core.js';
import type { ChildSessionOptions } from '../src/runtime.js';
import { useTestAgentDir } from './utils.js';

const agentDir = useTestAgentDir();
const runtime = await import('../src/runtime.js');
const {
  AgentManager,
  EventBroadcaster,
  RpcAssistantStreamState,
  SUBAGENT_DIR,
  getAgentDefinition,
  getRunsDir,
  getSocketPath,
  listAgentDefinitions,
  loadSubagentConfig,
  parentScopeKey,
  parseAgentDefinitionText,
  readInfoFile,
  toObserverEvent,
} = await import('../src/core.js');

if (path.dirname(SUBAGENT_DIR) !== agentDir)
  throw new Error('Core storage must be initialized in the temporary agent directory.');

const configPath = path.join(SUBAGENT_DIR, 'config.json');
const templatesPath = path.join(SUBAGENT_DIR, 'agents');
const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
const expired = new Date(yesterday.getTime() - 24 * 60 * 60 * 1000);
const managers: InstanceType<typeof AgentManager>[] = [];
const templates: string[] = [];
let storageDir: string;
let originalConfig: Buffer | undefined;
let restoreRuntime: (() => void) | undefined;

function configure(config: SubagentConfig = {}) {
  fs.writeFileSync(
    configPath,
    JSON.stringify({ storageDir, retentionDays: 0, modelResponseTimeoutMs: 0, ...config }),
  );
}

function addTemplate(name: string, markdown: string) {
  const file = path.join(templatesPath, name + '.md');
  templates.push(file);
  fs.writeFileSync(file, markdown);
}

function createManager(options: AgentManagerOptions = {}) {
  const manager = new AgentManager(options);
  managers.push(manager);
  return manager;
}

beforeEach(() => {
  fs.mkdirSync(templatesPath, { recursive: true });
  originalConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath) : undefined;
  storageDir = fs.mkdtempSync(path.join(SUBAGENT_DIR, 'core-'));
  configure();
});

afterEach(async () => {
  try {
    const results = await Promise.allSettled(
      managers.splice(0).map((manager) => manager.shutdown()),
    );
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  } finally {
    restoreRuntime?.();
    restoreRuntime = undefined;
    for (const file of templates.splice(0)) fs.rmSync(file, { force: true });
    if (originalConfig) fs.writeFileSync(configPath, originalConfig);
    else fs.rmSync(configPath, { force: true });
  }
});

function saveHistory(taskName: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  const id = randomUUID();
  const parentSessionId = overrides.parentSessionId ?? 'parent';
  const scope = path.join(storageDir, parentScopeKey(parentSessionId));
  const record: AgentInfo = {
    id,
    parentSessionId,
    taskName,
    status: 'completed',
    finalResponse: 'saved answer',
    provider: 'test',
    modelId: 'model',
    model: 'test:model',
    cwd: storageDir,
    sessionFile: path.join(scope, id + '.jsonl'),
    infoFile: path.join(scope, id + '.info.json'),
    logFile: path.join(scope, id + '.log'),
    createdAt: expired.getTime(),
    updatedAt: expired.getTime(),
    messageCount: 1,
    ...overrides,
  };
  fs.mkdirSync(scope, { recursive: true });
  for (const [file, data] of [
    [record.infoFile, JSON.stringify(record)],
    [record.sessionFile, 'saved history\n'],
    [record.logFile, 'saved log\n'],
  ]) {
    fs.writeFileSync(file, data);
    fs.utimesSync(file, expired, expired);
  }
  return record;
}

describe('templates and configuration', () => {
  test('preserves inline template values and explicit empty tools', () => {
    const description = 'Review @main: keep # and backslashes \\n';
    const definition = parseAgentDefinitionText(
      [
        '---',
        'name: first',
        'description: "' + description + '"',
        'provider: " team "',
        'model: model/qa:beta',
        'thinking: high',
        'tools:',
        'extensions: @scope/tools, +codemode',
        'name: reviewer',
        '---',
        'Review the patch.',
      ].join('\n'),
      'fallback',
    );
    expect(definition).toMatchObject({
      name: 'reviewer',
      description,
      provider: 'team',
      model: 'model/qa:beta',
      thinking: 'high',
      tools: '',
      extensions: ['@scope/tools', '+codemode'],
      prompt: 'Review the patch.',
    });
  });

  test('keeps a CRLF block description separate from model settings and the prompt', () => {
    const definition = parseAgentDefinitionText(
      [
        '---',
        'description: |-',
        '  Read the diff: # literal',
        '',
        '    model: part of the description',
        'model: actual-model',
        '---',
        'Instructions',
        'description: part of the prompt',
      ].join('\r\n'),
      'reviewer',
    );
    expect(definition).toMatchObject({
      name: 'reviewer',
      description: 'Read the diff: # literal\n\n  model: part of the description',
      model: 'actual-model',
      prompt: 'Instructions\r\ndescription: part of the prompt',
    });
  });

  test('uses the first valid user override and falls back for invalid templates', () => {
    const worker = getAgentDefinition('worker');
    addTemplate('invalid-worker', '---\nname: worker\ndescription: |0\n  Invalid\n---');
    for (const name of ['override-a', 'override-b']) {
      addTemplate(name, '---\nname: general\ndescription: ' + name + '\n---');
    }
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const definitions = listAgentDefinitions();
      const first = fs.readdirSync(templatesPath).find((file) => file.startsWith('override-'))!;
      expect(definitions.filter(({ name }) => name === 'general')).toMatchObject([
        { description: path.basename(first, '.md') },
      ]);
      expect(definitions.find(({ name }) => name === 'worker')).toEqual(worker);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('normalizes optional configuration and rejects an invalid explicit capacity', () => {
    configure({ storageDir: ' relative-runs ', extensions: [' ', ' +codemode '], maxAgents: 2 });
    expect(loadSubagentConfig()).toMatchObject({
      storageDir: 'relative-runs',
      extensions: ['+codemode'],
      retentionDays: 0,
      modelResponseTimeoutMs: 0,
      maxAgents: 2,
    });
    expect(getRunsDir()).toBe(path.join(SUBAGENT_DIR, 'relative-runs'));
    configure({ maxAgents: 0 });
    expect(() => createManager()).toThrow(/maxAgents/);
  });
});

describe('saved history', () => {
  test('reads legacy metadata without rewriting it and skips invalid results', () => {
    const { infoFile } = saveHistory('legacy');
    const legacy = {
      status: 'completed',
      customField: true,
      color: 'invalid',
      contextUsage: { contextWindow: 128000, tokens: -1, percent: 10 },
    };
    fs.writeFileSync(infoFile, JSON.stringify(legacy));
    expect(readInfoFile(infoFile)).toEqual({
      status: 'completed',
      customField: true,
      contextUsage: { contextWindow: 128000, tokens: null, percent: null },
    });
    expect(fs.readFileSync(infoFile, 'utf8')).toBe(JSON.stringify(legacy));
    for (const invalid of ['{', '{"status":"done"}', '{"status":"errored","error":42}']) {
      fs.writeFileSync(infoFile, invalid);
      expect(readInfoFile(infoFile)).toBeUndefined();
    }
  });

  test('reconciles an orphaned startup and keeps history sorted by creation time', async () => {
    const orphan = saveHistory('orphan', {
      status: 'pending_init',
      finalResponse: undefined,
      messageCount: 0,
    });
    saveHistory('newer', { createdAt: yesterday.getTime() });
    const manager = createManager();
    await manager.ready();
    expect(manager.listAgentInfos('parent').map(({ taskName }) => taskName)).toEqual([
      'newer',
      'orphan',
    ]);
    expect(readInfoFile(orphan.infoFile)).toMatchObject({
      status: 'interrupted',
      messageCount: 0,
      completedAt: expect.any(Number),
    });
    expect(manager.getActiveAgents('parent')).toEqual([]);
  });

  test('prunes expired owned artifacts while preserving recent, active, and unrelated files', async () => {
    const old = saveHistory('old');
    const recent = saveHistory('recent');
    const active = saveHistory('active', { status: 'running', finalResponse: undefined });
    fs.utimesSync(recent.logFile, new Date(), new Date());
    const unrelated = path.join(path.dirname(old.infoFile), old.id + '.notes');
    fs.writeFileSync(unrelated, 'keep');
    fs.utimesSync(unrelated, expired, expired);
    const output = path.join(storageDir, '_outputs', '123-' + randomUUID() + '.txt');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, 'expired output');
    fs.utimesSync(output, expired, expired);
    const owner = new EventBroadcaster(active.id);
    try {
      owner.start();
      await createManager().ready();
      expect(fs.existsSync(old.infoFile)).toBe(true);
      configure({ retentionDays: 1 });
      await createManager().ready();
      for (const file of [old.infoFile, old.sessionFile, old.logFile, output]) {
        expect(fs.existsSync(file)).toBe(false);
      }
      for (const file of [recent.infoFile, active.infoFile, active.sessionFile, unrelated]) {
        expect(fs.existsSync(file)).toBe(true);
      }
      expect(readInfoFile(active.infoFile)?.status).toBe('running');
    } finally {
      owner.stop();
    }
  });

  test('retains history metadata when an owned file cannot be deleted', async () => {
    const history = saveHistory('old');
    configure({ retentionDays: 1 });
    const remove = fs.rmSync;
    const deletion = spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (file === history.logFile) throw new Error('log is locked');
      return remove(file, options);
    });
    try {
      await createManager().ready();
      expect(readInfoFile(history.infoFile)?.status).toBe('completed');
      expect(fs.existsSync(history.logFile)).toBe(true);
      expect(fs.existsSync(history.sessionFile)).toBe(false);
    } finally {
      deletion.mockRestore();
    }
    await createManager().ready();
    expect(fs.existsSync(history.infoFile)).toBe(false);
    expect(fs.existsSync(history.logFile)).toBe(false);
  });
});

function assistant(
  content: AssistantMessage['content'] = [],
  stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'test',
    provider: 'test',
    model: 'model',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function answer(text: string): AssistantMessage {
  return assistant([{ type: 'text', text }]);
}

describe('observer events', () => {
  test('assembles assistant deltas and parses tool arguments only when read', () => {
    const stream = new RpcAssistantStreamState();
    stream.start(assistant());
    stream.update({ type: 'thinking_delta', contentIndex: 0, delta: 'private thought' });
    expect(stream.status).toBe('thinking');
    stream.update({ type: 'text_delta', contentIndex: 1, delta: 'Public' });
    stream.update({ type: 'text_delta', contentIndex: 1, delta: ' text' });
    expect(stream.status).toBe('streaming');
    stream.update({ type: 'toolcall_start', contentIndex: 2, id: 'call', toolName: 'read' });
    const message = stream.update({
      type: 'toolcall_delta',
      contentIndex: 2,
      delta: '{"path":"中文"}',
    });
    expect(stream.status).toBe('calling');
    expect(message?.content[2]).toMatchObject({ arguments: {} });
    expect(stream.message?.content).toEqual([
      { type: 'thinking', thinking: 'private thought' },
      { type: 'text', text: 'Public text' },
      { type: 'toolCall', id: 'call', name: 'read', arguments: { path: '中文' } },
    ]);
    expect(stream.flushToolArguments()).toBe(false);
  });

  test('continues escaped arguments from a sync snapshot and uses the final tool call', () => {
    const stream = new RpcAssistantStreamState();
    stream.start(assistant());
    stream.update({ type: 'toolcall_start', contentIndex: 0, id: 'call', toolName: 'read' });
    const raw = JSON.stringify({ path: '中"文\\dir', nested: [{ ok: true }] });
    const split = raw.indexOf('\\"') + 1;
    stream.update({ type: 'toolcall_delta', contentIndex: 0, delta: raw.slice(0, split) });
    const resumed = new RpcAssistantStreamState();
    resumed.resume(structuredClone(stream.message!), stream.status, stream.snapshotToolArguments());
    resumed.update({ type: 'toolcall_delta', contentIndex: 0, delta: raw.slice(split) });
    expect(resumed.message?.content[0]).toMatchObject({ arguments: JSON.parse(raw) });
    const toolCall = { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'final' } };
    resumed.update({ type: 'toolcall_end', contentIndex: 0, toolCall });
    expect(resumed.message?.content).toEqual([toolCall]);
    expect(resumed.snapshotToolArguments()).toEqual([]);
  });

  test('projects observer deltas without mutating the source assistant message', () => {
    const partial = assistant([{ type: 'toolCall', id: 'call', name: 'read', arguments: {} }]);
    const start = toObserverEvent({ type: 'message_start', message: partial });
    const update = toObserverEvent({
      type: 'message_update',
      message: partial,
      assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial },
    });
    start.message.content[0].arguments.path = 'changed';
    expect(partial.content[0]).toMatchObject({ arguments: {} });
    expect(update.assistantMessageEvent).toEqual({
      type: 'toolcall_start',
      contentIndex: 0,
      id: 'call',
      toolName: 'read',
    });
  });

  test('previews only a bounded public line and clears it on the next user input', () => {
    const broadcaster = new EventBroadcaster(randomUUID());
    broadcaster.broadcast({ type: 'message_start', message: assistant() });
    const update = (type: string, contentIndex: number, delta: string) =>
      broadcaster.broadcast({
        type: 'message_update',
        assistantMessageEvent: { type, contentIndex, delta },
      });
    update('thinking_delta', 0, 'private thought');
    update('toolcall_delta', 1, '{"private":"arguments"}');
    expect(broadcaster.getWidgetActivity().responsePreview).toBeUndefined();
    const line = 'Public ' + 'x'.repeat(200);
    update('text_delta', 2, '\n  ' + line + '\nsecond line');
    expect(broadcaster.getWidgetActivity().responsePreview).toBe(line.slice(0, 180));
    broadcaster.broadcast({ type: 'message_end', message: answer('Final answer') });
    expect(broadcaster.getWidgetActivity().responsePreview).toBe('Final answer');
    broadcaster.broadcast({ type: 'message_start', message: { role: 'user', content: 'next' } });
    expect(broadcaster.getWidgetActivity().responsePreview).toBeUndefined();
  });

  test('shows nested tool leaves in the widget while observer sync keeps only top-level calls', async () => {
    const id = randomUUID();
    const broadcaster = new EventBroadcaster(id);
    const start = (toolCallId: string, toolName: string, parentToolCallId?: string) =>
      broadcaster.broadcast({
        type: 'tool_execution_start',
        toolCallId,
        toolName,
        parentToolCallId,
      });
    const end = (toolCallId: string, parentToolCallId?: string) =>
      broadcaster.broadcast({ type: 'tool_execution_end', toolCallId, parentToolCallId });
    try {
      broadcaster.start();
      await once(broadcaster['server']!, 'listening');
      start('orphan', 'ignored', 'missing');
      start('script', 'codemode');
      start('top/read', 'read');
      start('child', 'extension-tool', 'script');
      start('lookup', 'mcp-lookup', 'child');
      expect(broadcaster.getWidgetActivity().activeTools).toEqual(['mcp-lookup', 'read']);

      const socket = net.connect(getSocketPath(id));
      const lines = createInterface({ input: socket });
      try {
        const [line] = await once(lines, 'line');
        expect(JSON.parse(line)).toMatchObject({
          type: 'sync',
          activeTools: [{ toolCallId: 'script' }, { toolCallId: 'top/read' }],
        });
        end('child', 'script');
        expect(broadcaster.getWidgetActivity().activeTools).toEqual(['codemode', 'read']);
        end('script');
        expect(broadcaster.getWidgetActivity().activeTools).toEqual(['read']);
        broadcaster.broadcast({ type: 'agent_settled' });
        expect(broadcaster.getWidgetActivity().activeTools).toEqual([]);
      } finally {
        lines.close();
        socket.destroy();
      }
    } finally {
      broadcaster.stop();
    }
  });
});

function childSession(options: ChildSessionOptions) {
  let listen: ((event: AgentSessionEvent) => void) | undefined;
  let turn: PromiseWithResolvers<void> | undefined;
  const entries: object[] = [];
  const compact = mock(async () => {});

  const emit = (event: { type: string; [field: string]: unknown }) =>
    listen?.(event as AgentSessionEvent);

  function settle(aborted: boolean) {
    if (!turn) return;
    const pending = turn;
    turn = undefined;
    emit({ type: 'agent_settled', aborted });
    pending.resolve();
  }

  const session = {
    model: { provider: options.info.provider, id: options.info.modelId },
    thinkingLevel: options.info.thinking,
    settingsManager: { isProjectTrusted: () => options.projectTrusted ?? false },
    sessionManager: { getEntryCount: () => entries.length, getEntries: () => entries },
    get isIdle() {
      return !turn;
    },
    get isStreaming() {
      return !!turn;
    },
    subscribe(callback: NonNullable<typeof listen>) {
      listen = callback;
      return () => {
        listen = undefined;
      };
    },
    prompt: mock((_message: string, { preflightResult }: PromptOptions) => {
      turn = Promise.withResolvers<void>();
      preflightResult?.('started');
      return turn.promise;
    }),
    steer: mock(async (_message: string) => {}),
    compact,
    async abort() {
      settle(true);
    },
    clearQueue() {},
    waitForIdle: () => turn?.promise ?? Promise.resolve(),
    getContextUsage: mock((): ReturnType<AgentSession['getContextUsage']> => undefined),
  };
  return {
    options,
    session,
    native: session as unknown as AgentSession,
    compact,
    entries,
    emit,
    finish(message: AssistantMessage) {
      emit({ type: 'message_end', message });
      settle(false);
    },
  };
}

function stubRuntime() {
  const sessions: ReturnType<typeof childSession>[] = [];
  const open = (options: ChildSessionOptions) => {
    const child = childSession(options);
    sessions.push(child);
    options.onCreated(child.native);
    return child.native;
  };
  const initialize = spyOn(runtime, 'createChildSession').mockImplementation(async (options) =>
    open(options),
  );
  const close = spyOn(runtime, 'shutdownChildSession').mockResolvedValue(undefined);
  restoreRuntime = () => {
    close.mockRestore();
    initialize.mockRestore();
  };
  return { sessions, open, initialize, close };
}

function spawnParams(taskName: string, parentSessionId = 'parent'): SpawnAgentParams {
  return {
    task_name: taskName,
    parentSessionId,
    cwd: storageDir,
    message: 'initial task',
    inheritedProvider: 'parent-provider',
    inheritedModelId: 'parent-model',
    inheritedThinking: 'medium',
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('AgentManager lifecycle', () => {
  let children: ReturnType<typeof stubRuntime>;

  beforeEach(() => {
    children = stubRuntime();
  });

  test('rejects traversal and empty task name segments before creating history', async () => {
    const manager = createManager();
    for (const name of ['../escape', 'review//api']) {
      await expect(manager.spawnAgent(spawnParams(name))).rejects.toThrow(/task_name/);
    }
    expect(fs.readdirSync(storageDir)).toEqual([]);
    expect(children.initialize).not.toHaveBeenCalled();
  });

  test('scopes task names, active summaries and controls to their parent', async () => {
    const notifications: AgentCompletionEvent[] = [];
    const manager = createManager({ onCompletion: (event) => notifications.push(event) });
    const first = await manager.spawnAgent(spawnParams(' review/api '));
    await manager.spawnAgent(spawnParams('review/api', 'other-parent'));
    expect(first.task_name).toBe('review/api');
    await expect(manager.spawnAgent(spawnParams('review/api'))).rejects.toThrow(/already exists/);
    await expect(manager.sendMessage('missing-parent', 'review/api', 'stray')).rejects.toThrow();
    expect(manager.listAgentInfos('parent').map(({ parentSessionId }) => parentSessionId)).toEqual([
      'parent',
    ]);
    expect(manager.getActiveAgents('parent')).toEqual([
      { agent_name: 'review/api', agent_status: 'running' },
    ]);
    expect(await manager.interruptAgent('parent', 'review/api')).toEqual({
      previous_status: 'running',
    });
    expect(manager.getAgentInfo('review/api', 'parent').status).toBe('interrupted');
    expect(manager.getActiveAgents('parent')).toEqual([]);
    expect(manager.getActiveAgents('other-parent')).toEqual([
      { agent_name: 'review/api', agent_status: 'running' },
    ]);
    expect(notifications).toEqual([]);
  });

  test('resolves explicit, template and inherited routes in order', async () => {
    addTemplate(
      'routing',
      '---\nmodel: team/model\nthinking: low\ntools:\nextensions: +codemode\n---\nTemplate prompt',
    );
    const manager = createManager();
    await manager.spawnAgent({
      ...spawnParams('explicit'),
      agent_type: 'routing',
      model: { provider: 'explicit-provider', modelId: 'explicit-model' },
      thinking: 'high',
    });
    await manager.spawnAgent({ ...spawnParams('template'), agent_type: 'routing' });
    await manager.spawnAgent(spawnParams('inherited'));
    expect(children.sessions.map(({ options }) => options.info)).toMatchObject([
      { provider: 'explicit-provider', modelId: 'explicit-model', thinking: 'high' },
      {
        provider: 'parent-provider',
        modelId: 'team/model',
        thinking: 'low',
        tools: '',
        extensionPaths: ['builtin:codemode'],
      },
      { provider: 'parent-provider', modelId: 'parent-model', thinking: 'medium' },
    ]);
    expect(children.sessions[1].session.prompt.mock.calls[0][0]).toBe(
      'Template prompt\n\ninitial task',
    );
  });

  test('returns on acceptance and reuses the session until project trust changes', async () => {
    const notifications: AgentCompletionEvent[] = [];
    let trusted = true;
    const manager = createManager({
      onCompletion: (event) => notifications.push(event),
      projectTrusted: () => trusted,
    });
    await manager.spawnAgent(spawnParams('worker'));
    const firstRun = manager.getAgentInfo('worker', 'parent');
    expect(firstRun.status).toBe('running');
    expect(notifications).toEqual([]);
    expect(await manager.sendMessage('parent', 'worker', 'steer')).toEqual({ delivery: 'steer' });
    const [child] = children.sessions;
    expect(child.session.steer.mock.calls[0][0]).toBe('steer');
    expect(manager.getAgentInfo('worker', 'parent').lastTaskMessage).toBe('steer');
    child.finish(answer('first answer'));
    await tick();
    expect(readInfoFile(firstRun.infoFile)).toMatchObject({
      status: 'completed',
      finalResponse: 'first answer',
    });
    expect(notifications).toEqual([
      {
        parentSessionId: 'parent',
        taskName: 'worker',
        status: 'completed',
        finalResponse: 'first answer',
      },
    ]);

    expect(await manager.sendMessage('parent', 'worker', 'follow up')).toEqual({
      delivery: 'prompt',
    });
    expect(children.sessions).toHaveLength(1);
    expect(manager.getAgentInfo('worker', 'parent')).toMatchObject({
      sessionFile: firstRun.sessionFile,
      messageCount: 2,
      status: 'running',
    });
    child.finish(answer('second answer'));
    await tick();
    trusted = false;
    await manager.sendMessage('parent', 'worker', 'new trust decision');
    expect(children.sessions).toHaveLength(2);
    expect(children.sessions[1].options.projectTrusted).toBe(false);
    expect(children.sessions[1].options.info.sessionFile).toBe(firstRun.sessionFile);
  });

  test('publishes a null result for a tool-only turn and reports model failure separately', async () => {
    const notifications: AgentCompletionEvent[] = [];
    const manager = createManager({ onCompletion: (event) => notifications.push(event) });
    await manager.spawnAgent(spawnParams('worker'));
    const [child] = children.sessions;
    child.finish(
      assistant(
        [
          { type: 'text', text: 'Before the tool.' },
          { type: 'toolCall', name: 'read', id: 'call', arguments: {} },
        ],
        'toolUse',
      ),
    );
    await tick();
    await manager.sendMessage('parent', 'worker', 'follow up');
    child.finish({ ...assistant([], 'error'), errorMessage: 'model error' });
    await tick();
    expect(notifications).toMatchObject([
      { status: 'completed', finalResponse: null },
      { status: 'errored', error: 'model error' },
    ]);
    expect(manager.getAgentInfo('worker', 'parent')).toMatchObject({ status: 'errored' });
    expect(manager.getAgentInfo('worker', 'parent').finalResponse).toBeUndefined();
  });

  test('publishes startup failure and admits another task after cleanup', async () => {
    configure({ maxAgents: 1 });
    const notifications: AgentCompletionEvent[] = [];
    const manager = createManager({ onCompletion: (event) => notifications.push(event) });
    const failure = new Error('settings could not load');
    children.initialize.mockRejectedValueOnce(failure);
    await expect(manager.spawnAgent(spawnParams('broken'))).rejects.toBe(failure);
    expect(manager.getAgentInfo('broken', 'parent').status).toBe('errored');
    expect(notifications).toMatchObject([{ taskName: 'broken', status: 'errored' }]);
    await manager.spawnAgent(spawnParams('next'));
    expect(manager.getActiveAgents('parent')).toEqual([
      { agent_name: 'next', agent_status: 'running' },
    ]);
  });

  test('reserves the last slot through initialization and unfinished compaction', async () => {
    configure({ maxAgents: 1 });
    const manager = createManager();
    const initializing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    children.initialize.mockImplementationOnce(async (options) => {
      initializing.resolve();
      await release.promise;
      return children.open(options);
    });
    const first = manager.spawnAgent(spawnParams('first'));
    try {
      await Promise.race([first, initializing.promise]);
      expect(manager.getActiveAgents('parent')).toEqual([
        { agent_name: 'first', agent_status: 'pending_init' },
      ]);
      await expect(manager.spawnAgent(spawnParams('second', 'other-parent'))).rejects.toThrow(
        /capacity/,
      );
      expect(manager.listAgentInfos('other-parent')).toEqual([]);
    } finally {
      release.resolve();
      await first;
    }
    expect(children.sessions).toHaveLength(1);
    const [child] = children.sessions;
    child.finish(answer('done'));
    await tick();
    const compaction = Promise.withResolvers<void>();
    child.compact.mockReturnValueOnce(compaction.promise);
    const work = child.session.compact();
    try {
      await expect(manager.spawnAgent(spawnParams('second'))).rejects.toThrow(/capacity/);
    } finally {
      compaction.resolve();
      await work;
    }
    await manager.spawnAgent(spawnParams('second'));
  });

  test('evicts the least-recently used idle session and reopens its saved history', async () => {
    configure({ maxAgents: 2 });
    const manager = createManager();
    const clock = spyOn(performance, 'now').mockReturnValue(0);
    try {
      for (const [index, taskName] of ['first', 'second'].entries()) {
        clock.mockReturnValue(index);
        await manager.spawnAgent(spawnParams(taskName));
        children.sessions[index].finish(answer(taskName));
        await tick();
      }
      const history = manager.getAgentInfo('second', 'parent');
      fs.writeFileSync(history.sessionFile, '{"type":"session"}\n');
      clock.mockReturnValue(2);
      await manager.sendMessage('parent', 'first', 'hit');
      expect(children.sessions).toHaveLength(2);
      children.sessions[0].finish(answer('hit'));
      await tick();

      await manager.spawnAgent(spawnParams('third'));
      expect(children.close.mock.calls.map(([session]) => session)).toEqual([
        children.sessions[1].native,
      ]);
      expect(readInfoFile(history.infoFile)?.finalResponse).toBe('second');
      expect(await manager.sendMessage('parent', 'second', 'cold resume')).toEqual({
        delivery: 'prompt',
      });
      expect(children.sessions.at(-1)?.options.info.sessionFile).toBe(history.sessionFile);
      expect(fs.readFileSync(history.sessionFile, 'utf8')).toBe('{"type":"session"}\n');
    } finally {
      clock.mockRestore();
    }
  });

  test('keeps the slot and history owned after a cleanup timeout until the hook exits', async () => {
    configure({ maxAgents: 1 });
    const manager = createManager();
    await manager.spawnAgent(spawnParams('worker'));
    children.sessions[0].finish(answer('old answer'));
    await tick();
    const historyPath = manager.getAgentInfo('worker', 'parent').sessionFile;
    const history = '{"type":"session"}\n';
    fs.writeFileSync(historyPath, history);

    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    children.close.mockImplementationOnce(async () => {
      closing.resolve();
      await release.promise;
    });
    const replacement = manager.spawnAgent(spawnParams('replacement'));
    try {
      await Promise.race([replacement, closing.promise]);
      await expect(replacement).rejects.toThrow(/still closing/);
      await expect(manager.spawnAgent(spawnParams('next'))).rejects.toThrow(/capacity/);
      const other = createManager();
      await expect(other.sendMessage('parent', 'worker', 'duplicate')).rejects.toThrow(
        /active in another host/,
      );
      expect(children.sessions).toHaveLength(1);
      expect(fs.readFileSync(historyPath, 'utf8')).toBe(history);
    } finally {
      release.resolve();
      await replacement.catch(() => {});
    }

    await manager.sendMessage('parent', 'worker', 'resume after cleanup');
    expect(children.sessions.at(-1)?.options.info.sessionFile).toBe(historyPath);
    expect(fs.readFileSync(historyPath, 'utf8')).toBe(history);
  });

  test('rejects cold resume with missing history while retaining the saved result', async () => {
    const history = saveHistory('worker');
    fs.rmSync(history.sessionFile);
    const manager = createManager();
    await expect(manager.sendMessage('parent', 'worker', 'retry')).rejects.toThrow(/missing/);
    expect(readInfoFile(history.infoFile)?.finalResponse).toBe('saved answer');
    expect(fs.existsSync(history.sessionFile)).toBe(false);
    expect(children.initialize).not.toHaveBeenCalled();
  });

  test('restores the last result after unaccepted input and notifies only after a fresh completion', async () => {
    const notifications: AgentCompletionEvent[] = [];
    const manager = createManager({ onCompletion: (event) => notifications.push(event) });
    await manager.spawnAgent(spawnParams('worker'));
    const [child] = children.sessions;
    child.finish(answer('previous'));
    await tick();

    const rejection = new Error('input rejected');
    child.session.prompt.mockRejectedValueOnce(rejection);
    await expect(manager.sendMessage('parent', 'worker', 'unaccepted')).rejects.toBe(rejection);
    expect(manager.getAgentInfo('worker', 'parent')).toMatchObject({
      finalResponse: 'previous',
      lastTaskMessage: 'initial task',
      messageCount: 1,
      status: 'completed',
    });
    expect(notifications).toHaveLength(1);

    await manager.sendMessage('parent', 'worker', 'accepted');
    children.sessions.at(-1)!.finish(answer('fresh'));
    await tick();
    expect(notifications).toMatchObject([
      { status: 'completed', finalResponse: 'previous' },
      { status: 'completed', finalResponse: 'fresh' },
    ]);
  });

  test('rejects late steering and leaves the next run in control of its input', async () => {
    const manager = createManager();
    await manager.spawnAgent(spawnParams('worker'));
    const [child] = children.sessions;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    child.session.steer.mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });
    const steer = manager.sendMessage('parent', 'worker', 'late');
    let next: ReturnType<typeof manager.sendMessage> | undefined;
    try {
      await Promise.race([entered.promise, steer]);
      child.finish(answer('finished'));
      await tick();
      next = manager.sendMessage('parent', 'worker', 'next');
      await tick();
      expect(child.session.prompt.mock.calls.map(([message]) => message)).toEqual(['initial task']);
      release.resolve();
      await expect(steer).rejects.toThrow(/ended while steering/);
      expect(await next).toEqual({ delivery: 'prompt' });
      expect(manager.getAgentInfo('worker', 'parent').lastTaskMessage).toBe('next');
    } finally {
      release.resolve();
      await Promise.allSettled([steer, next]);
    }
  });

  test('bounds assistant response time and clears the deadline while tools execute', async () => {
    const notifications: AgentCompletionEvent[] = [];
    const timeoutMs = 30_000;
    const manager = createManager({
      modelResponseTimeoutMs: timeoutMs,
      onCompletion: (event) => notifications.push(event),
    });
    await manager.spawnAgent(spawnParams('worker'));
    const [child] = children.sessions;
    const timers = spyOn(globalThis, 'setTimeout');
    const clear = spyOn(globalThis, 'clearTimeout');
    try {
      child.emit({ type: 'message_start', message: assistant() });
      const firstDeadline = timers.mock.results[0].value;
      child.emit({ type: 'message_end', message: assistant([], 'toolUse') });
      expect(clear).toHaveBeenCalledWith(firstDeadline);
      child.emit({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'read' });
      child.emit({ type: 'tool_execution_end', toolCallId: 'call' });
      expect(timers.mock.calls.filter(([, delay]) => delay === timeoutMs)).toHaveLength(1);

      child.emit({ type: 'message_start', message: assistant() });
      child.emit({
        type: 'message_update',
        message: assistant(),
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'unfinished' },
      });
      const index = timers.mock.calls.findLastIndex(([, delay]) => delay === timeoutMs);
      const [expire] = timers.mock.calls[index];
      if (typeof expire !== 'function') throw new Error('expected a response timer callback');
      clearTimeout(timers.mock.results[index].value);
      expire();
      await tick();
      expect(notifications).toMatchObject([{ taskName: 'worker', status: 'errored' }]);
      expect(manager.getActiveAgents('parent')).toEqual([]);
    } finally {
      timers.mockRestore();
      clear.mockRestore();
    }
  });

  test('publishes a terminal result and releases the slot when the metadata save fails', async () => {
    configure({ maxAgents: 1 });
    const activity: AgentActivityEvent[] = [];
    const notifications: AgentCompletionEvent[] = [];
    const errors: Error[] = [];
    const manager = createManager({
      onActivityChange: (event) => activity.push(event),
      onCompletion: (event) => notifications.push(event),
      onError: (error) => errors.push(error),
    });
    await manager.spawnAgent(spawnParams('worker'));
    const { infoFile } = manager.getAgentInfo('worker', 'parent');
    const failure = new Error('metadata is locked');
    const rename = fs.renameSync;
    const save = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === infoFile) throw failure;
      return rename(from, to);
    });
    try {
      children.sessions[0].finish(answer('complete'));
      await tick();
      expect(activity.at(-1)).toMatchObject({ taskName: 'worker', status: 'completed' });
      expect(notifications).toMatchObject([{ status: 'completed', finalResponse: 'complete' }]);
      expect(errors).toContain(failure);
      expect(readInfoFile(infoFile)?.status).toBe('running');
    } finally {
      save.mockRestore();
    }
    await manager.spawnAgent(spawnParams('next'));
    expect(manager.getActiveAgents('parent').map(({ agent_name }) => agent_name)).toEqual(['next']);
  });

  test('counts assistant tokens and compactions and persists final context occupancy', async () => {
    const manager = createManager();
    await manager.spawnAgent(spawnParams('worker'));
    const [child] = children.sessions;
    child.entries.push(
      {
        type: 'message',
        message: {
          role: 'assistant',
          usage: { input: 3, output: 2, cacheWrite: 4, cacheRead: 300, totalTokens: 309 },
        },
      },
      { type: 'message', message: { role: 'toolResult', usage: { input: 99 } } },
    );
    expect(manager.getWidgetSnapshot('parent')).toMatchObject([{ tokens: 9, compactionCount: 0 }]);
    child.entries.push({ type: 'compaction' });
    expect(manager.getWidgetSnapshot('parent')).toMatchObject([{ tokens: 9, compactionCount: 1 }]);
    const occupancy = { contextWindow: 1000, tokens: 25, percent: 2.5 };
    child.session.getContextUsage.mockReturnValue(occupancy);
    child.finish(answer('done'));
    await tick();
    expect(manager.getAgentInfo('worker', 'parent').contextUsage).toEqual(occupancy);
    expect(manager.getWidgetSnapshot('parent')).toEqual([]);
  });
});
