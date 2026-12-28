import type { AppContext } from '../context.js';
import { ensureIpcSecret, IPC_SECRET_HEADER } from '../runner/ipcSecret.js';

/** Commands from the web service to the call service on this Mac. */

export type CommandResult =
  | { kind: 'ok' }
  /** Nothing is listening: the command certainly did not arrive. */
  | { kind: 'down' }
  /** The service answered no. `definite` when it says the request itself was refused. */
  | { kind: 'refused'; definite: boolean; error: string }
  /** It may or may not have arrived. Never repeat it blindly. */
  | { kind: 'unknown' };
export type CallCommand = (path: string) => Promise<CommandResult>;

export function createCallCommand(ctx: Pick<AppContext, 'config'>, fetcher: typeof fetch = fetch, timeoutMs = 20_000): CallCommand {
  return async (path) => {
    try {
      const res = await fetcher(`http://127.0.0.1:${ctx.config.callPort}${path}`, { method: 'POST', headers: { [IPC_SECRET_HEADER]: ensureIpcSecret(ctx.config.dataDir) }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return { kind: 'ok' };
      const body = (await res.json().catch(() => ({}))) as { error?: unknown };
      return { kind: 'refused', definite: res.status < 500, error: typeof body.error === 'string' ? body.error.slice(0, 300) : 'The call service refused the request.' };
    } catch (error) {
      return { kind: (error as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED' ? 'down' : 'unknown' };
    }
  };
}
