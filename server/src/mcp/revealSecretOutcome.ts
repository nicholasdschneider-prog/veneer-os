/**
 * reveal_secret's result for the agent. Only ever a status — the value goes to
 * the user's browser alone. The note tells the agent not to talk over the card:
 * a long follow-up right after it is what made users feel they lost the chance
 * to copy the value.
 */
export type RevealPollOutcome =
  | { status: 'answered'; answer: string }
  | { status: 'dismissed' }
  | { status: 'expired' }
  | { status: 'timeout' }
  | { status: 'gone' };

export type RevealSecretResult = {
  status: 'shown' | 'dismissed' | 'timed_out';
  name: string;
  project: string | null;
  config: string | null;
  note: string;
};

export const REVEAL_SECRET_DESCRIPTION =
  'Show a Doppler secret value to the user on their screen only. You never receive the value. Use when the user asks to see or copy a secret. ' +
  'A card appears in THIS chat with a Reveal button; only they can read what it shows. ' +
  'Waits (up to about 10 minutes) until the user presses Reveal or Dismiss, then returns shown, dismissed or timed_out. ' +
  'The card stays on screen and usable (Reveal, Copy) after this returns and after your turn ends. ' +
  'Call it as the LAST thing in your turn: put any explanation before the call, and afterwards end your turn with at most one short line — never restate, guess or ask for the value.';

export function revealSecretResult(
  outcome: RevealPollOutcome,
  target: { name: string; project?: string | null; config?: string | null },
): RevealSecretResult {
  const status: RevealSecretResult['status'] =
    outcome.status === 'answered'
      ? outcome.answer === 'shown' ? 'shown' : 'dismissed'
      : outcome.status === 'dismissed'
        ? 'dismissed'
        : 'timed_out';
  const note =
    status === 'shown'
      ? 'The user revealed it; the card stays usable for them. End your turn now with at most one short line.'
      : status === 'dismissed'
        ? 'The user dismissed the card. End your turn now with at most one short line.'
        : 'The user did not act on the card in time. Do not resend; end your turn with one short line saying they can ask to see it again.';
  return {
    status,
    name: target.name,
    project: target.project ?? null,
    config: target.config ?? null,
    note,
  };
}
