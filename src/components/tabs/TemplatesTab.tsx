import { useMemo, useState } from 'react';
import {
  ArrowRight, Bookmark, Images, Loader2, Mic, Music2, Plane, Play, Save, Search,
  ShoppingBag, Smartphone, Sparkles, Trash2, X, Youtube, type LucideIcon,
} from 'lucide-react';
import { useStore } from '../../state/store';
import { useUI } from '../../state/ui';
import { Section, Hint } from './shared';
import {
  BUILTIN_TEMPLATES, addSavedTemplate, buildTemplateActions, captureSelection,
  loadSavedTemplateData, removeSavedTemplate, toTemplate,
  type SavedTemplateData, type Template, type TemplateCategory,
} from '../../../tools/templateTools';

const CATEGORIES: ('All' | TemplateCategory)[] = [
  'All', 'Social', 'YouTube', 'Product', 'Slideshow', 'Podcast', 'Travel', 'Music', 'Saved',
];

/** Category identity is carried by an icon + a restrained gradient tint. The
 *  poster is pure CSS, so the library stays instant and offline. */
const CATEGORY_META: Record<TemplateCategory, { icon: LucideIcon; tint: string; ink: string }> = {
  Social: { icon: Smartphone, tint: 'from-signal/35 via-signal/10 to-transparent', ink: 'text-signal' },
  YouTube: { icon: Youtube, tint: 'from-heat/30 via-heat/10 to-transparent', ink: 'text-heat' },
  Product: { icon: ShoppingBag, tint: 'from-heat-amber/30 via-heat-amber/10 to-transparent', ink: 'text-heat-amber' },
  Slideshow: { icon: Images, tint: 'from-mind/30 via-mind/10 to-transparent', ink: 'text-mind' },
  Podcast: { icon: Mic, tint: 'from-pulse/30 via-pulse/10 to-transparent', ink: 'text-pulse' },
  Travel: { icon: Plane, tint: 'from-heat-green/25 via-heat-green/10 to-transparent', ink: 'text-heat-green' },
  Music: { icon: Music2, tint: 'from-mind-dim/30 via-pulse/10 to-transparent', ink: 'text-mind' },
  Saved: { icon: Bookmark, tint: 'from-paper/20 via-paper/5 to-transparent', ink: 'text-paper-dim' },
};

/** Small abstract frame that hints at the template's canvas shape. */
function AspectFrame({ aspect }: { aspect: Template['aspect'] }) {
  const size = aspect === '9:16'
    ? 'h-[42px] w-[24px]'
    : aspect === '1:1'
      ? 'h-[32px] w-[32px]'
      : aspect === '4:5'
        ? 'h-[38px] w-[30px]'
        : 'h-[26px] w-[46px]';
  return (
    <span className={`relative block ${size} rounded-[3px] border border-white/25 bg-black/25 shadow-[0_2px_10px_rgba(0,0,0,0.35)]`}>
      <span className="absolute inset-x-1 top-1 h-px bg-white/25" />
      <span className="absolute inset-x-1 bottom-1 h-px bg-white/15" />
    </span>
  );
}

function TemplateCard({ t, busy, onApply, onRemove }: {
  t: Template;
  busy: boolean;
  onApply: () => void;
  onRemove?: () => void;
}) {
  const meta = CATEGORY_META[t.category];
  const Icon = meta.icon;
  const saved = t.source === 'saved';
  return (
    <div className={`group relative overflow-hidden rounded-xl border bg-ink-850 transition-all duration-150 ${
      saved
        ? 'border-dashed border-line-bright hover:border-paper/40'
        : 'border-line hover:border-signal/50 hover:bg-ink-800 hover:shadow-[0_6px_20px_rgba(0,0,0,0.28)]'
    }`}>
      <button
        className="block w-full text-left disabled:opacity-60"
        disabled={busy}
        onClick={onApply}
        title={t.description}
        aria-label={`Apply ${t.name} template`}
      >
        <div className={`relative h-[64px] overflow-hidden border-b border-line bg-gradient-to-br ${meta.tint}`}>
          <div className="absolute inset-0 opacity-[0.18]"
            style={{ backgroundImage: 'linear-gradient(#fff 1px, transparent 1px), linear-gradient(90deg, #fff 1px, transparent 1px)', backgroundSize: '14px 14px' }} />
          <div className="absolute inset-0 flex items-center justify-center">
            <AspectFrame aspect={t.aspect} />
          </div>
          <span className={`absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded-md bg-black/35 px-1.5 py-0.5 text-[9px] font-medium text-white/85 backdrop-blur-sm`}>
            <Icon size={10} className={meta.ink} /> {t.category}
          </span>
          <span className="absolute right-1.5 top-1.5 rounded-md bg-black/40 px-1.5 py-0.5 text-[9px] font-mono text-white/80 backdrop-blur-sm">
            {t.aspect}
          </span>
          <span className="absolute inset-0 flex items-center justify-center bg-ink-950/45 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
            {busy
              ? <Loader2 size={18} className="animate-spin text-white" />
              : <span className="inline-flex items-center gap-1 rounded-full bg-white/95 px-2.5 py-1 text-[10px] font-semibold text-ink-950 shadow">
                  <Play size={10} className="fill-ink-950" /> Apply
                </span>}
          </span>
        </div>

        <div className="p-2">
          <div className="flex items-center gap-1">
            <span className="truncate text-[12px] font-semibold text-paper">{t.name}</span>
          </div>
          <p className="mt-0.5 line-clamp-2 min-h-[26px] text-[10px] leading-[1.35] text-paper-faint">{t.description}</p>
          <div className="mt-1.5 flex items-center justify-between">
            <span className="inline-flex items-center gap-1 text-[9px] text-paper-faint">
              <Sparkles size={9} className="text-mind" /> 1 undo step
            </span>
            <ArrowRight size={11} className="text-paper-faint transition-transform group-hover:translate-x-0.5 group-hover:text-signal" />
          </div>
        </div>
      </button>

      {saved && onRemove && (
        <button
          className="absolute right-1 top-1 rounded-md bg-black/45 p-1 text-white/70 opacity-0 transition-opacity hover:bg-heat/80 hover:text-white group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
          onClick={onRemove}
          title="Delete this saved recipe"
          aria-label={`Delete ${t.name}`}
        >
          <Trash2 size={11} />
        </button>
      )}
    </div>
  );
}

export function TemplatesTab() {
  const project = useStore((s) => s.project);
  const selection = useStore((s) => s.selection);
  const ui = useUI();
  const [category, setCategory] = useState<'All' | TemplateCategory>('All');
  const [query, setQuery] = useState('');
  const [saved, setSaved] = useState<SavedTemplateData[]>(() => loadSavedTemplateData());
  const [busy, setBusy] = useState<string | null>(null);
  const [showSave, setShowSave] = useState(false);
  const [draftName, setDraftName] = useState('');

  const templates = useMemo<Template[]>(
    () => [...BUILTIN_TEMPLATES, ...saved.map(toTemplate)],
    [saved],
  );

  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of templates) map.set(t.category, (map.get(t.category) ?? 0) + 1);
    return map;
  }, [templates]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return templates.filter((t) => {
      if (category !== 'All' && t.category !== category) return false;
      if (!q) return true;
      return `${t.name} ${t.description} ${t.category} ${t.aspect}`.toLowerCase().includes(q);
    });
  }, [templates, category, query]);

  /** Every card resolves to real actions through the same runTool() path that
   * applyTool() uses, then commits them as ONE undo step. */
  const apply = async (t: Template) => {
    if (t.source === 'saved' && !selection.length) {
      ui.toast('Select the clips to apply this saved recipe to.', 'info');
      return;
    }
    setBusy(t.id);
    try {
      const result = await buildTemplateActions(project, t, t.source === 'saved' ? selection : undefined);
      if (!result.actions.length) {
        ui.toast(result.summary, 'info');
        return;
      }
      const ok = useStore.getState().commit(result.actions, `Template: ${t.name}`, 'human');
      if (!ok) throw new Error('The edit could not be committed (a clip may be locked).');
      const note = result.warnings.length ? ` Note: ${result.warnings[0]}` : '';
      ui.toast(`${t.name} applied — ${result.actions.length} action(s), one undo step.${note}`, 'success');
    } catch (e) {
      ui.toast(`Template failed: ${(e as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const saveSelection = () => {
    if (!selection.length) {
      ui.toast('Select clips on the timeline first — recipes save editing, not media.', 'info');
      return;
    }
    const data = captureSelection(project, selection, draftName);
    if (!data) {
      ui.toast('Those clips are no longer in the project.', 'error');
      return;
    }
    setSaved(addSavedTemplate(data));
    setDraftName('');
    setShowSave(false);
    setCategory('Saved');
    ui.toast(`Saved "${data.name}" — ${data.clipRecipes.length} clip recipe(s), no media stored.`, 'success');
  };

  const remove = (id: string) => {
    setSaved(removeSavedTemplate(id));
    ui.toast('Saved template removed.', 'info');
  };

  return (
    <div>
      <Section title="Templates" action={
        <button
          className="inline-flex items-center gap-1 rounded-md border border-line bg-ink-850 px-1.5 py-1 text-[10px] text-paper-dim transition-colors hover:border-signal/40 hover:text-paper"
          onClick={() => setShowSave((v) => !v)}
          title="Save the selected clips' editing recipe"
        >
          <Save size={11} className="text-signal" /> Save selection
        </button>
      }>
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-paper-faint" />
            <input
              className="field py-1 pl-7 pr-6 text-xs"
              placeholder="Search templates"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search templates"
            />
            {query && (
              <button className="absolute right-1.5 top-1/2 -translate-y-1/2 text-paper-faint hover:text-paper"
                onClick={() => setQuery('')} aria-label="Clear template search">
                <X size={11} />
              </button>
            )}
          </div>
          <span className="shrink-0 rounded-md border border-line bg-ink-850 px-1.5 py-1 text-[9px] font-mono text-paper-faint">
            {visible.length}/{templates.length}
          </span>
        </div>

        {showSave && (
          <div className="flex gap-1">
            <input
              className="field min-w-0 flex-1 py-1 text-xs"
              placeholder="Recipe name"
              value={draftName}
              autoFocus
              onChange={(e) => setDraftName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') saveSelection(); }}
            />
            <button
              className="rounded-md border border-signal/40 bg-ink-800 px-2 text-[10px] text-paper transition-colors hover:bg-ink-700"
              onClick={saveSelection}
            >
              Save
            </button>
          </div>
        )}

        <div className="cf-chip-rail -mx-0.5 px-0.5">
          {CATEGORIES.map((c) => {
            const count = c === 'All' ? templates.length : counts.get(c) ?? 0;
            const active = category === c;
            return (
              <button
                key={c}
                className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                  active
                    ? 'border-signal/60 bg-signal/15 text-paper'
                    : 'border-line bg-ink-850 text-paper-faint hover:border-signal/30 hover:text-paper'
                }`}
                onClick={() => setCategory(c)}
              >
                {c}
                <span className={`ml-1 font-mono text-[9px] ${active ? 'text-signal' : 'text-paper-faint/70'}`}>{count}</span>
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          {visible.map((t) => (
            <TemplateCard
              key={t.id}
              t={t}
              busy={busy === t.id}
              onApply={() => void apply(t)}
              onRemove={t.source === 'saved' ? () => remove(t.id) : undefined}
            />
          ))}
        </div>

        {visible.length === 0 && (
          <div className="rounded-lg border border-dashed border-line px-3 py-6 text-center">
            <Search size={18} className="mx-auto mb-2 text-paper-faint" />
            <p className="text-[11px] font-medium text-paper-dim">No templates match</p>
            <p className="mt-0.5 text-[10px] text-paper-faint">Try another category or clear the search.</p>
            <button
              className="mt-2 text-[10px] text-signal hover:underline"
              onClick={() => { setQuery(''); setCategory('All'); }}
            >
              Show all templates
            </button>
          </div>
        )}

        <p className="text-[10px] leading-snug text-paper-faint">
          Runs real editing tools on your current clips. The whole template is one undo step.
        </p>
      </Section>
      <Hint>30 built-in recipes cover social cuts, YouTube, product ads, slideshows, podcasts, travel and music. Saved recipes store text/style/effects/transforms only — never media.</Hint>
    </div>
  );
}
