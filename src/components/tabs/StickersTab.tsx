import { useRef } from 'react';
import { ImagePlus, CircleSlash } from 'lucide-react';
import { defaultTransform, MOTIF_DEFAULTS, uid, type Action } from '../../../engine';
import { pipTransform, splitTransform, type PipCorner, type SplitDirection } from '../../features/compositionPresets';
import { useStore } from '../../state/store';
import { useUI } from '../../state/ui';
import { commit, Section, Hint } from './shared';
import { FALCONCUT_MIME } from '../MediaTab';

const EMOJIS = [
  '😀','😂','🥲','😍','😎','🤯','🥳','😴','🤔','🫠','😤','😱',
  '👍','👏','🙌','💪','🤝','✌️','🫶','🙏','👀','🧠','🔥','✨',
  '❤️','💔','⭐','💡','🚀','🎯','📈','💰','🎁','⚡','🌙','☀️',
  '🍕','☕','🍿','🎮','🎧','📱','💻','🏆','📌','🔗','❌','✅',
];

export function StickersTab() {
  const inputRef = useRef<HTMLInputElement>(null);
  const ui = useUI();

  const addEmoji = (emoji: string) => {
    const p = useStore.getState().project;
    const actions = [];
    if (!p.tracks.some((t) => t.kind === 'text')) actions.push({ type: 'add_track' as const, track: { kind: 'text' as const } });
    actions.push({
      type: 'add_text' as const,
      start: useStore.getState().playhead,
      duration: 2,
      text: emoji,
      role: 'title' as const,
      preset: 'word-pop' as const,
      style: { fontSize: 0.12 },
    });
    commit(actions, `Add emoji ${emoji}`);
  };

  /** Native shape overlay: a real motif clip on the text track, editable in
   *  the Inspector, keyframeable, and rendered identically in export. */
  const addShape = (shape: string, label: string) => {
    const p = useStore.getState().project;
    const actions = [];
    let tid = p.tracks.find((t) => t.kind === 'text' && !t.locked)?.id;
    if (!tid) { tid = p.tracks.find((t) => t.kind === 'text')?.id; }
    if (!tid) { actions.push({ type: 'add_track' as const, track: { kind: 'text' as const, name: 'Overlays' } }); tid = undefined; }
    const params = { ...MOTIF_DEFAULTS.shape, shape };
    actions.push({
      type: 'add_motif' as const,
      trackId: tid,
      start: useStore.getState().playhead,
      duration: 3,
      motif: { type: 'shape' as const, params },
    });
    commit(actions, `Add ${label} overlay`);
    ui.toast(`${label} overlay added at the playhead — edit fill, size and outline in Inspect.`, 'success');
  };

  /** composition helpers: both presets are ordinary undoable clip edits. */
  const sourceClip = () => {
    const s = useStore.getState();
    const selected = s.project.clips.find((c) => s.selection.includes(c.id));
    const c = selected?.kind === 'media' ? selected : s.project.clips.find((x) => x.kind === 'media');
    if (!c || !c.mediaId) { ui.toast('Select a media clip on the timeline first.', 'info'); return undefined; }
    return c;
  };

  const newVideoTrack = (): { id: string; action: Action } => {
    const id = uid('trk');
    return { id, action: { type: 'add_track', track: { id, kind: 'video', name: 'Overlay' }, index: 0 } };
  };

  const addPip = (corner: PipCorner, label: string) => {
    const c = sourceClip();
    if (!c) return;
    const p = useStore.getState().project;
    const track = newVideoTrack();
    const id = uid('clip');
    const actions: Action[] = [
      track.action,
      {
        type: 'add_clip',
        clip: {
          id, trackId: track.id, mediaId: c.mediaId!, start: c.start,
          duration: c.duration, inPoint: c.inPoint, speed: c.speed,
          fit: 'cover', volume: 0,
          transform: pipTransform(p.settings.width, p.settings.height, corner),
          name: `PIP · ${label}`,
        },
      },
    ];
    commit(actions, `Add ${label} picture-in-picture`);
    useStore.getState().select([id]);
  };

  const addSplit = (direction: SplitDirection, label: string) => {
    const c = sourceClip();
    if (!c) return;
    const p = useStore.getState().project;
    const a = splitTransform(p.settings.width, p.settings.height, direction, 0);
    const b = splitTransform(p.settings.width, p.settings.height, direction, 1);
    const track = newVideoTrack();
    const id = uid('clip');
    const actions: Action[] = [
      { type: 'set_transform', clipId: c.id, patch: a.transform },
      { type: 'set_clip_props', clipId: c.id, patch: { fit: a.fit } },
      track.action,
      {
        type: 'add_clip',
        clip: {
          id, trackId: track.id, mediaId: c.mediaId!, start: c.start,
          duration: c.duration, inPoint: c.inPoint, speed: c.speed,
          fit: b.fit, transform: b.transform, volume: 0,
          name: `Split · ${label}`,
        },
      },
    ];
    commit(actions, `Split screen ${label}`);
    useStore.getState().select([id]);
  };

  const importImage = async (files: File[]) => {
    if (!files.length) return;
    const before = new Set(useStore.getState().project.media.map((m) => m.id));
    try {
      await useStore.getState().importFiles(files, { addToTimeline: false });
      const p = useStore.getState().project;
      const fresh = p.media.find((m) => !before.has(m.id) && (m.type === 'image'));
      if (!fresh) { ui.toast('Import did not produce an image asset', 'error'); return; }
      const track = p.tracks.find((t) => t.kind === 'video');
      if (!track) { ui.toast('No video track', 'error'); return; }
      commit([{
        type: 'add_clip',
        clip: {
          trackId: track.id, mediaId: fresh.id, start: useStore.getState().playhead,
          duration: Math.max(1, fresh.duration || 3), inPoint: 0,
          transform: { ...defaultTransform(), scale: 0.35 },
        },
      }], `Add sticker ${fresh.name}`);
      ui.toast(`${fresh.name} added as sticker (35% scale)`, 'success');
    } catch (e) {
      ui.toast(`Import failed: ${(e as Error).message}`, 'error');
    }
  };

  return (
    <div>
      <Section title="Emoji stickers">
        <div className="grid grid-cols-5 sm:grid-cols-8 gap-1">
          {EMOJIS.map((e) => (
            <button key={e} draggable
              onDragStart={(ev) => {
                ev.dataTransfer.setData(FALCONCUT_MIME, JSON.stringify({ kind: 'sticker', value: e }));
                ev.dataTransfer.effectAllowed = 'copy';
              }}
              className="aspect-square flex items-center justify-center rounded-md text-lg cursor-grab active:cursor-grabbing hover:bg-ink-750 border border-transparent hover:border-line transition-colors select-none"
              onClick={() => addEmoji(e)} title={`Add ${e} at playhead — or drag to the timeline`}>{e}</button>
          ))}
        </div>
        <p className="text-[11px] text-paper-faint">Adds a large emoji text clip (word-pop preset) at the playhead, or drop onto the timeline.</p>
      </Section>

      <Section title="Shape overlays">
        <div className="grid grid-cols-3 gap-1.5">
          {([
            ['rect', 'Rectangle'], ['ellipse', 'Ellipse'], ['triangle', 'Triangle'],
            ['line', 'Line'], ['arrow', 'Arrow'],
          ] as const).map(([shape, label]) => (
            <button key={shape} className="btn-solid justify-center px-1 py-1.5 text-[11px]"
              onClick={() => addShape(shape, label)} title={`Add a ${label.toLowerCase()} overlay at the playhead`}>
              {label}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-paper-faint">Vector overlays stay sharp at any export size. Select the new clip to change fill, outline, size, position and animation.</p>
      </Section>

      <Section title="Composition presets">
        <div className="grid grid-cols-4 gap-1.5">
          {([
            ['tl', 'Top left', 'TL'], ['tr', 'Top right', 'TR'],
            ['bl', 'Bottom left', 'BL'], ['br', 'Bottom right', 'BR'],
          ] as const).map(([corner, label, short]) => (
            <button key={corner} className="btn-solid justify-center px-1 py-1.5 text-[10px] leading-tight"
              onClick={() => addPip(corner, label)} title={`Add the selected clip again as a ${label.toLowerCase()} picture-in-picture`}>
              PIP {short}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <button className="btn-solid justify-center px-1 py-1.5 text-[11px]"
            onClick={() => addSplit('lr', 'left / right')} title="Turn the selected clip into a left / right split screen">Split L / R</button>
          <button className="btn-solid justify-center px-1 py-1.5 text-[11px]"
            onClick={() => addSplit('tb', 'top / bottom')} title="Turn the selected clip into a top / bottom split screen">Split T / B</button>
        </div>
        <p className="text-[11px] text-paper-faint">Each preset creates normal clips and tracks — reposition or trim them freely, and undo restores everything.</p>
      </Section>

      <Section title="Image stickers">
        <input ref={inputRef} type="file" accept="image/png,image/gif" className="hidden"
          onChange={(e) => { void importImage(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        <button className="btn-signal w-full" onClick={() => inputRef.current?.click()}><ImagePlus size={14} /> Import PNG / GIF</button>
        <p className="text-[11px] text-paper-faint">Added on the video track at the playhead at 35% scale. Animated GIF plays as static image (Partial).</p>
      </Section>

      <Section title="Lottie">
        <div className="flex items-center gap-2 text-[11px] text-paper-faint px-2 py-1.5 rounded-md border border-line bg-ink-850">
          <CircleSlash size={13} className="shrink-0" />
          <span>Not available in browser yet.</span>
        </div>
      </Section>
    </div>
  );
}
