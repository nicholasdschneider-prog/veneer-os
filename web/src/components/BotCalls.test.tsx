import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BotCallRing, BotCallSettings, answerCallTarget, minutesUntilEastern, pausedUntilLabel } from './BotCalls';

describe('bot calls', () => {
  it('times a pause until 8 AM Eastern and labels when it ends', () => {
    // 14:00 UTC on Nov 29 is 9:00 AM Eastern (standard time).
    expect(minutesUntilEastern(8, new Date('2026-11-29T14:00:00Z'))).toBe(23 * 60);
    expect(minutesUntilEastern(8, new Date('2026-11-29T12:59:00Z'))).toBe(1);
    expect(minutesUntilEastern(8, new Date('2026-11-29T13:00:00Z'))).toBe(1440);
    const now = new Date('2026-11-29T20:00:00Z');
    expect(pausedUntilLabel('2026-11-29T20:42:00Z', now)).toBe('3:42 PM');
    expect(pausedUntilLabel('2026-11-30T13:00:00Z', now)).toBe('Mon 8:00 AM');
  });

  it('reads the decision from a tapped call notification and nothing else', () => {
    expect(answerCallTarget('#/answer-call/abc-123')).toBe('abc-123');
    expect(answerCallTarget('#/answer-call/a%20b')).toBe('a b');
    expect(answerCallTarget('#/answer-call/')).toBeNull();
    expect(answerCallTarget('#/answer-call/abc/extra')).toBeNull();
    expect(answerCallTarget('#/answer-call/%E0%A4%A')).toBeNull();
    expect(answerCallTarget('#/bots/abc-123')).toBeNull();
  });

  it('shows nothing until a bot rings, and loads settings before offering switches', () => {
    expect(renderToStaticMarkup(<BotCallRing enabled />)).toBe('');
    const settings = renderToStaticMarkup(<BotCallSettings />);
    expect(settings).toContain('Loading call settings');
    expect(settings).not.toContain('role="switch"');
  });
});
