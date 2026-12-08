import type { ActivityRenderItem } from './activityRuns';

export type FrozenTranscriptSegment =
  | { kind: 'static'; key: string; items: ActivityRenderItem[] }
  | {
      kind: 'live-mermaid' | 'live-image';
      key: string;
      item: Extract<ActivityRenderItem, { kind: 'assistant' }>;
    }
  | {
      kind: 'live-reveal';
      key: string;
      item: Extract<ActivityRenderItem, { kind: 'question' }>;
    };

const MERMAID_FENCE_RE = /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*mermaid(?:[ \t]+.*)?$/im;

export function containsMermaidFence(markdown: string): boolean {
  return MERMAID_FENCE_RE.test(markdown);
}

function isInteractiveItem(
  item: ActivityRenderItem,
): item is Extract<ActivityRenderItem, { kind: 'assistant' }> {
  return item.kind === 'assistant' && (containsMermaidFence(item.markdown) || /!\[|<img\b/i.test(item.markdown));
}

/** A Doppler reveal card the user can still act on: pending, or already shown
 * (Reveal/Copy keep working). Frozen markup would leave dead buttons and drop the
 * revealed value, so it stays mounted. Dismissed and expired cards freeze. */
export function isUsableRevealCard(
  item: ActivityRenderItem,
): item is Extract<ActivityRenderItem, { kind: 'question' }> {
  return item.kind === 'question'
    && item.questions[0]?.kind === 'reveal'
    && (item.status === 'pending' || item.status === 'answered')
    && !Object.values(item.answers ?? {}).some((values) => values.includes('dismissed'));
}

/** Keep Mermaid and image messages and usable reveal cards mounted while preserving inert HTML segments for
 * every ordinary historical row before, between, and after them. */
export function segmentFrozenTranscript(
  items: ActivityRenderItem[],
): FrozenTranscriptSegment[] {
  const result: FrozenTranscriptSegment[] = [];
  let staticItems: ActivityRenderItem[] = [];
  let staticKey = 'frozen-static-start';

  const flushStatic = () => {
    if (!staticItems.length) return;
    result.push({ kind: 'static', key: staticKey, items: staticItems });
    staticItems = [];
  };

  for (const item of items) {
    if (isUsableRevealCard(item)) {
      flushStatic();
      // Same key as the live row so the card keeps its state (a revealed value)
      // across the moment the turn ends and the transcript freezes.
      result.push({ kind: 'live-reveal', key: item.key, item });
      staticKey = `frozen-static-after-${item.key}`;
      continue;
    }
    if (!isInteractiveItem(item)) {
      staticItems.push(item);
      continue;
    }
    flushStatic();
    const type = containsMermaidFence(item.markdown) ? 'mermaid' : 'image';
    result.push({ kind: `live-${type}`, key: `frozen-${type}-${item.key}`, item });
    staticKey = `frozen-static-after-${item.key}`;
  }
  flushStatic();
  return result;
}
