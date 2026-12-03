import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let agentDir: string | undefined;

export function useTestAgentDir(): string {
  if (agentDir) return agentDir;
  // A short Unix path keeps observer sockets within their path length limit.
  const directory = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'ps-'));
  agentDir = directory;
  process.env.PI_CODING_AGENT_DIR = directory;
  process.env.PI_SUBAGENT_TEMP_DIR = directory;
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
