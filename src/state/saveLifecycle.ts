/**
 * Browser lifecycle glue for autosave and background failures.
 *
 * Kept outside App.tsx so it remains testable and can be installed once from
 * main.tsx: a hidden tab or a closing page must flush the debounced autosave,
 * and a rejected background promise (media task, agent call, clipboard) must
 * surface as one actionable toast instead of an invisible console entry.
 */
import { useStore } from './store';
import { useUI } from './ui';

let installed = false;
let lastRejectionAt = 0;
let lastRejectionMessage = '';
/** Persistence is requested once per session, after a real project exists. */
let persistAsked = false;

/** Ask the browser not to evict this origin's IndexedDB under disk pressure.
 *  Denial is not fatal, but the user should know their only copy is evictable. */
async function ensurePersistentStorage(): Promise<void> {
  try {
    if (!navigator.storage?.persist || !navigator.storage.persisted) return;
    if (await navigator.storage.persisted()) return;
    const granted = await navigator.storage.persist();
    if (!granted) {
      useUI.getState().toast(
        'Browser storage is not persistent here, so saved projects can be evicted. Export a project bundle to keep a backup.',
        'warning',
      );
    }
  } catch { /* storage API unavailable (private mode) */ }
}

export function installSaveLifecycle(): () => void {
  if (installed || typeof window === 'undefined') return () => {};
  installed = true;

  const flush = () => {
    // `pagehide`/`hidden` cannot wait for promises; starting the flush is the
    // only option, but the writer loop is serialized so it cannot corrupt a
    // save that is already in flight.
    void useStore.getState().flushSave();
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason as { message?: unknown } | string | undefined;
    const raw = typeof reason === 'string' ? reason : reason?.message;
    const message = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 180) : 'Unexpected background error';
    const now = Date.now();
    // A single failed media decode can reject many times; keep the toast
    // useful instead of turning the screen into a stack of duplicates.
    if (message === lastRejectionMessage && now - lastRejectionAt < 5000) return;
    lastRejectionAt = now;
    lastRejectionMessage = message;
    useUI.getState().toast(message, 'error');
    // Keep the full error in devtools for debugging.
    console.error('[FalconCut] unhandled rejection:', event.reason);
  };
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    // The 800 ms autosave debounce (or a failed save) means closing now can
    // lose the last edit. Ask the browser to confirm instead of losing it.
    const status = useStore.getState().saveStatus;
    if (status !== 'saving' && status !== 'error') return;
    e.preventDefault();
    e.returnValue = '';
  };

  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('unhandledrejection', onRejection);
  window.addEventListener('beforeunload', onBeforeUnload);
  // Only ask once there is real work to protect, not on a blank first run.
  const unsubPersist = useStore.subscribe((s) => {
    if (persistAsked || !s.ready || !s.project.media.length) return;
    persistAsked = true;
    void ensurePersistentStorage();
  });

  return () => {
    unsubPersist();
    window.removeEventListener('pagehide', flush);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('unhandledrejection', onRejection);
    window.removeEventListener('beforeunload', onBeforeUnload);
    installed = false;
  };
}
