// Downtime notices for the chat that asked for a restart. Web may be the service
// that is down, so each notice is a file first; web posts it into the chat (see
// server/src/ops/restartNotices.ts) once it can, exactly once per id and kind.
import path from 'node:path';
import { writeJsonAtomic } from './restart-outcome.mjs';

export const noticeDir = (dataDir) => path.join(dataDir, 'run', 'restart-notices');
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

const clock = (iso) => new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', second: '2-digit',
}).format(new Date(iso));

export function duration(fromIso, toIso) {
  const seconds = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes} min ${seconds % 60} sec` : `${seconds} sec`;
}

export function noticeText({ kind, startedAt, at }) {
  switch (kind) {
    case 'starting': return `Veneer is restarting now (${clock(startedAt)} ET). Expect a short interruption; I'll post here once it is confirmed healthy.`;
    case 'down': return `Veneer did not come back healthy after the restart that began at ${clock(startedAt)} ET. As of ${clock(at)} ET it was still down or only partly up. I am checking its health and will not restart it again.`;
    case 'unrecovered': return `Veneer was still not confirmed healthy at ${clock(at)} ET after the restart that began at ${clock(startedAt)} ET. Automatic checks have stopped and someone needs to look at it.`;
    case 'recovered': return `Veneer is confirmed healthy. The restart began at ${clock(startedAt)} ET and health was verified at ${clock(at)} ET (${duration(startedAt, at)}).`;
    case 'partial': return `Veneer is answering, but the restart that began at ${clock(startedAt)} ET did not fully complete, so not every part is confirmed on the new version. Nothing will be restarted again automatically.`;
    case 'not_run': return `The planned Veneer restart did not happen (checked at ${clock(at)} ET). Nothing was interrupted, and the new version is not live yet.`;
    default: throw new Error(`Unknown notice kind: ${kind}`);
  }
}

export function writeNotice({ dataDir, id, chat, kind, startedAt, at = new Date().toISOString() }) {
  if (!ID_PATTERN.test(id)) throw new Error('Invalid notice id');
  writeJsonAtomic(path.join(noticeDir(dataDir), `${id}.${kind}.json`), {
    schema: 1, id, chat, kind, started_at: startedAt, at, text: noticeText({ kind, startedAt, at }),
  });
}
