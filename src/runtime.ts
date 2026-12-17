import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  createCodemodeExtension,
  createToolSearchExtension,
  getAgentDir,
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionServices,
  type PromptOptions,
} from '@earendil-works/pi-coding-agent';

export interface ChildSessionOptions {
  info: {
    cwd: string;
    sessionFile: string;
    provider: string;
    modelId: string;
    thinking?: AgentSession['thinkingLevel'];
    tools?: string;
    extensionPaths?: string[];
  };
  systemPromptPath: string;
  appendSystemPromptPath: string;
  /** Parent's effective trust decision for a matching working directory. */
  projectTrusted?: boolean;
  /** Transfers cleanup ownership, including when binding subsequently fails. */
  onCreated: (session: AgentSession) => void;
  checkCanceled: () => void;
  onError: (error: unknown) => void;
  /** Synchronously registers the parent's cancellation/closing request. */
  onShutdown: () => void;
  log: (text: string) => void;
}

function checkDiagnostics(
  services: AgentSessionServices,
  log: ChildSessionOptions['log'],
  logged: Set<string>,
): void {
  const loader = services.resourceLoader;
  const extensions = loader.getExtensions();
  const diagnostics = [
    ...services.diagnostics,
    ...extensions.errors.map(({ path, error }) => ({
      type: 'error',
      message: `${path}: ${error}`,
    })),
    ...(extensions.warnings ?? []).map(({ path, warning }) => ({
      type: 'warning',
      message: `${path}: ${warning}`,
    })),
    ...[loader.getSkills(), loader.getPrompts(), loader.getThemes()].flatMap(({ diagnostics }) =>
      diagnostics.map(({ type, path, message }) => ({
        type,
        message: path ? `${path}: ${message}` : message,
      })),
    ),
  ];
  const errors: string[] = [];
  for (const diagnostic of diagnostics) {
    if (diagnostic.type === 'error') errors.push(diagnostic.message);
    else {
      const message = `${diagnostic.type}: ${diagnostic.message}`;
      if (!logged.has(message)) {
        logged.add(message);
        log(message);
      }
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
}

async function readOptionalPromptFile(path: string): Promise<string | undefined> {
  try {
    const source = await readFile(path, 'utf8');
    const text = source.startsWith('\uFEFF') ? source.slice(1) : source;
    return text.trim() ? text : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Assemble one independent SDK session. The caller owns all lifecycle tracking and cleanup. */
export async function createChildSession(options: ChildSessionOptions): Promise<AgentSession> {
  const { info, checkCanceled } = options;
  checkCanceled();
  const cwd = resolve(info.cwd);
  const [systemPrompt, appendSystemPrompt] = await Promise.all([
    readOptionalPromptFile(resolve(options.systemPromptPath)),
    readOptionalPromptFile(resolve(options.appendSystemPromptPath)),
  ]);
  checkCanceled();

  const agentDir = getAgentDir();
  // Gate project settings until the effective trust decision is resolved.
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  // Resolve headless trust from the parent's decision, native store, and default policy.
  const projectTrusted =
    options.projectTrusted ??
    new ProjectTrustStore(agentDir).get(cwd) ??
    (!hasTrustRequiringProjectResources(cwd) ||
      settingsManager.getDefaultProjectTrust() === 'always');
  settingsManager.setProjectTrusted(projectTrusted);

  const explicitCodemode = info.extensionPaths?.includes('builtin:codemode');
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      noContextFiles: true,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      // Empty sources block discovery; overrides keep the already-read text opaque.
      systemPrompt: '',
      appendSystemPrompt: [],
      systemPromptOverride: () => systemPrompt,
      appendSystemPromptOverride: () =>
        appendSystemPrompt === undefined ? [] : [appendSystemPrompt],
      // Provide native tools inactive; the SDK owns activation through defaultTools/tools.
      additionalExtensionPaths: [
        ...new Set([...(info.extensionPaths ?? []), 'builtin:codemode', 'builtin:tool-search']),
      ],
      extensionFactories: [
        {
          name: 'codemode',
          builtin: true,
          replaceable: true,
          factory: createCodemodeExtension(),
        },
        {
          name: 'tool-search',
          builtin: true,
          replaceable: true,
          factory: createToolSearchExtension(),
        },
        {
          name: 'subagent-system-prompt',
          hidden: true,
          factory(pi) {
            pi.on('before_agent_start', (event) => {
              // Native custom-base semantics let SYSTEM.md replace this default rule too.
              event.systemPromptOptions.promptGuidelines.push(
                'You are a subagent working for a main agent. Work only on the assigned task and follow its scope precisely.',
              );
            });
            // Run after configured extensions and project every system section patch.
            // Keep opaque content and tool declarations; native forced prompts still apply.
            pi.on('context_with_system', (event) => ({
              messages: event.messages.map((message) =>
                message.role === 'system' && message.sections
                  ? {
                      ...message,
                      sections: Object.fromEntries(
                        Object.entries(message.sections).filter(([name]) =>
                          ['preamble', 'tools', 'rules', 'addendum', 'model', 'codemode'].includes(
                            name,
                          ),
                        ),
                      ),
                    }
                  : message,
              ),
            }));
          },
        },
      ],
    },
  });
  checkCanceled();
  const loggedDiagnostics = new Set<string>();
  checkDiagnostics(services, options.log, loggedDiagnostics);
  // Only explicit +codemode opts in; providing its implementation must not enable it.
  // Resource loading reloads settings, so apply the explicit opt-in afterwards.
  if (explicitCodemode) {
    const defaults = settingsManager.getDefaultTools();
    settingsManager.applyOverrides({
      defaultTools: defaults ? [...defaults, 'codemode'] : ['+codemode'],
    });
  }

  const available = await services.modelRuntime.getAvailable(info.provider);
  checkCanceled();
  const model = available.find(
    (model) => model.provider === info.provider && model.id === info.modelId,
  );
  if (!model) throw new Error(`Model is not available: ${info.provider}/${info.modelId}`);

  const tools = info.tools
    ?.split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.open(info.sessionFile, dirname(info.sessionFile), cwd),
    model,
    thinkingLevel: info.thinking,
    ...(tools === undefined ? {} : tools.length ? { tools } : { noTools: 'builtin' as const }),
  });
  // Transfer cleanup ownership before cancellation checks and extension binding.
  options.onCreated(session);
  checkCanceled();
  // Binding forwards hook/provider failures through onError; collect them for startup validation.
  const bindingErrors: string[] = [];
  let binding = true;
  try {
    await session.bindExtensions({
      mode: 'print',
      onError(error) {
        if (binding)
          bindingErrors.push(
            `Extension "${error.extensionPath}" error: ${error.event}: ${error.error}`,
          );
        options.onError(error);
      },
      shutdownHandler: options.onShutdown,
    });
  } finally {
    binding = false;
  }
  checkCanceled();
  if (bindingErrors.length) throw new Error(bindingErrors.join('\n'));
  // resources_discover runs during binding and can add diagnostics after services creation.
  checkDiagnostics(services, options.log, loggedDiagnostics);

  const stillAvailable = await session.modelRuntime.getAvailable(info.provider);
  checkCanceled();
  if (
    !stillAvailable.some((model) => model.provider === info.provider && model.id === info.modelId)
  ) {
    throw new Error(
      `Model is not available after extension binding: ${info.provider}/${info.modelId}`,
    );
  }
  if (session.model?.provider !== info.provider || session.model.id !== info.modelId) {
    throw new Error(
      `Extensions changed the selected model: expected ${info.provider}/${info.modelId}, got ${session.model?.provider}/${session.model?.id}`,
    );
  }
  return session;
}

/** Return the submitted prompt promise; the caller also waits for native idle to track completion. */
export function promptChildSession(
  session: AgentSession,
  message: string,
  preflightResult: NonNullable<PromptOptions['preflightResult']>,
): Promise<void> {
  return session.prompt(message, { source: 'rpc', preflightResult });
}

/**
 * Call once after initialization, submitted input, and native work have exited.
 * The timeout bounds native disposal, not ownership: keep tracking a timed-out
 * hook until it actually exits. Hosts can bound their own wait without reopening JSONL.
 * Disposal failures never skip the ownership wait; every independent failure stays visible.
 */
export async function shutdownChildSession(
  session: AgentSession,
  timeoutMs = 5_000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failures: unknown[] = [];
  const shutdown = session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  try {
    await Promise.race([
      shutdown,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Child session_shutdown timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    failures.push(error);
  } finally {
    clearTimeout(timer);
    // Native disposal stays bounded even when the hook never exits.
    try {
      session.dispose();
    } catch (error) {
      failures.push(error);
    }
  }
  // Keep ownership until the hook actually exits; a late rejection stays visible too.
  try {
    await shutdown;
  } catch (error) {
    if (!failures.includes(error)) failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      `Child session shutdown failed: ${failures
        .map((failure) => (failure instanceof Error ? failure.message : String(failure)))
        .join('; ')}`,
    );
}
