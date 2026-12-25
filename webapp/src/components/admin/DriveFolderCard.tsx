import { useEffect, useState } from 'react';
import { Cloud, RefreshCw } from 'lucide-react';
import API from '../../services/api';
import type { DriveFolderStatus } from '../../types';
import { confirm } from '@/utils/confirm';
import { notify } from '../../utils/notify';

const describeSync = (sync: DriveFolderStatus['sync']): string | null => {
    if (sync?.status === 'running') {
        return sync.progress ? `Importing ${sync.progress.current} of ${sync.progress.total} files…` : 'Reading the folders…';
    }
    if (sync?.status === 'completed' && sync.result) {
        const { added, removed, failed } = sync.result;
        return `Last sync: ${added} added, ${removed} removed${failed ? `, ${failed} failed (retried at the next sync)` : ''}.`;
    }
    return null;
};

export const DriveFolderCard = () => {
    const [status, setStatus] = useState<DriveFolderStatus | null>(null);
    const [folder, setFolder] = useState('');
    const [serviceAccount, setServiceAccount] = useState('');
    const [busy, setBusy] = useState(false);
    const syncing = status?.sync?.status === 'running';

    useEffect(() => {
        API.getDriveFolder().then(setStatus).catch(console.error);
    }, []);

    useEffect(() => {
        if (!syncing) return;
        const timer = setInterval(() => {
            API.getDriveFolder().then(setStatus).catch(console.error);
        }, 3000);
        return () => clearInterval(timer);
    }, [syncing]);

    const run = async (action: () => Promise<DriveFolderStatus>, failure: string) => {
        setBusy(true);
        try {
            setStatus(await action());
        } catch (e) {
            notify.error(e, failure);
        } finally {
            setBusy(false);
        }
    };

    const handleConnect = (e: React.FormEvent) => {
        e.preventDefault();
        run(async () => {
            const next = await API.connectDriveFolder(folder, serviceAccount || undefined);
            setFolder('');
            setServiceAccount('');
            return next;
        }, 'Connection failed');
    };

    const handleRemove = async ({ id, name }: DriveFolderStatus['folders'][number]) => {
        if (!await confirm(`Remove "${name}"? Its tracks and the playlists made from its subfolders leave the library. Your files on Drive are not touched.`)) return;
        run(() => API.removeDriveFolder(id), 'Remove failed');
    };

    const handleDisconnect = async () => {
        if (!await confirm('Disconnect Google Drive? All its tracks and the playlists made from its subfolders leave the library. Your files on Drive are not touched.')) return;
        run(API.disconnectDriveFolder, 'Disconnect failed');
    };

    if (!status) return null;

    const folderField = (
        <label className="block text-sm">
            Folder link
            <input className="input input-bordered w-full mt-1" required value={folder} onChange={e => setFolder(e.target.value)} placeholder="https://drive.google.com/drive/folders/…" />
        </label>
    );

    return (
        <section aria-labelledby="drive-folder-title">
            <h2 id="drive-folder-title" className="text-2xl font-bold flex items-center gap-2"><Cloud /> Google Drive Folders</h2>
            <p className="opacity-70 text-sm">Listen to the music in your Drive folders. Read-only: nothing on Drive is ever changed, and nothing is copied here. Each subfolder becomes a private playlist.</p>

            {status.connected ? (
                <div className="mt-4 p-4 bg-base-200/50 rounded-box border border-base-content/5 space-y-3">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                        <div className="text-xs opacity-60">
                            {status.trackCount} tracks · checked every hour
                            {status.lastSync && ` · last on ${new Date(status.lastSync).toLocaleString()}`}
                        </div>
                        <div className="flex gap-2">
                            <button className="btn btn-outline btn-sm gap-1" disabled={busy || syncing} onClick={() => run(API.syncDriveFolder, 'Sync failed')}>
                                <RefreshCw size={14} className={syncing ? 'animate-spin' : ''} /> Sync now
                            </button>
                            <button className="btn btn-ghost btn-sm text-error" disabled={busy || syncing} onClick={handleDisconnect}>Disconnect</button>
                        </div>
                    </div>
                    <ul className="space-y-1">
                        {status.folders.map(linked => (
                            <li key={linked.id} className="flex items-center justify-between gap-2">
                                <span className="font-bold break-words min-w-0">{linked.name}</span>
                                {status.folders.length > 1 && (
                                    <button className="btn btn-ghost btn-xs text-error" aria-label={`Remove ${linked.name}`} disabled={busy || syncing} onClick={() => handleRemove(linked)}>Remove</button>
                                )}
                            </li>
                        ))}
                    </ul>
                    <p role="status" className="text-sm opacity-70">{describeSync(status.sync)}</p>
                    {status.sync?.status === 'failed' && (
                        <p role="alert" className="text-sm text-error">Last sync failed: {status.sync.error}</p>
                    )}
                    <form onSubmit={handleConnect} className="pt-3 border-t border-base-content/5 space-y-2">
                        <p className="text-sm opacity-70">To add another folder, share it with <span className="font-mono break-all">{status.clientEmail}</span> as Viewer, then paste its link.</p>
                        {folderField}
                        <button className="btn btn-primary btn-sm" disabled={busy || syncing}>Add folder</button>
                    </form>
                </div>
            ) : (
                <form onSubmit={handleConnect} className="mt-4 p-4 bg-base-200/50 rounded-box border border-base-content/5 space-y-3">
                    <ol className="list-decimal list-inside text-sm opacity-70 space-y-1">
                        <li>In Google Cloud, enable the Google Drive API, create a service account and download its JSON key.</li>
                        <li>On Drive, share your music folder with the service account's email as Viewer.</li>
                        <li>Paste the folder link and the key here.</li>
                    </ol>
                    <a className="link text-sm" href="https://github.com/scobru/tunecamp/blob/HEAD/docs/google-drive.md" target="_blank" rel="noreferrer">Step-by-step guide</a>
                    {folderField}
                    <label className="block text-sm">
                        Service account key (JSON)
                        <textarea className="textarea textarea-bordered w-full mt-1 font-mono text-xs" rows={4} required value={serviceAccount} onChange={e => setServiceAccount(e.target.value)} placeholder='{ "type": "service_account", … }' />
                    </label>
                    <button className="btn btn-primary btn-sm" disabled={busy}>{busy ? 'Connecting…' : 'Connect'}</button>
                </form>
            )}
        </section>
    );
};
