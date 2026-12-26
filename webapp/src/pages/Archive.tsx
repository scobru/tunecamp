import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import {
    Archive as ArchiveIcon,
    AlignJustify,
    Cloud,
    Disc,
    Download,
    ExternalLink,
    FolderOpen,
    Globe,
    HardDrive,
    LayoutGrid,
    List,
    ListMusic,
    Lock,
    Music,
    Play,
    Search,
    User,
    X,
} from 'lucide-react';
import clsx from 'clsx';
import API from '../services/api';
import { useAuthStore } from '../stores/useAuthStore';
import { usePlayerStore } from '../stores/usePlayerStore';
import { PageHeader } from '../components/ui/PageHeader';
import { ReleaseCard } from '../components/ui/ReleaseCard';
import { queryKeys } from '../hooks/queries';
import { formatDuration } from '../utils/format';
import type { Artist, Album, Track } from '../types';

type ArchiveTab = 'tracks' | 'albums' | 'artists' | 'drive';
type SourceFilter = 'all' | 'local' | 'gdrive';

const TRACK_PAGE_SIZE = 150;

const isDriveTrack = (t: Track) => t.service === 'google-drive' && !t.file_path && !t.path;
const isDriveAlbum = (a: Album) => Boolean(a.slug?.startsWith('gdrive-'));

const trackArtistLabel = (t: Track) => t.artistName || t.artist_name || 'Unknown Artist';
const trackAlbumLabel = (t: Track) => t.albumName || t.album_title || '';
const albumArtistLabel = (a: Album) => a.artistName || a.artist_name || 'Unknown Artist';

const Archive = () => {
    const { isAuthenticated, role, user } = useAuthStore();
    const { playTrack } = usePlayerStore();
    const isAdmin = role === 'admin' || role === 'super_user' || Boolean(user?.isRootAdmin);
    const isArtist = Boolean(user?.artistId);
    const canView = isAuthenticated && (isAdmin || isArtist);

    const [searchParams, setSearchParams] = useSearchParams();
    const rawTab = searchParams.get('tab');
    const tab: ArchiveTab =
        rawTab === 'albums' || rawTab === 'artists' || rawTab === 'drive' ? rawTab : 'tracks';
    const rawSource = searchParams.get('source');
    const source: SourceFilter =
        rawSource === 'local' || rawSource === 'gdrive' ? rawSource : 'all';
    const artistFilter = searchParams.get('artist') || '';

    const [searchQuery, setSearchQuery] = useState('');
    const [albumViewMode, setAlbumViewMode] = useState<'grid' | 'list' | 'minimal'>('minimal');
    const [visibleTrackCount, setVisibleTrackCount] = useState(TRACK_PAGE_SIZE);

    const updateParams = (updates: Partial<{ tab: ArchiveTab; source: SourceFilter; artist: string }>) => {
        const next = new URLSearchParams(searchParams);
        if (updates.tab !== undefined) {
            if (updates.tab === 'tracks') next.delete('tab');
            else next.set('tab', updates.tab);
        }
        if (updates.source !== undefined) {
            if (updates.source === 'all') next.delete('source');
            else next.set('source', updates.source);
        }
        if (updates.artist !== undefined) {
            if (!updates.artist) next.delete('artist');
            else next.set('artist', updates.artist);
        }
        setSearchParams(next, { replace: true });
        if (updates.tab !== undefined || updates.source !== undefined || updates.artist !== undefined) {
            setVisibleTrackCount(TRACK_PAGE_SIZE);
        }
    };

    const tracksQuery = useQuery({
        queryKey: queryKeys.tracks(!isAdmin, 'private'),
        queryFn: () => API.getTracks({ mine: !isAdmin, scope: 'private' }),
        enabled: canView,
    });

    const albumsQuery = useQuery({
        queryKey: queryKeys.albums,
        queryFn: () => API.getAlbums(),
        enabled: canView,
    });

    const libraryArtistsQuery = useQuery({
        queryKey: queryKeys.artistsByScope('library'),
        queryFn: () => API.getArtists({ scope: 'library' }),
        enabled: canView && isAdmin,
    });

    const playlistsQuery = useQuery({
        queryKey: queryKeys.playlists,
        queryFn: () => API.getPlaylists(),
        enabled: canView,
    });

    const privateTracks = tracksQuery.data ?? [];

    const privateAlbums = useMemo(
        () => (albumsQuery.data ?? []).filter((a) => !a.is_release && a.visibility === 'private'),
        [albumsQuery.data],
    );

    const drivePlaylists = useMemo(
        () => (playlistsQuery.data ?? []).filter((p) => p.description === 'From Google Drive'),
        [playlistsQuery.data],
    );

    const sourceCounts = useMemo(() => {
        let local = 0;
        let gdrive = 0;
        for (const t of privateTracks) {
            if (isDriveTrack(t)) gdrive++;
            else local++;
        }
        return { all: privateTracks.length, local, gdrive };
    }, [privateTracks]);

    const normalizedSearch = searchQuery.trim().toLowerCase();
    const normalizedArtist = artistFilter.trim().toLowerCase();

    const filteredTracks = useMemo(() => {
        return privateTracks.filter((t) => {
            const drive = isDriveTrack(t);
            if (source === 'gdrive' && !drive) return false;
            if (source === 'local' && drive) return false;
            if (normalizedArtist && trackArtistLabel(t).toLowerCase() !== normalizedArtist) return false;
            if (!normalizedSearch) return true;
            return (
                t.title?.toLowerCase().includes(normalizedSearch) ||
                trackArtistLabel(t).toLowerCase().includes(normalizedSearch) ||
                trackAlbumLabel(t).toLowerCase().includes(normalizedSearch) ||
                t.format?.toLowerCase().includes(normalizedSearch)
            );
        });
    }, [privateTracks, source, normalizedArtist, normalizedSearch]);

    const filteredAlbums = useMemo(() => {
        return privateAlbums.filter((a) => {
            const drive = isDriveAlbum(a);
            if (source === 'gdrive' && !drive) return false;
            if (source === 'local' && drive) return false;
            if (normalizedArtist && albumArtistLabel(a).toLowerCase() !== normalizedArtist) return false;
            if (!normalizedSearch) return true;
            return (
                a.title?.toLowerCase().includes(normalizedSearch) ||
                albumArtistLabel(a).toLowerCase().includes(normalizedSearch)
            );
        });
    }, [privateAlbums, source, normalizedArtist, normalizedSearch]);

    const libraryArtists = useMemo(() => {
        type Entry = {
            key: string;
            name: string;
            slug?: string;
            id?: string | number;
            trackCount: number;
            localCount: number;
            driveCount: number;
            hasCover: boolean;
        };
        const byName = new Map<string, Entry>();

        if (isAdmin) {
            for (const a of (libraryArtistsQuery.data ?? []) as Artist[]) {
                const key = a.name.toLowerCase();
                byName.set(key, {
                    key,
                    name: a.name,
                    slug: a.slug,
                    id: a.id,
                    trackCount: 0,
                    localCount: 0,
                    driveCount: 0,
                    hasCover: Boolean(a.coverImage),
                });
            }
        }

        for (const t of privateTracks) {
            const name = trackArtistLabel(t);
            const key = name.toLowerCase();
            let entry = byName.get(key);
            if (!entry) {
                entry = {
                    key,
                    name,
                    id: t.artistId || undefined,
                    trackCount: 0,
                    localCount: 0,
                    driveCount: 0,
                    hasCover: false,
                };
                byName.set(key, entry);
            }
            entry.trackCount++;
            if (isDriveTrack(t)) entry.driveCount++;
            else entry.localCount++;
        }

        return Array.from(byName.values())
            .filter((entry) => {
                if (source === 'gdrive' && entry.driveCount === 0) return false;
                if (source === 'local' && entry.localCount === 0) return false;
                if (normalizedSearch && !entry.name.toLowerCase().includes(normalizedSearch)) return false;
                return true;
            })
            .sort((a, b) => a.name.localeCompare(b.name));
    }, [isAdmin, libraryArtistsQuery.data, privateTracks, source, normalizedSearch]);

    const filteredDrivePlaylists = useMemo(() => {
        if (!normalizedSearch) return drivePlaylists;
        return drivePlaylists.filter((p) => p.name.toLowerCase().includes(normalizedSearch));
    }, [drivePlaylists, normalizedSearch]);

    const loading =
        canView &&
        (tracksQuery.isLoading || albumsQuery.isLoading || (isAdmin && libraryArtistsQuery.isLoading));

    if (!isAuthenticated || (!isAdmin && !isArtist)) {
        return (
            <div className="p-12 text-center">
                <h1 className="text-2xl font-bold mb-4">Access Denied</h1>
                <p className="opacity-60">You do not have permission to view the private library archive.</p>
            </div>
        );
    }

    if (loading) return <div className="p-12 text-center opacity-50">Loading archive...</div>;

    const visibleTracks = filteredTracks.slice(0, visibleTrackCount);

    return (
        <div className="space-y-6 animate-fade-in pb-20">
            <PageHeader
                title="Archive"
                subtitle={`${privateTracks.length} tracks · ${privateAlbums.length} albums · ${libraryArtists.length} library ${libraryArtists.length === 1 ? 'artist' : 'artists'}`}
                icon={ArchiveIcon}
                iconColor="text-primary"
            >
                <div className="relative w-full sm:w-64">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 opacity-30" size={16} />
                    <input
                        type="text"
                        aria-label="Search archive"
                        placeholder="Filter title, artist, album..."
                        className="input input-bordered w-full pl-9 h-10 text-sm"
                        value={searchQuery}
                        onChange={(e) => {
                            setSearchQuery(e.target.value);
                            setVisibleTrackCount(TRACK_PAGE_SIZE);
                        }}
                    />
                </div>
            </PageHeader>

            {/* Controls: Source Filter + Active Artist Chip + Tabs */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div role="tablist" className="tabs tabs-boxed bg-base-200/70 p-1 rounded-xl w-fit flex-nowrap overflow-x-auto">
                    <button
                        role="tab"
                        className={clsx('tab gap-2 font-semibold', tab === 'tracks' && 'tab-active')}
                        onClick={() => updateParams({ tab: 'tracks' })}
                    >
                        <Music size={15} /> Tracks
                        <span className="badge badge-xs opacity-60">{filteredTracks.length}</span>
                    </button>
                    <button
                        role="tab"
                        className={clsx('tab gap-2 font-semibold', tab === 'albums' && 'tab-active')}
                        onClick={() => updateParams({ tab: 'albums' })}
                    >
                        <Disc size={15} /> Albums
                        <span className="badge badge-xs opacity-60">{filteredAlbums.length}</span>
                    </button>
                    <button
                        role="tab"
                        className={clsx('tab gap-2 font-semibold', tab === 'artists' && 'tab-active')}
                        onClick={() => updateParams({ tab: 'artists' })}
                    >
                        <User size={15} /> Artists
                        <span className="badge badge-xs opacity-60">{libraryArtists.length}</span>
                    </button>
                    <button
                        role="tab"
                        className={clsx('tab gap-2 font-semibold', tab === 'drive' && 'tab-active')}
                        onClick={() => updateParams({ tab: 'drive' })}
                    >
                        <FolderOpen size={15} /> Drive Folders
                        <span className="badge badge-xs opacity-60">{filteredDrivePlaylists.length}</span>
                    </button>
                </div>

                {tab !== 'drive' && (
                    <div className="flex flex-wrap items-center gap-2">
                        <div className="join bg-base-200">
                            <button
                                className={clsx('btn btn-sm join-item', source === 'all' && 'btn-active')}
                                onClick={() => updateParams({ source: 'all' })}
                            >
                                All ({sourceCounts.all})
                            </button>
                            <button
                                className={clsx('btn btn-sm join-item gap-1.5', source === 'local' && 'btn-active')}
                                onClick={() => updateParams({ source: 'local' })}
                            >
                                <HardDrive size={13} /> Local Server ({sourceCounts.local})
                            </button>
                            <button
                                className={clsx('btn btn-sm join-item gap-1.5', source === 'gdrive' && 'btn-active')}
                                onClick={() => updateParams({ source: 'gdrive' })}
                            >
                                <Cloud size={13} /> Google Drive ({sourceCounts.gdrive})
                            </button>
                        </div>

                        {tab === 'albums' && (
                            <div className="join bg-base-200">
                                <button
                                    className={clsx('btn btn-sm join-item', albumViewMode === 'minimal' && 'btn-active')}
                                    onClick={() => setAlbumViewMode('minimal')}
                                    title="Minimal View"
                                >
                                    <AlignJustify size={15} />
                                </button>
                                <button
                                    className={clsx('btn btn-sm join-item', albumViewMode === 'list' && 'btn-active')}
                                    onClick={() => setAlbumViewMode('list')}
                                    title="List View"
                                >
                                    <List size={15} />
                                </button>
                                <button
                                    className={clsx('btn btn-sm join-item', albumViewMode === 'grid' && 'btn-active')}
                                    onClick={() => setAlbumViewMode('grid')}
                                    title="Grid View"
                                >
                                    <LayoutGrid size={15} />
                                </button>
                            </div>
                        )}
                    </div>
                )}
            </div>

            {artistFilter && tab !== 'drive' && (
                <div className="flex items-center gap-2 text-sm">
                    <span className="opacity-60">Filtered by artist:</span>
                    <button
                        className="badge badge-primary gap-1.5 py-3 px-3 font-semibold"
                        onClick={() => updateParams({ artist: '' })}
                    >
                        {artistFilter}
                        <X size={13} />
                    </button>
                </div>
            )}

            {/* Tracks Tab — Minimal Cover-less Table */}
            {tab === 'tracks' && (
                <div className="space-y-4">
                    {filteredTracks.length === 0 ? (
                        <div className="text-center py-20 opacity-40 flex flex-col items-center gap-3 border border-dashed border-base-content/10 rounded-xl">
                            <Music size={40} />
                            <p>No private tracks match the current filters.</p>
                        </div>
                    ) : (
                        <div className="overflow-x-auto bg-base-200/20 rounded-xl border border-base-content/5">
                            <table className="table table-sm w-full">
                                <thead>
                                    <tr className="border-b border-base-content/10 opacity-50 text-xs">
                                        <th className="w-10 text-center">#</th>
                                        <th>Title</th>
                                        <th>Artist</th>
                                        <th className="hidden md:table-cell">Album</th>
                                        <th className="hidden sm:table-cell w-28">Source</th>
                                        <th className="text-right w-20">Duration</th>
                                        <th className="w-24 text-right"></th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {visibleTracks.map((track, idx) => {
                                        const drive = isDriveTrack(track);
                                        const artistName = trackArtistLabel(track);
                                        const albumName = trackAlbumLabel(track);
                                        return (
                                            <tr
                                                key={track.id}
                                                className="group hover:bg-base-content/5 border-b border-base-content/5 last:border-0 transition-colors"
                                            >
                                                <td className="text-center font-mono text-xs relative w-10">
                                                    <span className="opacity-40 group-hover:opacity-0 transition-opacity">
                                                        {idx + 1}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        aria-label={`Play ${track.title}`}
                                                        onClick={() => playTrack(track, filteredTracks)}
                                                        className="opacity-0 group-hover:opacity-100 transition-opacity absolute inset-0 flex items-center justify-center text-primary"
                                                    >
                                                        <Play size={13} fill="currentColor" />
                                                    </button>
                                                </td>
                                                <td className="max-w-[260px]">
                                                    <button
                                                        type="button"
                                                        onClick={() => playTrack(track, filteredTracks)}
                                                        className="font-semibold text-left truncate block w-full hover:text-primary transition-colors"
                                                    >
                                                        {track.title}
                                                    </button>
                                                </td>
                                                <td className="max-w-[180px]">
                                                    <button
                                                        type="button"
                                                        onClick={() => updateParams({ artist: artistName, tab: 'tracks' })}
                                                        className="text-xs opacity-70 hover:opacity-100 hover:text-primary truncate block text-left"
                                                    >
                                                        {artistName}
                                                    </button>
                                                </td>
                                                <td className="hidden md:table-cell max-w-[200px]">
                                                    {track.albumId && albumName ? (
                                                        <Link
                                                            to={`/albums/${track.albumId}`}
                                                            className="text-xs opacity-60 hover:opacity-100 hover:text-primary truncate block"
                                                        >
                                                            {albumName}
                                                        </Link>
                                                    ) : (
                                                        <span className="text-xs opacity-30">—</span>
                                                    )}
                                                </td>
                                                <td className="hidden sm:table-cell">
                                                    <div className="flex items-center gap-1.5">
                                                        {drive ? (
                                                            <span className="badge badge-ghost badge-xs gap-1 opacity-70">
                                                                <Cloud size={10} /> Drive
                                                            </span>
                                                        ) : (
                                                            <span className="badge badge-ghost badge-xs gap-1 opacity-70">
                                                                <HardDrive size={10} /> Local
                                                            </span>
                                                        )}
                                                        {track.format && (
                                                            <span className="text-[10px] font-mono uppercase opacity-40">
                                                                {track.format}
                                                            </span>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="text-right font-mono text-xs opacity-50 tabular-nums">
                                                    {formatDuration(track.duration)}
                                                </td>
                                                <td>
                                                    <div className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                                                        <button
                                                            type="button"
                                                            className="btn btn-ghost btn-xs btn-square tooltip tooltip-left"
                                                            data-tip="Add to Playlist"
                                                            aria-label={`Add ${track.title} to playlist`}
                                                            onClick={() =>
                                                                document.dispatchEvent(
                                                                    new CustomEvent('open-playlist-modal', {
                                                                        detail: { trackId: track.id },
                                                                    }),
                                                                )
                                                            }
                                                        >
                                                            <ListMusic size={14} />
                                                        </button>
                                                        {!drive && (track.file_path || track.path) && (
                                                            <a
                                                                href={API.getTrackDownloadUrl(track.id)}
                                                                target="_blank"
                                                                rel="noreferrer"
                                                                className="btn btn-ghost btn-xs btn-square tooltip tooltip-left"
                                                                data-tip="Download"
                                                                aria-label={`Download ${track.title}`}
                                                            >
                                                                <Download size={14} />
                                                            </a>
                                                        )}
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}

                    {filteredTracks.length > visibleTracks.length && (
                        <div className="text-center">
                            <button
                                type="button"
                                className="btn btn-sm btn-ghost border border-base-content/10"
                                onClick={() => setVisibleTrackCount((c) => c + TRACK_PAGE_SIZE)}
                            >
                                Show more ({filteredTracks.length - visibleTracks.length} remaining)
                            </button>
                        </div>
                    )}
                </div>
            )}

            {/* Albums Tab — Adaptive Minimal / Cover-aware */}
            {tab === 'albums' && (
                <div>
                    {filteredAlbums.length === 0 ? (
                        <div className="text-center py-20 opacity-40 flex flex-col items-center gap-3 border border-dashed border-base-content/10 rounded-xl">
                            <Disc size={40} />
                            <p>No private albums match the current filters.</p>
                        </div>
                    ) : (
                        <div
                            className={clsx(
                                'grid gap-4',
                                albumViewMode === 'grid'
                                    ? 'grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-6'
                                    : albumViewMode === 'list'
                                      ? 'grid-cols-1 md:grid-cols-2 gap-4'
                                      : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2',
                            )}
                        >
                            {filteredAlbums.map((item) => (
                                <ReleaseCard key={item.id} item={item} viewMode={albumViewMode} type="library" />
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* Library Artists Tab — Compact A-Z List (no empty avatars) */}
            {tab === 'artists' && (
                <div>
                    {libraryArtists.length === 0 ? (
                        <div className="text-center py-20 opacity-40 flex flex-col items-center gap-3 border border-dashed border-base-content/10 rounded-xl">
                            <User size={40} />
                            <p>No library artists match the current filters.</p>
                        </div>
                    ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                            {libraryArtists.map((artist) => (
                                <div
                                    key={artist.key}
                                    className="flex items-center justify-between gap-3 bg-base-200/30 hover:bg-base-200/70 px-4 py-2.5 rounded-lg border border-base-content/5 transition-colors"
                                >
                                    <button
                                        type="button"
                                        onClick={() => updateParams({ tab: 'tracks', artist: artist.name })}
                                        className="flex-1 min-w-0 text-left"
                                    >
                                        <div className="font-semibold text-sm truncate hover:text-primary transition-colors">
                                            {artist.name}
                                        </div>
                                        <div className="flex items-center gap-2 text-xs opacity-50 mt-0.5">
                                            <span>
                                                {artist.trackCount} {artist.trackCount === 1 ? 'track' : 'tracks'}
                                            </span>
                                            {artist.localCount > 0 && (
                                                <span className="inline-flex items-center gap-0.5">
                                                    <HardDrive size={10} /> Local
                                                </span>
                                            )}
                                            {artist.driveCount > 0 && (
                                                <span className="inline-flex items-center gap-0.5">
                                                    <Cloud size={10} /> Drive
                                                </span>
                                            )}
                                        </div>
                                    </button>
                                    {(artist.slug || artist.id) && (
                                        <Link
                                            to={`/artists/${artist.slug || artist.id}`}
                                            className="btn btn-ghost btn-xs btn-square opacity-40 hover:opacity-100 tooltip tooltip-left"
                                            data-tip="Open artist view"
                                            aria-label={`Open ${artist.name}`}
                                        >
                                            <ExternalLink size={14} />
                                        </Link>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* Drive Folders Tab — Auto-synced Google Drive Playlists */}
            {tab === 'drive' && (
                <div>
                    {filteredDrivePlaylists.length === 0 ? (
                        <div className="text-center py-20 opacity-40 flex flex-col items-center gap-3 border border-dashed border-base-content/10 rounded-xl">
                            <FolderOpen size={40} />
                            <p>No Google Drive folder playlists yet.</p>
                            {user?.isRootAdmin && (
                                <p className="text-xs max-w-md">
                                    Link a Google Drive folder in{' '}
                                    <Link to="/admin" className="link">
                                        Admin → Storage → Google Drive Folders
                                    </Link>
                                    . Each first-level subfolder becomes a minimal playlist here.
                                </p>
                            )}
                        </div>
                    ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                            {filteredDrivePlaylists.map((playlist) => (
                                <Link
                                    key={playlist.id}
                                    to={`/playlists/${playlist.id}`}
                                    className="flex items-center gap-3 bg-base-200/30 hover:bg-base-200/70 px-4 py-3 rounded-lg border border-base-content/5 transition-colors group"
                                >
                                    <FolderOpen size={18} className="opacity-50 group-hover:text-primary shrink-0" />
                                    <div className="flex-1 min-w-0">
                                        <div className="font-semibold text-sm truncate group-hover:text-primary transition-colors">
                                            {playlist.name}
                                        </div>
                                        <div className="text-xs opacity-50">
                                            {playlist.trackCount} {playlist.trackCount === 1 ? 'track' : 'tracks'}
                                        </div>
                                    </div>
                                    <span className="badge badge-ghost badge-xs gap-1 shrink-0 opacity-70">
                                        {playlist.isPublic ? <Globe size={10} /> : <Lock size={10} />}
                                        {playlist.isPublic ? 'Public' : 'Private'}
                                    </span>
                                </Link>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

export default Archive;
