import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentSession,
  AgentSessionServices,
  ContextEventResult,
  ContextWithSystemEvent,
  CreateAgentSessionResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionHandler,
} from '@earendil-works/pi-coding-agent';
import type { ChildSessionOptions } from '../src/runtime.js';
import { useTestAgentDir } from './utils.js';

const agentDir = useTestAgentDir();
const sdk = await import('@earendil-works/pi-coding-agent');
const { createChildSession, shutdownChildSession } = await import('../src/runtime.js');
const model = { provider: 'test', id: 'team/model' };
const similarModel = { ...model, id: 'team/model-next' };

function stubSessionCreation() {
  const modelRuntime = {
    getAvailable: async () => [{ ...model, provider: 'other' }, similarModel, model],
  };
  const noDiagnostics = () => ({ diagnostics: [] });
  const services = {
    diagnostics: [],
    modelRuntime,
    resourceLoader: {
      getExtensions: () => ({ errors: [] }),
      getSkills: noDiagnostics,
      getPrompts: noDiagnostics,
      getThemes: noDiagnostics,
    },
  };
  const session = { model, modelRuntime, bindExtensions: mock(async () => {}) };
  const createServices = spyOn(sdk, 'createAgentSessionServices').mockResolvedValue(
    services as unknown as AgentSessionServices,
  );
  const createSession = spyOn(sdk, 'createAgentSessionFromServices').mockResolvedValue({
    session,
  } as unknown as CreateAgentSessionResult);
  return { createServices, createSession, session };
}

describe('child session configuration', () => {
  let options: ChildSessionOptions;
  let boundary: ReturnType<typeof stubSessionCreation>;

  beforeEach(() => {
    const cwd = mkdtempSync(join(agentDir, 'runtime-'));
    options = {
      info: {
        cwd,
        sessionFile: join(cwd, 'child.jsonl'),
        provider: model.provider,
        modelId: model.id,
      },
      systemPromptPath: join(cwd, 'SYSTEM.md'),
      appendSystemPromptPath: join(cwd, 'APPEND_SYSTEM.md'),
      checkCanceled() {},
      onCreated() {},
      onError() {},
      onShutdown() {},
      log() {},
    };
    boundary = stubSessionCreation();
  });

  afterEach(() => {
    boundary.createServices.mockRestore();
    boundary.createSession.mockRestore();
  });

  test('gates project settings with parent trust, saved decisions, and the headless default', async () => {
    const { cwd } = options.info;
    const configDir = join(cwd, sdk.CONFIG_DIR_NAME);
    mkdirSync(configDir);
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ defaultTools: ['read'] }));
    const store = new sdk.ProjectTrustStore(agentDir);
    store.set(cwd, true);

    await createChildSession({ ...options, projectTrusted: false });
    await createChildSession(options);
    store.set(cwd, null);
    await createChildSession(options);

    const settings = boundary.createServices.mock.calls.map(([call]) => call.settingsManager!);
    expect(settings.map((manager) => manager.isProjectTrusted())).toEqual([false, true, false]);
    expect(settings.map((manager) => manager.getDefaultTools())).toEqual([
      undefined,
      ['read'],
      undefined,
    ]);
  });

  test('keeps authored prompt text and tool declarations while filtering generated system sections', async () => {
    const systemText = 'Literal <skills>user text</skills>\n';
    const appendText = 'Extra instructions\n';
    writeFileSync(options.systemPromptPath, '\uFEFF' + systemText);
    writeFileSync(options.appendSystemPromptPath, appendText);
    await createChildSession(options);

    const [{ resourceLoaderOptions: loader }] = boundary.createServices.mock.calls[0];
    expect(loader).toMatchObject({
      noContextFiles: true,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    expect(loader?.systemPromptOverride?.('automatic system text')).toBe(systemText);
    expect(loader?.appendSystemPromptOverride?.(['automatic append text'])).toEqual([appendText]);

    const factory = loader?.extensionFactories?.find(
      ({ name }) => name === 'subagent-system-prompt',
    );
    type Transform = ExtensionHandler<ContextWithSystemEvent, ContextEventResult>;
    let transform: Transform | undefined;
    await factory!.factory({
      on(event: string, handler: Transform) {
        if (event === 'context_with_system') transform = handler;
      },
    } as unknown as ExtensionAPI);
    const keptSections = {
      preamble: 'base',
      tools: 'available',
      rules: 'scope',
      model: 'test/model',
      codemode: 'Use read through codemode',
    };
    const keptPatch = { addendum: 'append', rules: null, model: 'test/model-next', codemode: null };
    const system = {
      role: 'system' as const,
      content: systemText,
      sections: { ...keptSections, docs: 'Pi docs' },
      timestamp: 0,
    };
    const patch = {
      role: 'system' as const,
      content: '',
      sections: { ...keptPatch, skills: 'skill summary', cwd: 'project path' },
      toolsRemoved: [{ name: 'retired_tool' }],
      timestamp: 1,
    };
    const user = { role: 'user' as const, content: 'Continue', timestamp: 2 };
    const event: ContextWithSystemEvent = {
      type: 'context_with_system',
      messages: [system, user, patch],
    };
    expect(await transform!(event, {} as ExtensionContext)).toEqual({
      messages: [{ ...system, sections: keptSections }, user, { ...patch, sections: keptPatch }],
    });
  });

  test('distinguishes omitted tools, an explicit empty list, and an allowlist', async () => {
    await createChildSession(options);
    await createChildSession({ ...options, info: { ...options.info, tools: '' } });
    await createChildSession({ ...options, info: { ...options.info, tools: 'read, ,grep ' } });

    const calls = boundary.createSession.mock.calls.map(([call]) => ({
      tools: call.tools,
      noTools: call.noTools,
    }));
    expect(calls).toEqual([
      { tools: undefined, noTools: undefined },
      { tools: undefined, noTools: 'builtin' },
      { tools: ['read', 'grep'], noTools: undefined },
    ]);
  });

  test('selects the exact route and transfers cleanup ownership before a binding failure', async () => {
    const owned = mock();
    boundary.session.bindExtensions.mockImplementation(async () => {
      expect(owned).toHaveBeenCalledWith(boundary.session);
      boundary.session.model = similarModel;
    });
    await expect(createChildSession({ ...options, onCreated: owned })).rejects.toThrow(
      /changed the selected model/,
    );
    expect(boundary.createSession.mock.calls[0][0].model).toBe(model);
  });
});

test('disposes at the shutdown deadline and keeps ownership until the hook exits', async () => {
  const hook = Promise.withResolvers<void>();
  const disposed = Promise.withResolvers<void>();
  const disposeFailure = new Error('dispose failed');
  const child = {
    extensionRunner: { emit: () => hook.promise },
    dispose() {
      disposed.resolve();
      throw disposeFailure;
    },
  };
  let settled = false;
  const outcome = shutdownChildSession(child as unknown as AgentSession, 0).then(
    () => {
      settled = true;
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );

  try {
    await disposed.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
  } finally {
    hook.resolve();
  }

  const error = await outcome;
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).errors).toEqual([
    expect.objectContaining({ message: expect.stringMatching(/timed out/) }),
    disposeFailure,
  ]);
});
