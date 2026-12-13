import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Diff } from '../types.ts';
import { Icon } from './ui.tsx';

export type ViewMode = 'side' | 'slider' | 'highlight';
export type Zoom = 'fit' | '100' | '200';

export interface ViewSettings {
  mode: ViewMode;
  zoom: Zoom;
  opacity: number;
  outlines: boolean;
  /** Show the heatmap over the New image in the side-by-side view. */
  heatmap: boolean;
}

/** Width of an element, kept up to date. */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

function Frame({ d, scale, children }: { d: Diff; scale: number; children: ReactNode }) {
  return (
    <div className={`sw-frame${scale > 1 ? ' pixelated' : ''}`} style={{ width: d.width * scale, height: d.height * scale }}>
      {children}
    </div>
  );
}

/**
 * One screenshot, drawn at its own size. The baseline and the new image can
 * differ in size (a page that grew taller); the frame is the larger of the
 * two, and each image sits at its top left without being stretched to fill it.
 */
function Img({ src, d, scale, style }: { src: string; d: Diff; scale: number; style?: React.CSSProperties }) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  // Until the image loads, assume it fills the width and keep its own aspect ratio.
  const width = Math.round((size?.width ?? d.width) * scale);
  const height = size ? Math.round(size.height * scale) : undefined;
  return (
    <img className="sw-layer" src={src} width={width} height={height} alt="" style={style} draggable={false}
      onLoad={(e) => setSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} />
  );
}

export function ViewerToolbar({ d, view, onChange }: { d: Diff; view: ViewSettings; onChange(v: Partial<ViewSettings>): void }) {
  const both = !!(d.urls.base && d.urls.head);
  const mode = (m: ViewMode, label: string, icon: 'sideBySide' | 'slider' | 'highlight', key: string) => (
    <button aria-pressed={view.mode === m} disabled={!both} title={`${label} (${key})`} onClick={() => onChange({ mode: m })}>
      <Icon name={icon} />{label}
    </button>
  );
  const zoom = (z: Zoom, label: string) => <button aria-pressed={view.zoom === z} onClick={() => onChange({ zoom: z })}>{label}</button>;
  return (
    <div className="sw-toolbar">
      <div className="sw-seg" role="group" aria-label="View">
        {mode('side', 'Side by side', 'sideBySide', '1')}
        {mode('slider', 'Slider', 'slider', '2')}
        {mode('highlight', 'Highlight', 'highlight', '3')}
      </div>
      <div className="sw-seg" role="group" aria-label="Zoom">
        {zoom('fit', 'Fit')}{zoom('100', '100%')}{zoom('200', '200%')}
      </div>
      {both && view.mode === 'side' && d.urls.mask && (
        <>
          <div className="spacer" />
          <button className="sw-toggle" aria-pressed={view.heatmap} title="Show where the New image changed (H)" onClick={() => onChange({ heatmap: !view.heatmap })}>
            <Icon name="heatmap" />Heatmap
          </button>
          {view.heatmap && (
            <label>Strength
              <input className="sw-range" type="range" min={0} max={100} value={view.opacity} onChange={(e) => onChange({ opacity: +e.target.value })} aria-label="Heatmap strength" />
            </label>
          )}
        </>
      )}
      {both && view.mode === 'highlight' && d.urls.mask && (
        <>
          <div className="spacer" />
          <label>Highlight
            <input className="sw-range" type="range" min={0} max={100} value={view.opacity} onChange={(e) => onChange({ opacity: +e.target.value })} aria-label="Highlight opacity" />
          </label>
          <label>
            <input className="sw-check" type="checkbox" checked={view.outlines} onChange={(e) => onChange({ outlines: e.target.checked })} />
            Outline {d.regions.length} {d.regions.length === 1 ? 'change' : 'changes'}
          </label>
        </>
      )}
    </div>
  );
}

export function Viewer({ d, view, onZoom }: { d: Diff; view: ViewSettings; onZoom(z: Zoom): void }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [slider, setSlider] = useState(50);
  // Builds made before heatmaps existed have none: then show the red mask instead.
  const [heatmapFailed, setHeatmapFailed] = useState(false);
  const [scrollTo, setScrollTo] = useState<{ x: number; y: number } | null>(null);
  const both = !!(d.urls.base && d.urls.head);
  const mode: ViewMode = both ? view.mode : 'side';
  const columns = both && mode === 'side' ? 2 : 1;
  const fit = width ? Math.min(1, (width - 48 - (columns - 1) * 24) / columns / d.width) : 1;
  const scale = view.zoom === '100' ? 1 : view.zoom === '200' ? 2 : Math.max(0.05, fit);

  useEffect(() => {
    if (scrollTo && ref.current) {
      ref.current.scrollTo({ left: Math.max(0, scrollTo.x * scale - 48), top: Math.max(0, scrollTo.y * scale - 48), behavior: 'smooth' });
      setScrollTo(null);
    }
  }, [scrollTo, scale, ref]);

  let content: ReactNode;
  if (!both) {
    const src = (d.urls.head ?? d.urls.base)!;
    content = (
      <div className="sw-shot">
        <div className="label">{d.kind === 'new' ? 'New story · no baseline yet' : 'Removed story · baseline only'}</div>
        <Frame d={d} scale={scale}><Img src={src} d={d} scale={scale} /></Frame>
      </div>
    );
  } else if (mode === 'side') {
    const heat = view.heatmap && (heatmapFailed ? d.urls.mask : d.urls.heatmap ?? d.urls.mask);
    content = (
      <div className="sw-pair">
        <div className="sw-shot"><div className="label">Baseline</div><Frame d={d} scale={scale}><Img src={d.urls.base!} d={d} scale={scale} /></Frame></div>
        <div className="sw-shot">
          <div className="label">New{heat && <span className="sw-heat-legend" aria-hidden="true"><span>few</span><span className="bar" /><span>many changes</span></span>}</div>
          <Frame d={d} scale={scale}>
            <Img src={d.urls.head!} d={d} scale={scale} />
            {heat && (
              <img className="sw-layer sw-heat" src={heat} width={Math.round(d.width * scale)} height={Math.round(d.height * scale)} alt="Heatmap of changed areas"
                style={{ opacity: view.opacity / 100 }} draggable={false} onError={() => setHeatmapFailed(true)} />
            )}
          </Frame>
        </div>
      </div>
    );
  } else if (mode === 'slider') {
    content = (
      <div className="sw-shot">
        <div className="label">Baseline <span className="sw-muted">◂ drag ▸</span> New</div>
        <input className="sw-range sw-slider-range" type="range" min={0} max={100} value={slider} style={{ width: d.width * scale }}
          onChange={(e) => setSlider(+e.target.value)} aria-label="Wipe between baseline and new" />
        <Frame d={d} scale={scale}>
          <Img src={d.urls.base!} d={d} scale={scale} />
          <Img src={d.urls.head!} d={d} scale={scale} style={{ clipPath: `inset(0 0 0 ${slider}%)` }} />
          <div className="sw-handle" style={{ left: `${slider}%` }} />
        </Frame>
      </div>
    );
  } else {
    content = (
      <div className="sw-shot">
        <div className="label">New · changed pixels in red</div>
        <Frame d={d} scale={scale}>
          <Img src={d.urls.head!} d={d} scale={scale} />
          {d.urls.mask && <Img src={d.urls.mask} d={d} scale={scale} style={{ opacity: view.opacity / 100 }} />}
          {view.outlines && d.regions.map((r, i) => (
            <button key={i} className="sw-region" title={`Changed area ${r.width}×${r.height}`} aria-label={`Zoom to changed area ${i + 1}`}
              style={{ left: r.x * scale, top: r.y * scale, width: r.width * scale, height: r.height * scale }}
              onClick={() => { onZoom('200'); setScrollTo({ x: r.x, y: r.y }); }} />
          ))}
        </Frame>
      </div>
    );
  }
  return <div className="sw-canvas" ref={ref}>{content}</div>;
}
