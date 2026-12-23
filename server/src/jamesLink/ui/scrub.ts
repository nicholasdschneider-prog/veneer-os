import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import type { AppContext } from '../../context.js';
import { defaultEnvFilePath } from '../../envFile.js';
import { redactDopplerError } from '../../secrets/doppler.js';

/**
 * Last line of defense for "James never reads a raw secret": every response
 * the gateway sends has known secret values and secret-shaped text masked.
 */

export const MASK = '[secret hidden]';
const REFRESH_MS = 60_000;
/** Names whose values are ordinary text (addresses, ids, modes), not credentials. */
const PLAIN_NAME = /(?:_|^)(?:URL|URI|HOST|HOSTNAME|DOMAIN|EMAIL|USER|USERNAME|LOGIN|ID|IDS|PROJECT|CONFIG|ENVIRONMENT|ENV|MODE|FROM|TO|PHONE|NUMBER|NAME|REGION|BUCKET|PORT|PATH|DIR|BIN|ORIGIN|BASE|MODEL|MODELS|IDENTITY|TEAM|AUD|AT|EXPIRES|EXPIRY|DATE|VERSION)$/;
const SECRET_ENV = /KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|TOTP|WEBHOOK/;
const DOPPLER_REFRESH_MS = 15 * 60_000;
const DOPPLER_WAIT_MS = 20_000;

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[^"]*?(?:-----END [A-Z ]*PRIVATE KEY-----|(?=")|$)/g,
  /\bsk-(?:ant-|proj-|or-|live-|svcacct-)?[A-Za-z0-9_-]{20,}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bwhsec_[A-Za-z0-9+/=]{16,}/g,
  /\bdp\.(?:st|ct|pt|sa|said|scim|audit)\.[A-Za-z0-9._-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{16,}/g,
  /\bshp(?:at|ca|pa|ss)_[A-Fa-f0-9]{24,}/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bya29\.[A-Za-z0-9._-]{20,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bxai-[A-Za-z0-9]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /otpauth:\/\/[^\s"\\]+/g,
];
/** NAME=value lines, as in an env file or a shell export. */
const ASSIGNMENT = /\b([A-Z][A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|API_KEY|PRIVATE_KEY|ACCESS_KEY|TOTP))(\s*=\s*(?:\\?["'])?)([^\s"'\\,;<>$]{8,})/g;

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function stringsIn(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => stringsIn(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => stringsIn(v, out));
}

/** A value worth hiding by exact match: long enough and not an ordinary word, address or number. */
function credentialLike(value: string): boolean {
  return value.length >= 8 && !/^[a-z]+$/i.test(value) && !/^\d{4}-\d\d-\d\d/.test(value) && !/^\d{1,9}$/.test(value) && !/^[^\s@]+@[^\s@]+\.[a-z]+$/i.test(value) && !/^(?:https?:\/\/)?localhost|^\//.test(value);
}

export class SecretScrubber {
  private known: RegExp | null = null;
  private at = 0;
  /** Every other Doppler project and config on this Mac, which bots can read and may have written down somewhere. */
  private others: [string, string][] = [];
  private othersAt = 0;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly ctx: Pick<AppContext, 'config' | 'doppler' | 'projectDopplerCli'>,
    private readonly envFile = defaultEnvFilePath(),
    private readonly doppler: (args: string[]) => Promise<string> = (args) => runDoppler(ctx, args),
  ) {}

  /** Load the other Doppler configs, waiting only the first time. False when they have never loaded, so files cannot be cleared. */
  async ready(): Promise<boolean> {
    if (!this.ctx.projectDopplerCli) return true;
    if (Date.now() - this.othersAt > DOPPLER_REFRESH_MS) {
      this.loading ??= this.loadOthers()
        .catch((err: Error) => console.warn('[james-ui] could not load Doppler values to mask:', redactDopplerError(err)))
        .finally(() => { this.loading = null; });
      if (!this.othersAt) await Promise.race([this.loading, new Promise((r) => setTimeout(r, DOPPLER_WAIT_MS).unref())]);
    }
    return this.othersAt > 0;
  }

  private async loadOthers(): Promise<void> {
    const found: [string, string][] = [];
    for (const project of JSON.parse(await this.doppler(['projects', '--json'])) as { id: string }[]) {
      for (const config of JSON.parse(await this.doppler(['configs', '--project', project.id, '--json'])) as { name: string }[]) {
        const values = JSON.parse(await this.doppler(['secrets', 'download', '--no-file', '--format', 'json', '--project', project.id, '--config', config.name])) as Record<string, string>;
        found.push(...Object.entries(values).filter(([, v]) => typeof v === 'string'));
      }
    }
    this.others = found;
    this.othersAt = Date.now();
    this.at = 0;
  }

  private load(): RegExp | null {
    if (this.at && Date.now() - this.at < REFRESH_MS) return this.known;
    const values = new Set<string>();
    const add = (name: string | null, value: string) => {
      const v = value.trim();
      if (name && PLAIN_NAME.test(name) && !/WEBHOOK|SECRET|PASSWORD|TOKEN/.test(name)) return;
      if (name && /PASSWORD/.test(name) && v.length >= 6) values.add(v);
      else if (credentialLike(v) && (!name || SECRET_ENV.test(name) || /^(?=.*\d)(?=.*[A-Za-z])\S{20,}$/.test(v))) values.add(v);
    };
    for (const [name, value] of [...(this.ctx.doppler?.secretEntries?.() ?? []), ...this.others]) add(name, value);
    for (const file of [this.envFile, path.join(path.dirname(this.envFile), 'browser.env')]) {
      for (const line of read(file).split('\n')) {
        const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*["']?(.*?)["']?\s*$/.exec(line);
        if (m && SECRET_ENV.test(m[1]!)) add(m[1]!, m[2]!);
      }
    }
    add(null, read(path.join(path.dirname(this.envFile), 'cloudflared-token')));
    const dataDir = this.ctx.config?.dataDir;
    if (dataDir) {
      add(null, read(path.join(dataDir, 'runner-ipc-secret')));
      for (const name of ['secrets.json', 'doppler.json']) {
        try {
          const file = JSON.parse(read(path.join(dataDir, name)) || '{}') as Record<string, unknown>;
          const found: string[] = [];
          stringsIn([file.claudeOauthToken, file.apiKeys, file.runtimeToken, file.agentToken, (file.claudeAccounts as { token?: string }[] | undefined)?.map((a) => a.token)], found);
          found.forEach((v) => add(null, v));
        } catch { /* unreadable: the shapes below still apply */ }
      }
    }
    // Longest first, so a value that contains another is hidden whole. JSON-escaped forms match inside responses.
    const forms = [...values].flatMap((v) => { const json = JSON.stringify(v).slice(1, -1); return json === v ? [v] : [v, json]; });
    this.known = forms.length ? new RegExp(forms.sort((a, b) => b.length - a.length).map(escapeRe).join('|'), 'g') : null;
    this.at = Date.now();
    return this.known;
  }

  /** Mask secrets in text. Safe on serialized JSON: a mask never breaks a string. */
  scrub(text: string): string {
    const known = this.load();
    let out = known ? text.replace(known, MASK) : text;
    for (const pattern of PATTERNS) out = out.replace(pattern, MASK);
    return out.replace(ASSIGNMENT, (_m, name: string, eq: string) => `${name}${eq}${MASK}`);
  }

  holdsSecret(text: string): boolean {
    return this.scrub(text) !== text;
  }
}

function runDoppler(ctx: Pick<AppContext, 'projectDopplerCli'>, args: string[]): Promise<string> {
  const bin = path.join(ctx.projectDopplerCli!.binDir, 'doppler');
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 16 * 1024 * 1024, timeout: 15_000 }, (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || 'the Doppler CLI failed')) : resolve(stdout)));
  });
}

/** Mask secrets in every JSON or text answer of James's API. Files stream through; their routes check them. */
export function maskResponses(scrubber: SecretScrubber) {
  return (_req: Request, res: Response, next: NextFunction) => {
    void scrubber.ready();
    const json = res.json.bind(res);
    const send = res.send.bind(res);
    res.json = (value: unknown) => {
      const plain = JSON.stringify(value) ?? 'null';
      const text = scrubber.scrub(plain);
      return json(text === plain ? value : JSON.parse(text));
    };
    res.send = ((value: unknown) => send((typeof value === 'string' ? scrubber.scrub(value) : value) as never)) as Response['send'];
    next();
  };
}

function read(file: string): string {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}
