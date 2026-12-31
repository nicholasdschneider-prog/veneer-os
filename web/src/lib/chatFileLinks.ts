import { useEffect, useRef, type RefObject } from 'react';
import { api, ApiError, type ChatFileLink, type SessionFile } from './api';
import { artifactPathKey, localPathForHref } from './artifacts';

const LOCATION_RE = /(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)$/i;
const BATCH = 100;
const FIRST_LOOK_MS = 300;
/** A finished turn's files are registered moments after the turn ends. */
const SECOND_LOOK_MS = 6_000;

/** The chat file a local path names, including through a folder that moved. */
export function sessionFileForPath(localPath: string, files: readonly SessionFile[]): SessionFile | undefined {
  const key = artifactPathKey(localPath);
  return files.find((file) => [file.path, ...(file.aliases ?? [])].some((known) => artifactPathKey(known) === key));
}

/** The written target when it is a plain local file link. Links to one line of
 * a source file stay as written; the download would lose the position. */
export function replaceableTarget(href: string | null): string | null {
  if (!href || LOCATION_RE.test(href) || !localPathForHref(href)) return null;
  return href;
}

/** Members cannot use the project file browser, so its refusal says nothing useful. */
export function fileLinkError(err: unknown): string {
  if (err instanceof ApiError && err.status === 403 && err.message === 'Administrator access required') {
    return "That file isn't available from this chat.";
  }
  return `Couldn't open that file: ${(err as Error).message}`;
}

/**
 * Point file links in finished messages at their registered files. Works on
 * the rendered links because completed rows are static HTML outside React.
 * Links with no registered file are left alone; a click still resolves them.
 */
export function useChatFileLinks({
  rootRef,
  conversationId,
  enabled,
  revision,
}: {
  rootRef: RefObject<HTMLElement | null>;
  conversationId: string;
  enabled: boolean;
  /** Look again whenever one of these changes. */
  revision: readonly [unknown, unknown, unknown];
}): void {
  const cache = useRef<{ chat: string; links: Map<string, ChatFileLink> }>({ chat: '', links: new Map() });
  useEffect(() => {
    if (!enabled) return;
    if (cache.current.chat !== conversationId) cache.current = { chat: conversationId, links: new Map() };
    const { links } = cache.current;
    let stopped = false;
    let timer = 0;

    const apply = (): string[] => {
      const missing = new Set<string>();
      for (const anchor of rootRef.current?.querySelectorAll<HTMLAnchorElement>('.vp-markdown a[href]') ?? []) {
        const target = replaceableTarget(anchor.getAttribute('href'));
        if (!target) continue;
        const link = links.get(target);
        if (!link) missing.add(target);
        else if (link.replaceLink) {
          anchor.dataset.writtenPath = target;
          anchor.setAttribute('href', api.generatedFileDownloadUrl(link.id, { name: link.name }));
        }
      }
      return [...missing];
    };
    const look = async (again: boolean) => {
      const missing = apply();
      for (let i = 0; i < missing.length && !stopped; i += BATCH) {
        const result = await api.conversationFileLinks(conversationId, missing.slice(i, i + BATCH)).catch(() => null);
        if (!result) return;
        for (const [target, link] of Object.entries(result.links)) if (link) links.set(target, link);
      }
      if (stopped || !missing.length) return;
      if (apply().length && again) timer = window.setTimeout(() => void look(false), SECOND_LOOK_MS);
    };
    timer = window.setTimeout(() => void look(true), FIRST_LOOK_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [conversationId, enabled, rootRef, ...revision]);
}
