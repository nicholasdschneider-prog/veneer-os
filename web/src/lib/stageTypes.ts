/** Mirrors the view types in server/src/stage/contract.ts. */

export interface StageImage {
  /** As James or the document gave it: an https URL, or a path in the project's out folder. */
  url: string;
  /** What the browser loads: the https URL, or /api/stage/asset/... ; null when the file is missing or not allowed. */
  src: string | null;
  caption: string | null;
  supplier: string | null;
  price: string | null;
}
export interface StageTable { columns: string[]; rows: string[][] }
export interface StageDocument {
  /** Tab label, e.g. "Spec" or "factory-shortlist". */
  name: string;
  /** Absolute path of the file it came from; null for spec_markdown James sent. */
  path: string | null;
  markdown: string;
  /** Prefix for images inside the markdown: append encodeURIComponent(src). Null when the thread has no project folder. */
  image_base: string | null;
}
export interface StageBrief {
  thread_id: string;
  title: string;
  workspace: string | null;
  folder: string | null;
  status: string | null;
  open_decision: string | null;
  images: StageImage[];
  table: StageTable | null;
  /** Inline markdown, one catch or open question each. */
  catches: string[];
  documents: StageDocument[];
  auto_load_from_thread: boolean;
  updated_at: string;
}
export type StageLayout = 'auto' | 'bullets' | 'side-by-side' | 'image' | 'quote' | 'table';
/** A focused card: only what James sent for it, nothing from the thread. */
export interface StageFocus {
  thread_id: string;
  title: string | null;
  /** Where this card is in a series, e.g. "2 of 6". */
  section_label: string | null;
  status: string | null;
  open_decision: string | null;
  layout?: StageLayout;
  table?: StageTable | null;
  /** Presentation markdown, including normalized HTML. */
  body: string | null;
  images: StageImage[];
  updated_at: string;
}
export interface StageView {
  ok: true;
  /** Rises on every change. */
  revision: number;
  updated_at: string | null;
  live_activity: { text: string; at: string } | null;
  /** Always null on the stage. Full research has a separate endpoint. */
  brief: null;
  /** Set while a focused card is up: it is then everything the page gets. */
  focus: StageFocus | null;
}
export interface BriefView { ok: true; brief: StageBrief }

/** WebSocket frame on /ws, sent to the owner's sockets only. It carries no content; the page reads GET /api/stage again. */
export interface StageFrame { kind: 'stage_updated'; revision: number; thread_id: string | null }
