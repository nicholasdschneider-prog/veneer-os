import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { emptyStage, type StageContent, type StageState } from '@/lib/stage';
import type { StageBrief, StageFocus, StageImage } from '@/lib/stageTypes';
import { StageScreen } from './LiveStage';
import { followDocumentLink, OpenDecision } from './liveStage/BriefView';
import { Inline } from './liveStage/Inline';

const now = Date.parse('2026-12-28T12:00:00Z');
const image = (n: number, over: Partial<StageImage> = {}): StageImage => ({ url: `https://cdn.test/${n}.jpg`, src: `https://cdn.test/${n}.jpg`, caption: `Brace ${n}`, supplier: `Maker ${n}`, price: `$${n}.40`, ...over });
const sparse: StageBrief = { thread_id: 'thread-1', title: 'Shoulder brace', workspace: null, folder: null, status: null, open_decision: null, images: [], table: null, catches: [], documents: [], auto_load_from_thread: true, updated_at: '2026-12-28T11:58:00Z' };
const full: StageBrief = { ...sparse, workspace: 'Reflect', folder: 'Sourcing', status: 'Quotes in', open_decision: 'Which factory gets the sample order?', images: [image(1), image(2)], table: { columns: ['Factory', 'Price'], rows: [['**Acme**', '$4.10'], ['Bolt']] }, catches: ['Lead time is *45 days*'], documents: [{ name: 'Spec', path: null, markdown: '# Foam', image_base: null }] };
const screen = (brief: StageBrief | null, content: Partial<StageContent> = {}, over: Partial<StageState> = {}, props: { onStage?: boolean; working?: boolean } = {}) => renderToStaticMarkup(
  <StageScreen stage={{ ...emptyStage, status: 'ready', content: { brief, focus: null, liveActivity: null, updatedAt: '2026-12-28T11:58:00Z', revision: 1, ...content }, ...over }} onStage={props.onStage ?? true} working={props.working ?? false} nowMs={now} />);
const inline = (text: string) => renderToStaticMarkup(<Inline text={text} />);

describe('the live stage', () => {
  it('shows decision, photos, prices, table and catches without a click', () => {
    const html = screen(full);
    for (const text of ['Shoulder brace', 'Reflect / Sourcing', 'Quotes in', 'Open decision', 'Which factory', '$1.40', 'Maker 2', '$4.10', '<em>45 days</em>', '>Spec<']) expect(html).toContain(text);
    expect(html.match(/referrerPolicy="no-referrer"/gi)).toHaveLength(2);
    expect(html).not.toContain('Foam');
  });
  it('leaves out what is missing', () => {
    const html = screen({ ...full, images: [], open_decision: null, documents: [] });
    expect(html).not.toMatch(/Photos|Open decision|role="tab"|<img/);
    expect(html).toContain('Comparison');
    expect(screen(sparse)).toContain('appear here when James adds them');
    expect(screen({ ...sparse, documents: full.documents })).toContain('Foam');
  });
  it('says a photo is not available', () => {
    const html = screen({ ...sparse, images: [image(1, { src: null })] });
    expect(html).toContain('Photo not available');
    expect(html).toContain('$1.40');
    expect(html).not.toMatch(/<img|Enlarge/);
  });
  it('waits, refuses and keeps showing', () => {
    expect(screen(null)).toContain('Nothing on the stage');
    const without = { content: null };
    expect(screen(null, {}, { ...without, status: 'waiting' })).toContain('Nothing on the stage');
    expect(screen(null, {}, { ...without, status: 'waiting' }, { onStage: false })).toContain('Opening the project');
    expect(screen(null, {}, { ...without, status: 'forbidden' })).toContain('Only for the owner');
    expect(screen(null, {}, { ...without, status: 'missing' }, { onStage: false })).toContain('Project not found');
    const lost = screen(full, {}, { reconnecting: true });
    expect(lost).toContain('Reconnecting');
    expect(lost).toContain('$4.10');
    expect(lost).not.toContain('Live,');
  });
});

describe('a focused card', () => {
  const focus: StageFocus = { thread_id: 'thread-1', title: 'Pick the handle', section_label: '2 of 6', status: 'Two samples in', open_decision: 'Foam or cork?', body: '- **Foam** is warmer\n- Cork lasts longer', images: [], updated_at: '2026-12-28T11:58:00Z' };
  it('shows what James sent and nothing else', () => {
    const html = screen(null, { focus }, {}, { working: true });
    for (const text of ['Pick the handle', '2 of 6', 'Two samples in', 'Foam or cork?', 'Cork lasts longer']) expect(html).toContain(text);
    expect(html).not.toMatch(/Comparison|Catches|Overview|role="tab"|Veneer is working|Updated|Open decision|<img/);
  });
  it('wins over a project page and leaves out what is missing', () => {
    const html = screen(full, { focus: { ...focus, title: null, section_label: null, status: null, body: null } });
    expect(html).toContain('Foam or cork?');
    expect(html).not.toMatch(/<h1|Reflect|\$4\.10|Shoulder brace/);
  });
  it('draws bold everywhere and never its stars', () => {
    const html = screen(null, { focus: { ...focus, title: 'The **dock**', section_label: '**2** of 6', status: '**Next: **quotes', open_decision: '**A or\nB?**', body: '## **Both**\n\n| **A: Dock** | B |\n|---|---|\n| **Shark**-style. '.concat('Charges on the wall. '.repeat(8), ' | <b>Built</b> in |\n\n- **One** point\n\nStray ** stars') } });
    expect(html).not.toContain('**');
    for (const bold of ['dock', '2', 'Next:', 'A or<br/>B?', 'Both', 'A: Dock', 'Shark', 'Built', 'One']) expect(html).toMatch(new RegExp(`<strong[^>]*>${bold.replace('?', '\\?')}</strong>`));
    expect(html).toContain('talk-row');
  });
  it('shows long options side by side, without a second label', () => {
    const html = screen(null, { focus: { ...focus, layout: 'side-by-side', body: `**A: Dock**\n${'Easy to replace. '.repeat(15)}\n\n---\n\n**B: Built-in**\n- hose\n- motor` } });
    expect(html).toContain('talk-pair');
    expect(html).not.toMatch(/Option [AB]|\*\*/);
    expect(html).toContain('• hose<br/>• motor');
  });
  it('shows photos and activity only when they were sent', () => {
    const html = screen(null, { focus: { ...focus, images: [image(1)] }, liveActivity: { text: 'Calling Acme', at: '2026-12-28T11:57:00Z' } });
    expect(html).toContain('$1.40');
    expect(html).toContain('Calling Acme');
  });
});

describe('the pulse strip', () => {
  it('pulses for recent activity only', () => {
    const fresh = screen(sparse, { liveActivity: { text: 'Calling Acme', at: '2026-12-28T11:57:00Z' } });
    expect(fresh).toContain('motion-safe:animate-ping');
    expect(fresh).toContain('3 min ago');
    const old = screen(sparse, { liveActivity: { text: 'Calling Acme', at: '2026-12-28T11:40:00Z' } });
    expect(old).toContain('Calling Acme');
    expect(old).not.toContain('animate-ping');
  });
  it('says when Veneer is working, and otherwise when it changed', () => {
    expect(screen(sparse, {}, {}, { working: true })).toContain('Veneer is working on this');
    expect(screen(sparse)).toContain('Live, Updated 2 min ago');
    expect(screen(sparse, {}, {}, { onStage: false })).toMatch(/>Updated 2 min ago</);
  });
});

describe('inline markdown', () => {
  it('renders emphasis, code and web links', () => {
    expect(inline('**bold _it_** `a*b*` ~~no~~')).toBe('<strong class="font-semibold">bold <em>it</em></strong> <code>a*b*</code> <del>no</del>');
    expect(inline('[Quote](https://a.com/q_(1)?x=1 "t")')).toMatch(/<a href="https:\/\/a.com\/q_\(1\)\?x=1" target="_blank" rel="noopener noreferrer"[^>]*>Quote<\/a>/);
    expect(inline('see https://www.a.com/very/long.')).toMatch(/href="https:\/\/www.a.com\/very\/long"[^>]*>a.com<\/a>\.$/);
  });
  it('leaves arithmetic, file names and escapes alone', () => {
    for (const text of ['2 * 3 * 4', 'out_of_stock_now', '$4 to $5', 'a [b] (c)']) expect(inline(text)).toBe(text);
    expect(inline('5\\*')).toBe('5*');
    expect(inline('one<br>two')).toBe('one<br/>two');
  });
  it('never produces HTML or unsafe links', () => {
    expect(inline('<img src=x onerror=alert(1)>')).toBe('&lt;img src=x onerror=alert(1)&gt;');
    for (const text of ['[x](javascript:alert(1))', '[x](/api/stage)', '[x](#/chat/1)', '![x](https://a.com/b.png)', '[x](data:text/html,1)']) expect(inline(text)).toBe('x');
    expect(renderToStaticMarkup(<OpenDecision text="Pick [A](javascript:x) or **B**" />)).toMatch(/Pick A or <strong/);
  });
});

describe('links in documents', () => {
  it('renders relative links instead of blocking them, and drops script links', () => {
    const html = screen({ ...sparse, documents: [{ name: 'Spec', path: null, image_base: '/api/stage/asset/t?src=', markdown: '[list](list.md) [up](../b/c.md) [bad](javascript:alert(1)) ![d](img/d.png)' }] });
    expect(html).toContain('href="/list.md"');
    expect(html).toContain('href="/b/c.md"');
    expect(html).toContain('src="/api/stage/asset/t?src=img%2Fd.png"');
    expect(html).not.toContain('javascript:');
  });
  it('opens the web, switches documents, and otherwise stays put', () => {
    const open = vi.fn();
    const onDocument = vi.fn();
    const docs = [{ name: 'shortlist', path: '/p/out/shortlist.md', markdown: '', image_base: null }];
    for (const href of ['https://a.com/', 'shortlist.md', '/p/other.md', '#/settings', 'javascript:alert(1)']) followDocumentLink(href, docs, onDocument, open);
    expect(open.mock.calls).toEqual([['https://a.com/']]);
    expect(onDocument.mock.calls).toEqual([[0]]);
  });
});
