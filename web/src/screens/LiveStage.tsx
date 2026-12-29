import { createPortal } from 'react-dom';
import type { StageState } from '@/lib/stage';
import { useTvTheme, useWakeLock } from './callHud/tvScreen';
import { BriefView, PulseStrip } from './liveStage/BriefView';
import { FocusView } from './liveStage/FocusView';
import { STAGE_SCALE } from './liveStage/scale';
import { useFullscreen } from './liveStage/useFullscreen';
import { useShownReport } from './liveStage/useShownReport';
import { useStage, useStageNow, useThreadWorking } from './liveStage/useStage';

function Message({ title, detail }: { title: string; detail: string }) {
  return (
    <div role="status" className="flex min-h-0 flex-1 flex-col justify-center gap-4 px-6 lg:px-28">
      <p className="text-4xl font-semibold tracking-tight text-balance">{title}</p>
      <p className="max-w-[60ch] text-xl text-pretty text-muted-foreground">{detail}</p>
    </div>
  );
}

export function StageScreen({ stage, onStage, working, nowMs, onPage }: { stage: StageState; onStage: boolean; working: boolean; nowMs: number; onPage?: (page: number, pages: number) => void }) {
  const { status, content, reconnecting } = stage;
  if (status === 'loading') return null;
  if (status === 'forbidden') return <Message title="Only for the owner" detail="Sign in with the owner’s login to see this page." />;
  if (status === 'missing') return <Message title="Project not found" detail="It may have been deleted, or the link is wrong." />;
  if (content?.focus) return <FocusView key={content.revision} focus={content.focus} activity={content.liveActivity} reconnecting={reconnecting} onPage={onPage} />;
  if (!content?.brief) {
    if (!onStage) return <Message title="Opening the project" detail="This screen keeps trying. The project appears by itself." />;
    return <Message title="Nothing on the stage" detail={`James puts a project up here. It appears by itself.${reconnecting ? ' Reconnecting.' : ''}`} />;
  }
  const { brief, liveActivity, updatedAt } = content;
  return <BriefView key={brief.thread_id} brief={brief} strip={<PulseStrip activity={liveActivity} working={working} updatedAt={updatedAt} following={onStage} reconnecting={reconnecting} nowMs={nowMs} />} />;
}

/** #/stage and #/brief/<thread_id>: a read-only page left open while James talks Nick through a project. */
export function LiveStage({ threadId }: { threadId: string | null }) {
  useTvTheme();
  useWakeLock();
  useFullscreen(threadId === null);
  const stage = useStage(threadId);
  const working = useThreadWorking(stage.content?.brief?.thread_id ?? null);
  const now = useStageNow(stage.offsetMs);
  const onPage = useShownReport(threadId === null && stage.content?.focus ? stage.content.revision : null);
  // On the body, above the app's floating question button.
  return createPortal(
    <div style={STAGE_SCALE} className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-background text-foreground">
      <StageScreen stage={stage} onStage={threadId === null} working={working} nowMs={now} onPage={onPage} />
    </div>,
    document.body,
  );
}
