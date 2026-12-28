import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { keyedImages } from '@/lib/stage';
import type { StageImage } from '@/lib/stageTypes';
import { cn } from '@/lib/utils';
import { STAGE_SCALE } from './scale';

type Photo = StageImage & { key: string };
const altText = (photo: StageImage) => photo.caption ?? photo.supplier ?? 'Product photo';

/** Supplier sites refuse images asked for from another site, so no referrer is sent. */
function PhotoImage({ photo, eager, className }: { photo: Photo; eager?: boolean; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!photo.src || failed === photo.src) return <p className="px-4 text-center text-base text-balance text-muted-foreground">Photo not available</p>;
  return <img src={photo.src} alt={altText(photo)} referrerPolicy="no-referrer" loading={eager ? 'eager' : 'lazy'} decoding="async" onError={() => setFailed(photo.src)} className={cn('object-contain', className)} />;
}

const ICON_BUTTON = 'flex size-14 max-lg:size-12 shrink-0 cursor-pointer items-center justify-center rounded-full bg-muted outline-none hover:bg-foreground/20 focus-visible:ring-3 focus-visible:ring-ring disabled:opacity-40 disabled:cursor-default';

function Lightbox({ photos, shown, onShow, onClose, onReturnFocus }: { photos: Photo[]; shown: Photo | null; onShow: (key: string) => void; onClose: () => void; onReturnFocus: () => void }) {
  const index = shown ? photos.findIndex((p) => p.key === shown.key) : -1;
  const step = (by: number) => { const next = photos[index + by]; if (next) onShow(next.key); };
  return (
    <Dialog open={shown !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      {shown && (
        <DialogContent showCloseButton={false} style={STAGE_SCALE} className="flex h-full max-h-full w-full max-w-none flex-col gap-6 bg-background p-6 text-foreground sm:max-w-none"
          onCloseAutoFocus={(event) => { event.preventDefault(); onReturnFocus(); }}
          onKeyDown={(event) => { if (event.key === 'ArrowLeft') step(-1); else if (event.key === 'ArrowRight') step(1); }}>
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl bg-white [&>p]:text-neutral-600">
            <PhotoImage key={shown.key} photo={shown} eager className="size-full" />
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-10 gap-y-4">
            <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1">
              <DialogTitle className="text-xl leading-normal font-medium text-pretty">{shown.caption ?? shown.supplier ?? 'Product photo'}</DialogTitle>
              <DialogDescription className="text-xl text-foreground tabular-nums">
                {shown.price && <span className="font-semibold">{shown.price}</span>}
                {shown.price && shown.caption && shown.supplier && ' '}
                {shown.caption && shown.supplier && <span className="text-muted-foreground">{shown.supplier}</span>}
              </DialogDescription>
            </div>
            <div className="flex items-center gap-4">
              <p className="text-base text-muted-foreground tabular-nums">{index + 1} of {photos.length}</p>
              <button type="button" aria-label="Previous photo" disabled={index <= 0} onClick={() => step(-1)} className={ICON_BUTTON}><ChevronLeft className="size-7" /></button>
              <button type="button" aria-label="Next photo" disabled={index >= photos.length - 1} onClick={() => step(1)} className={ICON_BUTTON}><ChevronRight className="size-7" /></button>
              <button type="button" aria-label="Close" onClick={onClose} className={ICON_BUTTON}><X className="size-7" /></button>
            </div>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}

function Tile({ photo, shape, onOpen }: { photo: Photo; shape?: string; onOpen: (key: string, tile: HTMLElement) => void }) {
  const ground = cn('flex aspect-4/3 w-full items-center justify-center overflow-hidden rounded-lg', shape);
  return (
    <li className="flex min-w-0 flex-col gap-2">
      {photo.src
        ? <button type="button" aria-label={`Enlarge ${altText(photo)}`} onClick={(event) => onOpen(photo.key, event.currentTarget)} className={cn(ground, 'cursor-zoom-in bg-white outline-1 -outline-offset-1 outline-black/10 focus-visible:outline-4 focus-visible:-outline-offset-4 focus-visible:outline-ring [&>p]:text-neutral-600')}><PhotoImage photo={photo} className="size-full" /></button>
        : <div className={cn(ground, 'bg-muted')}><PhotoImage photo={photo} /></div>}
      {(photo.price || photo.supplier || photo.caption) && (
        <div className="flex flex-col gap-0.5">
          {photo.price && <p className="text-xl font-semibold tracking-tight tabular-nums">{photo.price}</p>}
          {photo.caption && <p className="text-base text-pretty lg:line-clamp-2">{photo.caption}</p>}
          {photo.supplier && <p className="text-base text-muted-foreground lg:truncate">{photo.supplier}</p>}
        </div>
      )}
    </li>
  );
}

export function PhotoGrid({ images, wide }: { images: StageImage[]; wide: boolean }) {
  const photos = useMemo(() => keyedImages(images), [images]);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const loadable = photos.filter((p) => p.src);
  const shown = loadable.find((p) => p.key === openKey) ?? null;
  // James took this photo away: close, and do not open again if it returns.
  useEffect(() => { if (openKey !== null && !shown) setOpenKey(null); }, [openKey, shown]);
  return (
    <>
      <ul role="list" className={cn('grid gap-6', photos.length === 1 ? 'grid-cols-1' : photos.length === 2 ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-3', wide && photos.length > 3 && 'lg:grid-cols-4')}>
        {photos.map((photo) => <Tile key={photo.key} photo={photo} shape={photos.length === 1 ? 'lg:aspect-auto lg:h-[44vh]' : photos.length > 3 ? 'lg:aspect-3/2' : undefined} onOpen={(key, tile) => { opener.current = tile; setOpenKey(key); }} />)}
      </ul>
      <Lightbox photos={loadable} shown={shown} onShow={setOpenKey} onClose={() => setOpenKey(null)} onReturnFocus={() => opener.current?.focus()} />
    </>
  );
}
