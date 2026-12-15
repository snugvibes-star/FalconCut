import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RefreshCw, Trash2, AlertTriangle, Download } from 'lucide-react';
import { listProjects } from '../state/persistence';
import { downloadBlob } from '../../exporter/artifacts';

interface Props { children: ReactNode; /** Show a compact inline error instead of the full-screen rescue card. */ panel?: boolean; label?: string }
interface State { error: Error | null; backupError: string }

/** Last-resort guard: a render crash must never leave a blank, unrecoverable
 * editor. Offers reload and a storage reset (the autosaved project can itself
 * be the corrupt input). */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, backupError: '' };

  static getDerivedStateFromError(error: Error): State { return { error, backupError: '' }; }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('FalconCut crashed:', error, info.componentStack);
  }

  /** Rescue the autosaved document BEFORE offering destructive recovery.
   * Reads IndexedDB directly — the crashed React tree/store is not needed. */
  private downloadBackup = async () => {
    try {
      const projects = await listProjects();
      const latest = projects[0];
      if (!latest) {
        this.setState({ backupError: 'No autosaved project was found on this device.' });
        return;
      }
      // A bundle carries the media too: a JSON-only backup cannot be reopened
      // on another device without every original file.
      const [{ buildProjectBundle }, { getBlob }] = await Promise.all([
        import('../state/projectBundle'),
        import('../state/persistence'),
      ]);
      const bundle = await buildProjectBundle(latest, getBlob);
      downloadBlob(bundle.blob, `${latest.name}-recovery.falconcut.json`);
      this.setState({
        backupError: bundle.skipped.length
          ? `Backup saved; ${bundle.skipped.length} large source file(s) were not embedded.`
          : '',
      });
    } catch (e) {
      this.setState({ backupError: `Backup failed: ${e instanceof Error ? e.message : 'storage is unavailable'}` });
    }
  };

  private resetStorage = async () => {
    // Never pretend a reset worked: without databases() we cannot even list
    // what would be deleted, and reloading would look like success.
    if (typeof indexedDB.databases !== 'function') {
      this.setState({ backupError: 'This browser cannot list local databases, so Reset cannot verify what it deletes. Clear this site’s data in the browser settings instead.' });
      return;
    }
    if (!window.confirm('Reset local data? This permanently deletes ALL saved projects, imported media files, version snapshots and settings on this device. Download a recovery backup first if you want to keep your edit.')) return;
    try {
      localStorage.clear();
      const dbs = await indexedDB.databases();
      await Promise.all(dbs.map((d) => new Promise<void>((res) => {
        if (!d.name) return res();
        const q = indexedDB.deleteDatabase(d.name);
        q.onsuccess = q.onerror = q.onblocked = () => res();
      })));
      const remaining = await indexedDB.databases();
      if (remaining.length) {
        this.setState({ backupError: `Reset could not delete: ${remaining.map((d) => d.name).filter(Boolean).join(', ')}. Close other tabs of this app and try again.` });
        return;
      }
    } catch (e) {
      this.setState({ backupError: `Reset failed: ${e instanceof Error ? e.message : 'storage is unavailable'}` });
      return;
    }
    location.reload();
  };

  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.panel) {
      // A panel crash must not take down the rest of the editor. Offer a local
      // retry; the rest of the app keeps working.
      const label = this.props.label ? `${this.props.label} ` : '';
      return (
        <div className="h-full w-full flex flex-col items-center justify-center gap-2 bg-ink-950 text-paper p-4 text-center">
          <div className="w-9 h-9 rounded-lg bg-heat/15 border border-heat/30 flex items-center justify-center">
            <AlertTriangle size={16} className="text-heat" />
          </div>
          <p className="text-[12px] font-medium text-paper">{label}couldn’t render</p>
          <p className="text-[10px] text-paper-faint break-words max-w-[220px]">{this.state.error.message}</p>
          <button className="btn-solid text-[11px]" onClick={() => this.setState({ error: null, backupError: '' })}>
            <RefreshCw size={12} /> Retry
          </button>
          <p className="text-[9px] text-paper-faint/70">The rest of the editor is still working.</p>
        </div>
      );
    }
    return (
      <div className="h-full flex items-center justify-center bg-ink-950 text-paper p-6">
        <div className="panel max-w-md w-full p-6 text-center cf-crash-card">
          <div className="w-12 h-12 mx-auto mb-4 rounded-xl bg-heat/15 border border-heat/30 flex items-center justify-center">
            <AlertTriangle size={22} className="text-heat" />
          </div>
          <h1 className="font-display text-lg font-semibold mb-1">The editor hit an unexpected error</h1>
          <p className="text-sm text-paper-dim mb-4">
            Your project autosaves to this device. Reload first; if the error returns, the saved
            project may be damaged — resetting clears local data and starts fresh.
          </p>
          <p className="text-[11px] font-mono text-heat/80 bg-ink-850 border border-line rounded-md px-3 py-2 mb-3 break-words text-left">
            {this.state.error.message}
          </p>
          {this.state.backupError && <p role="alert" className="mb-3 text-[11px] text-heat">{this.state.backupError}</p>}
          <button className="btn-solid w-full mb-2 text-xs" onClick={() => void this.downloadBackup()}>
            <Download size={14} /> Download my project first (backup with media)
          </button>
          <div className="flex gap-2 justify-center">
            <button className="btn-signal" onClick={() => location.reload()}><RefreshCw size={14} /> Reload editor</button>
            <button className="btn-danger" onClick={() => void this.resetStorage()}><Trash2 size={14} /> Reset local data</button>
          </div>
        </div>
      </div>
    );
  }
}