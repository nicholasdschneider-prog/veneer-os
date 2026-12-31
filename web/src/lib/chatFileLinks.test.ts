import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError, type SessionFile } from './api';
import { fileLinkError, replaceableTarget, sessionFileForPath } from './chatFileLinks';
import { codePathLink } from './localFileLinks';
import { projectFileLinkIntent } from './projectFileLinks';

const hadWindow = 'window' in globalThis;
beforeAll(() => {
  if (!hadWindow) (globalThis as { window?: unknown }).window = { location: { origin: 'http://localhost:5173' } };
});
afterAll(() => {
  if (!hadWindow) delete (globalThis as { window?: unknown }).window;
});

const moved: SessionFile = { name: 'a.pdf', path: '/Volumes/Data/out/a.pdf', aliases: ['/Users/sam/out/a.pdf'], size: 1, mtime: 1, source: 'bash' };

describe('chat file links', () => {
  it('finds a chat file by either of its paths', () => {
    expect(sessionFileForPath('/Volumes/Data/out/a.pdf', [moved])).toBe(moved);
    expect(sessionFileForPath('/Users/sam/out/a.pdf', [moved])).toBe(moved);
    expect(sessionFileForPath('/Users/sam/out/b.pdf', [moved])).toBeUndefined();
  });

  it('replaces only plain local file links', () => {
    for (const href of ['/Users/sam/out/a.pdf', '/Volumes/Data/My%20Files/a.pdf']) expect(replaceableTarget(href)).toBe(href);
    for (const href of [null, '/Users/sam/app.ts:12', '/Users/sam/app.ts#L4', '/api/generated-files/x/download/a.pdf', '#/chat/1', 'https://example.com/Users/a.pdf', 'out/a.pdf']) {
      expect(replaceableTarget(href)).toBeNull();
    }
  });

  it('treats paths on another disk as local files', () => {
    expect(codePathLink('/Volumes/Data/out/a.pdf')?.href).toBe('/Volumes/Data/out/a.pdf');
    expect(projectFileLinkIntent('/Volumes/Data/out/a')?.explicit).toBe(true);
  });

  it('never shows a member the administrator refusal', () => {
    expect(fileLinkError(new ApiError('Administrator access required', 403, null))).toBe("That file isn't available from this chat.");
    expect(fileLinkError(new ApiError('File not found in this project', 404, null))).toBe("Couldn't open that file: File not found in this project");
  });
});
