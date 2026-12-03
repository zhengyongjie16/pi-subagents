import { afterEach, beforeAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  initTheme,
  type Theme,
  type ToolRenderContext,
  type ToolRenderers,
} from '@earendil-works/pi-coding-agent';
import { Text, type TUI } from '@earendil-works/pi-tui';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import type { AgentInfo } from '../src/core.js';
import { useTestAgentDir } from './utils.js';

const testDir = useTestAgentDir();
const core = await import('../src/core.js');
const { SubagentPeekOverlay } = await import('../src/peek.js');
const plainTheme = { fg: (_color: string, text: string) => text } as Theme;
const timestamp = '2026-01-01T00:00:00.000Z';
let overlay: InstanceType<typeof SubagentPeekOverlay> | undefined;
const sockets: PassThrough[] = [];
let restoreConnect: () => void;

beforeAll(() => {
  initTheme('dark');
});

beforeEach(() => {
  const connect = spyOn(net, 'connect').mockImplementation(() => {
    const socket = new PassThrough();
    sockets.push(socket);
    return socket as unknown as net.Socket;
  });
  restoreConnect = () => connect.mockRestore();
});

afterEach(() => {
  overlay?.dispose();
  overlay = undefined;
  for (const socket of sockets.splice(0)) socket.destroy();
  restoreConnect();
});

function agentInfo(): AgentInfo {
  const cwd = fs.mkdtempSync(join(testDir, 'peek-'));
  return {
    id: randomUUID(),
    taskName: 'worker',
    parentSessionId: 'parent',
    provider: 'test',
    modelId: 'test-model',
    model: 'test:test-model',
    cwd,
    sessionFile: join(cwd, 'history.jsonl'),
    infoFile: join(cwd, 'info.json'),
    logFile: join(cwd, 'agent.log'),
    status: 'running',
    createdAt: 0,
    updatedAt: 0,
    lastActivity: 0,
    messageCount: 0,
  };
}

function jsonl(...entries: unknown[]): string {
  return entries.map((entry) => JSON.stringify(entry) + '\n').join('');
}

function header(info: AgentInfo, version = 3) {
  return { type: 'session', id: info.id, cwd: info.cwd, version, timestamp };
}

function history(info: AgentInfo, ...messages: unknown[]): string {
  return jsonl(
    header(info),
    ...messages.map((message, index) => ({
      type: 'message',
      id: String(index),
      parentId: index === 0 ? null : String(index - 1),
      timestamp,
      message,
    })),
  );
}

function user(content: string) {
  return { role: 'user' as const, content, timestamp: 0 };
}

function assistant(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'test',
    model: 'test-model',
    content,
    stopReason: 'toolUse',
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

const call = { type: 'toolCall' as const, id: 'call', name: 'codemode', arguments: {} };
const textResult = (text: string) => ({ content: [{ type: 'text' as const, text }] });

function previewRenderer() {
  const calls: ToolRenderContext[] = [];
  const results: ToolRenderContext[] = [];
  const renderers: ToolRenderers = {
    renderCall(_args, _theme, context) {
      calls.push(context);
      return new Text('command preview', 0, 0);
    },
    renderResult(result, _options, _theme, context) {
      results.push(context);
      const first = result.content[0];
      return new Text(first?.type === 'text' ? first.text : '', 0, 0);
    },
  };
  return { renderers, calls, results };
}

function openPeek(info = agentInfo(), renderers: ToolRenderers = {}) {
  const requestRender = mock(() => {});
  const done = mock((_navigation?: 'previous' | 'next') => {});
  const tui = { terminal: { rows: 26 }, requestRender } as unknown as TUI;
  const view = new SubagentPeekOverlay(tui, plainTheme, info, done, renderers);
  overlay = view;
  return {
    view,
    requestRender,
    done,
    get socket() {
      return sockets.at(-1)!;
    },
    send(...events: unknown[]) {
      this.socket.write(jsonl(...events));
    },
    text() {
      return view.render(90).map(stripVTControlCharacters).join('\n');
    },
    footer() {
      return stripVTControlCharacters(view.render(90).at(-2)!);
    },
    poll() {
      view['poll']();
    },
  };
}

test('replays legacy history without migrating the writer’s file', () => {
  const info = agentInfo();
  const original = jsonl(header(info, 1), {
    type: 'message',
    timestamp,
    message: user('历史记录 😀'),
  }).trimEnd();
  fs.writeFileSync(info.sessionFile, original);

  const peek = openPeek(info);
  expect(peek.text()).toContain('历史记录 😀');
  expect(peek.view.render(90).join('\n')).not.toMatch(/\x1b\]133;[ABC]\x07/);
  expect(fs.readFileSync(info.sessionFile, 'utf8')).toBe(original);
});

test('reads a multiblock UTF-8 append once complete and leaves its partial bytes intact', () => {
  const info = agentInfo();
  const message = user('x'.repeat(1024 * 1024) + '中文 😀');
  const record = Buffer.from(history(info, message));
  const split = record.indexOf(Buffer.from('😀')) + 1;
  const partial = record.subarray(0, split);
  fs.writeFileSync(info.sessionFile, partial);

  const peek = openPeek(info);
  expect(peek.view['sessionManager']?.buildSessionContext().messages).toEqual([]);
  expect(fs.readFileSync(info.sessionFile).equals(partial)).toBe(true);

  fs.appendFileSync(info.sessionFile, record.subarray(split));
  peek.poll();
  const [saved] = peek.view['sessionManager']!.buildSessionContext().messages;
  expect(saved?.role === 'user' && saved.content === message.content).toBe(true);
  expect(fs.readFileSync(info.sessionFile).equals(record)).toBe(true);
});

test('keeps the last good history and retries after a failed same-size reload', () => {
  const info = agentInfo();
  const original = history(info, user('previous'));
  fs.writeFileSync(info.sessionFile, original);
  const peek = openPeek(info);

  fs.writeFileSync(info.sessionFile, '{"type":"sess');
  peek.send({ type: 'sync' });
  expect(peek.text()).toContain('previous');

  const replacement = history(info, user('restored'));
  expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
  fs.writeFileSync(info.sessionFile, replacement);
  peek.poll();
  expect(peek.text()).toContain('restored');
  expect(peek.text()).not.toContain('previous');
});

test('replays a recorded tool error without starting live tool execution', () => {
  const info = agentInfo();
  fs.writeFileSync(
    info.sessionFile,
    history(info, {
      ...assistant([call]),
      stopReason: 'aborted',
      errorMessage: 'recorded failure',
    }),
  );
  const renderer = previewRenderer();
  const peek = openPeek(info, renderer.renderers);

  expect(peek.text()).toContain('recorded failure');
  expect(
    renderer.calls.some(({ argsComplete, executionStarted }) => argsComplete || executionStarted),
  ).toBe(false);
  expect(renderer.results.at(-1)?.isError).toBe(true);
});

test('marks decoded tool arguments complete and waits for evidence before starting execution', () => {
  const renderer = previewRenderer();
  const peek = openPeek(undefined, renderer.renderers);
  const message = assistant([call]);
  peek.send(
    { type: 'message_start', message: assistant([]) },
    {
      type: 'message_update',
      message,
      assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0 },
    },
  );
  expect(renderer.calls.at(-1)).toMatchObject({ argsComplete: false, executionStarted: false });

  peek.send({ type: 'message_end', message });
  expect(renderer.calls.at(-1)).toMatchObject({ argsComplete: true, executionStarted: false });
  peek.send({
    type: 'tool_execution_start',
    toolCallId: call.id,
    toolName: call.name,
    args: call.arguments,
  });
  expect(renderer.calls.at(-1)).toMatchObject({ executionStarted: true, expanded: false });
  expect(peek.text().match(/command preview/g)).toHaveLength(1);
});

test('sync reuses a persisted tool row and replaces partial output with the final result', () => {
  const info = agentInfo();
  fs.writeFileSync(info.sessionFile, history(info, assistant([call])));
  const renderer = previewRenderer();
  const peek = openPeek(info, renderer.renderers);

  peek.send({
    type: 'sync',
    status: 'tool',
    activeTools: [
      {
        toolCallId: call.id,
        toolName: call.name,
        args: call.arguments,
        partialResult: textResult('live progress'),
      },
    ],
  });
  expect(peek.text().match(/command preview/g)).toHaveLength(1);
  expect(peek.text()).toContain('live progress');
  expect(renderer.results.at(-1)).toMatchObject({ executionStarted: true, isPartial: true });

  peek.send({
    type: 'tool_execution_end',
    toolCallId: call.id,
    result: textResult('final result'),
  });
  expect(peek.text()).toContain('final result');
  expect(peek.text()).not.toContain('live progress');
});

test('defers file reload while streaming or executing and resumes it after settlement', () => {
  const info = agentInfo();
  const tool = { ...call, name: 'custom_tool' };
  const message = assistant([tool]);
  fs.writeFileSync(info.sessionFile, history(info));
  const peek = openPeek(info);

  peek.send({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'streaming answer' },
  });
  const saved = user('saved while streaming');
  fs.writeFileSync(info.sessionFile, history(info, saved, message));
  peek.poll();
  expect(peek.text()).toContain('streaming answer');
  expect(peek.text()).not.toContain(saved.content);

  peek.send({ type: 'agent_settled' });
  expect(peek.text()).toContain(saved.content);
  expect(peek.text()).not.toContain('streaming answer');

  const prior = user('history before execution');
  fs.writeFileSync(info.sessionFile, history(info, saved, message, prior));
  peek.poll();
  expect(peek.text()).toContain(prior.content);

  peek.send(
    { type: 'tool_execution_start', toolCallId: tool.id, toolName: tool.name, args: {} },
    { type: 'tool_execution_update', toolCallId: tool.id, partialResult: textResult('working') },
  );
  const persisted = user('latest on disk');
  fs.writeFileSync(info.sessionFile, history(info, saved, message, prior, persisted));
  peek.poll();
  expect(peek.text()).toContain('working');
  expect(peek.text()).not.toContain(persisted.content);

  peek.send({ type: 'tool_execution_end', toolCallId: tool.id, result: textResult('done') });
  peek.poll();
  expect(peek.text()).toContain(persisted.content);
  expect(peek.text()).not.toContain('working');
});

test('refreshes context usage without moving the viewport and keeps it during a failed read', () => {
  const info = agentInfo();
  fs.writeFileSync(
    info.sessionFile,
    history(info, ...Array.from({ length: 32 }, (_, index) => user('entry-' + index))),
  );
  let now = Date.now();
  const date = spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const peek = openPeek(info);
    peek.view.handleInput('G');
    peek.text();
    peek.view.handleInput('g');
    const pollMetadata = () => {
      now += 1000;
      peek.poll();
    };

    const contextUsage = { contextWindow: 500_000, tokens: 60_000, percent: 12 };
    fs.writeFileSync(info.infoFile, JSON.stringify({ ...info, contextUsage }));
    pollMetadata();
    expect(peek.footer()).toContain('12%');
    expect(peek.text()).toContain('entry-0');
    expect(peek.text()).not.toContain('entry-31');

    fs.writeFileSync(info.infoFile, '{partial');
    pollMetadata();
    expect(peek.footer()).toContain('12%');

    fs.writeFileSync(info.infoFile, JSON.stringify(info));
    pollMetadata();
    expect(peek.footer()).not.toContain('12%');
  } finally {
    date.mockRestore();
  }
});

test('decodes split UTF-8 frames and ignores data from a replaced connection', () => {
  const active = spyOn(core, 'isPeekActive').mockReturnValue(true);
  let now = Date.now();
  const date = spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const peek = openPeek();
    const first = peek.socket;
    const event = Buffer.from(jsonl({ type: 'message_start', message: user('中文 😀') }));
    const split = event.indexOf(Buffer.from('😀')) + 1;
    first.write('bad frame\n');
    first.write(event.subarray(0, split));
    expect(peek.text()).not.toContain('中文');
    first.write(event.subarray(split));
    expect(peek.text()).toContain('中文 😀');
    first.write('{"type":"unfinished');

    first.emit('close');
    now += 3000;
    peek.poll();
    expect(peek.socket).not.toBe(first);
    first.write(jsonl({ type: 'message_start', message: user('late from first') }));
    peek.send({ type: 'message_start', message: user('arrived after reconnect') });
    expect(peek.text()).toContain('arrived after reconnect');
    expect(peek.text()).not.toContain('late from first');
  } finally {
    date.mockRestore();
    active.mockRestore();
  }
});

test('navigation closes the socket and timer and ignores late callbacks', () => {
  const schedule = spyOn(globalThis, 'setInterval');
  const cancel = spyOn(globalThis, 'clearInterval');
  try {
    const peek = openPeek();
    const socket = peek.socket;
    const tick = schedule.mock.calls[0][0] as () => void;
    const timer = schedule.mock.results[0].value;
    peek.view.handleInput('\x1b[C');

    expect(peek.done).toHaveBeenCalledWith('next');
    expect(cancel).toHaveBeenCalledWith(timer);
    expect(socket.destroyed).toBe(true);

    peek.requestRender.mockClear();
    tick();
    socket.emit('data', jsonl({ type: 'message_start', message: user('late event') }));
    peek.view.handleInput('q');
    expect(peek.done).toHaveBeenCalledTimes(1);
    expect(peek.requestRender).not.toHaveBeenCalled();
    expect(peek.view.render(90)).toEqual([]);
  } finally {
    cancel.mockRestore();
    schedule.mockRestore();
  }
});
