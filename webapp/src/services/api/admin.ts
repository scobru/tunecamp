import { api, handleResponse, uploadProgressConfig } from './client';
import type {
    Track, Album, Artist, SiteSettings, User, Release,
    AdminStats, InstanceStorage, DriveFolderStatus,
    RecomputeStorageResult, SystemResources, UpdateCheck
} from '../../types';

/**
 * How much of each end of a file is sent for tag inspection. Comfortably
 * covers ID3v2 tags with embedded artwork and FLAC/Ogg comment blocks, while
 * keeping a dropped album's inspection in the low megabytes rather than
 * uploading the whole thing twice.
 */
const INSPECT_CHUNK_BYTES = 1024 * 1024;

/** Embedded tags as read by the server, with every field optional. */
export interface AudioTags {
    title?: string | null;
    artist?: string | null;
    albumArtist?: string | null;
    album?: string | null;
    year?: number | null;
    genre?: string | null;
    trackNo?: number | null;
    discNo?: number | null;
}

export interface AiChatMessage {
    role: 'user' | 'assistant';
    content: string;
}

export interface AiContext {
    albumId?: number;
    trackIds?: number[];
    artistId?: number;
    searchQuery?: string;
    view?: 'maintenance' | 'tracks' | 'albums' | 'album_detail';
}

export interface AiFieldDiff {
    field: string;
    before: string | number | null;
    after: string | number | null;
}

export interface AiProposedAction {
    id: string;
    type: 'track_update' | 'album_update' | 'artist_update' | 'playlist_update' | 'system_action';
    targetId?: number;
    label: string;
    reason?: string;
    diffs: AiFieldDiff[];
    previewImageUrl?: string;
    applied?: boolean;
}

export interface AiProposal {
    id: string;
    actions: AiProposedAction[];
}

export interface AiChatResponse {
    reply: string;
    toolTrace: Array<{ name: string; summary: string }>;
    proposal?: AiProposal;
}

export interface AiApplyResponse {
    applied: number;
    failed: number;
    errors: string[];
    results: Array<{ actionId: string; ok: boolean; message: string }>;
}

export const adminApi = {
    // --- Admin: Releases & Content ---
    getAdminReleases: (options: { mine?: boolean, includeLibrary?: boolean } = {}) => {
        const params = new URLSearchParams();
        if (options.mine) params.set('mine', 'true');
        if (options.includeLibrary) params.set('includeLibrary', 'true');
        const queryString = params.toString();
        return handleResponse(api.get<Release[]>(`admin/releases${queryString ? `?${queryString}` : ''}`));
    },
    getAdminRelease: (id: string | number) => handleResponse(api.get<Release>(`admin/releases/${id}`)),
    createRelease: (data: Partial<Release>) => handleResponse(api.post<Release>('admin/releases', data)),
    updateRelease: (id: string, data: Partial<Release>) => handleResponse(api.put<Release>(`admin/releases/${id}`, data)),
    deleteRelease: (id: string, keepFiles = false) =>
        handleResponse(api.delete(`admin/releases/${id}${keepFiles ? '?keepFiles=true' : ''}`)),
    deleteAlbum: (id: string, keepFiles = false) =>
        handleResponse(api.delete(`admin/releases/${id}${keepFiles ? '?keepFiles=true' : ''}`)),
    deleteReleasesBatch: (ids: number[], keepFiles = false) =>
        handleResponse(api.delete('admin/releases/batch', { data: { ids, keepFiles } })),

    toggleReleaseVisibility: (id: string, visibility: boolean | 'public' | 'private' | 'unlisted') =>
        handleResponse(api.put(`admin/releases/${id}/visibility`, typeof visibility === 'boolean' ? { isPublic: visibility } : { visibility })),

    updateReleasesVisibilityBatch: (ids: (string | number)[], visibility: string) =>
        handleResponse(api.put('admin/releases/batch/visibility', { ids, visibility })),

    promoteToRelease: (id: string) => handleResponse(api.post(`albums/${id}/promote`, {})),

    addTrackToRelease: (releaseId: string, trackId: string) =>
        handleResponse(api.post(`admin/releases/${releaseId}/tracks/add`, { trackId })),

    // --- Admin: Artists ---
    createArtist: (data: Partial<Artist>) => handleResponse(api.post<Artist>('artists', data)),
    updateArtist: (id: string, data: Partial<Artist>) => handleResponse(api.put<Artist>(`artists/${id}`, data)),
    deleteArtist: (id: string) => handleResponse(api.delete(`artists/${id}`)),
    repairArtistLinks: (id: string | number) => handleResponse(api.post<{ success: boolean, tracks: number, albums: number }>(`artists/${id}/repair-links`)),

    deleteArtistsBatch: (ids: (string | number)[]) =>
        handleResponse(api.delete('admin/artists/batch', { data: { ids } })),

    updateArtistsVisibilityBatch: (ids: (string | number)[], visibility: string) =>
        handleResponse(api.put('admin/artists/batch/visibility', { ids, visibility })),

    // --- Admin: Artist Stripe Connect (fiat direct charges) ---
    getArtistStripeStatus: (id: string | number) =>
        handleResponse(api.get<{ connected: boolean; accountId?: string; chargesEnabled?: boolean; payoutsEnabled?: boolean; detailsSubmitted?: boolean; country?: string | null }>(`admin/artists/${id}/stripe-connect/status`)),
    startArtistStripeOnboarding: (id: string | number, returnTo?: string) =>
        handleResponse(api.post<{ url: string; accountId: string }>(`admin/artists/${id}/stripe-connect/onboard`, returnTo ? { returnTo } : {})),
    unlinkArtistStripe: (id: string | number) =>
        handleResponse(api.delete(`admin/artists/${id}/stripe-connect`)),

    // --- Admin: Tracks ---
    getBatchPricing: () => handleResponse(api.get<any[]>('tracks/pricing/batch')),
    createTrack: (data: { title: string, albumId?: number, artistId?: number, trackNum?: number, url?: string, service?: string, externalArtwork?: string, duration?: number, localize?: boolean }) =>
        handleResponse(api.post<Track>('tracks', data)),
    createYouTubeTrack: (url: string, albumId?: number) =>
        handleResponse(api.post<Track>('tracks', { url, service: 'youtube', albumId })),
    createExternalTrack: (url: string, albumId?: number) =>
        handleResponse(api.post<Track>('tracks/external', { url, albumId })),
    importBandcamp: (url: string) =>
        handleResponse(api.post<any>('import/bandcamp', { url })),
    /** Downloads a remote image through the same-origin proxy (avoids CORS) and returns it as a Blob. */
    proxyImageBlob: (url: string): Promise<Blob> =>
        api.get('proxy/stream', { params: { url }, responseType: 'blob' }).then(r => r.data),
    updateTrack: (id: string | number, data: Partial<Track>) => handleResponse(api.put<Track>(`tracks/${encodeURIComponent(String(id))}`, data)),
    updateTracksBatch: (trackIds: (string | number)[], data: any) => handleResponse(api.put('tracks/batch', { trackIds, data })),
    deleteTrack: (id: string | number, deleteFile = false) =>
        handleResponse(api.delete(`tracks/${encodeURIComponent(String(id))}${deleteFile ? '?deleteFile=true' : ''}`)),
    deleteTracksBatch: (trackIds: (string | number)[], deleteFiles = false) =>
        handleResponse(api.delete<{ success: number; failed: number }>('tracks/batch', { data: { trackIds, deleteFiles } })),
    getTrackMetadata: (id: string | number) => handleResponse(api.get<any>(`tracks/${encodeURIComponent(String(id))}/metadata`)),

    searchTrackMetadata: (query: string) => handleResponse(api.get<any[]>(`tracks/search-metadata?q=${encodeURIComponent(query)}`)),
    matchTrackMetadata: (id: string | number, metadata: { title: string, artist: string, albumTitle?: string, coverUrl?: string }) =>
        handleResponse(api.post<{ message: string, track: Track }>(`tracks/${encodeURIComponent(String(id))}/match-metadata`, metadata)),

    searchAlbumMetadata: (query: string) => handleResponse(api.get<any[]>(`albums/search-metadata?q=${encodeURIComponent(query)}`)),
    matchAlbumMetadata: (id: string | number, metadata: { title: string, artist: string, coverUrl?: string, genre?: string, year?: number, description?: string }) =>
        handleResponse(api.post<{ message: string, album: Album }>(`albums/${id}/match-metadata`, metadata)),

    fetchLyricsMetadata: (artist: string, title: string) => handleResponse(api.get<{ lyrics: string, source: string }>(`metadata/lyrics?artist=${encodeURIComponent(artist)}&title=${encodeURIComponent(title)}`)),

    // --- Admin: Uploads ---
    /**
     * Read the embedded tags of one audio file, without uploading it.
     *
     * Only two slices leave the browser: the head, where ID3v2 and the
     * FLAC/Ogg comment blocks live, and the tail, which is where an MP4/M4A
     * written without faststart keeps its `moov` atom. The server splices them
     * back at their real offsets using `size`, reads the tags and throws the
     * slices away. Tags it cannot find come back as an empty object.
     */
    inspectAudioTags: (file: File) => {
        const formData = new FormData();
        formData.append('size', String(file.size));
        formData.append('head', file.slice(0, INSPECT_CHUNK_BYTES), file.name);
        if (file.size > INSPECT_CHUNK_BYTES * 2) {
            formData.append('tail', file.slice(file.size - INSPECT_CHUNK_BYTES), file.name);
        }
        return handleResponse(api.post<{ tags: AudioTags }>('admin/upload/inspect', formData));
    },
    /**
     * `title` and `trackNum` name a single track, so the server only honours
     * them when `files` holds exactly one file — use them when the caller
     * already knows what the track is (an imported tracklist filling a slot),
     * and leave them out to let the file's own tags decide.
     */
    uploadTracks: (files: File[], options: { releaseSlug?: string, artistId?: string | number, artist?: string, album?: string, title?: string, trackNum?: number, onProgress?: (percent: number) => void } = {}) => {
        const formData = new FormData();
        if (options.releaseSlug) {
            formData.append('releaseSlug', options.releaseSlug);
            formData.append('type', 'release');
        }
        if (options.artistId) {
            formData.append('artistId', options.artistId.toString());
        }
        if (options.artist) {
            formData.append('artist', options.artist);
        }
        if (options.album) {
            formData.append('album', options.album);
        }
        if (options.title) {
            formData.append('title', options.title);
        }
        if (options.trackNum) {
            formData.append('trackNum', String(options.trackNum));
        }
        files.forEach(file => formData.append('files', file));
        return handleResponse(api.post('admin/upload/tracks', formData, uploadProgressConfig(options.onProgress)));
    },
    uploadCover: (file: File, releaseSlug?: string, onProgress?: (percent: number) => void) => {
        const formData = new FormData();
        formData.append('file', file);
        if (releaseSlug) {
            formData.append('releaseSlug', releaseSlug);
            formData.append('type', 'release');
        }
        return handleResponse(api.post('admin/upload/cover', formData, uploadProgressConfig(onProgress)));
    },
    uploadAdditionalArtworks: (releaseSlug: string, files: File[], onProgress?: (percent: number) => void) => {
        const formData = new FormData();
        formData.append('releaseSlug', releaseSlug);
        files.forEach(file => formData.append('files', file));
        return handleResponse(api.post<{ additional_artworks: string[] }>('admin/upload/additional-artworks', formData, uploadProgressConfig(onProgress)));
    },

    uploadTrackArtwork: (trackId: string, file: File) => {
        const formData = new FormData();
        formData.append("file", file);
        formData.append("trackId", trackId);
        return handleResponse(api.post<{ url: string }>('admin/upload/track-artwork', formData));
    },

    uploadArtistAvatar: (artistId: string, file: File) => {
        const formData = new FormData();
        formData.append('file', file);
        formData.append('artistId', artistId);
        return handleResponse(api.post('admin/upload/avatar', formData));
    },
    uploadArtistBanner: (artistId: string | number, file: File) => {
        const formData = new FormData();
        formData.append('file', file);
        formData.append('artistId', String(artistId));
        return handleResponse(api.post('admin/upload/artist-banner', formData));
    },
    uploadArtistAvatarUrl: (artistId: string | number, url: string) =>
        handleResponse(api.post('admin/upload/avatar-url', { artistId, url })),
    uploadBackgroundImage: (file: File) => {
        const formData = new FormData();
        formData.append('file', file);
        return handleResponse(api.post('admin/upload/background', formData));
    },
    uploadSiteCover: (file: File) => {
        const formData = new FormData();
        formData.append('file', file);
        return handleResponse(api.post('admin/upload/site-cover', formData));
    },
    uploadSiteLogo: (file: File) => {
        const formData = new FormData();
        formData.append('file', file);
        return handleResponse(api.post('admin/upload/site-logo', formData));
    },
    uploadPostMedia: (file: File) => {
        const formData = new FormData();
        formData.append('file', file);
        return handleResponse(api.post<{ url: string }>('admin/upload/post-media', formData));
    },
    removeBackgroundImage: () => handleResponse(api.delete('admin/upload/background')),
    removeSiteCover: () => handleResponse(api.delete('admin/upload/site-cover')),
    removeSiteLogo: () => handleResponse(api.delete('admin/upload/site-logo')),

    // --- Admin: System ---
    getListeningStats: () => handleResponse(api.get<any>('stats/library/overview')),
    triggerRescan: () => handleResponse(api.post<{ message: string }>('admin/system/rescan')),
    pruneOrphans: () => handleResponse(api.post<{ message: string }>('admin/system/prune-orphans')),
    prewarmCache: () => handleResponse(api.post<{ message: string; taskId: string }>('admin/system/prewarm-cache')),
    syncTagsToFiles: () => handleResponse(api.post<{ message: string }>('admin/system/sync-tags')),
    getTasks: () => handleResponse(api.get<any[]>('admin/tasks')),
    getRunningTasks: () => handleResponse(api.get<any[]>('admin/tasks/running')),
    uploadYouTubeCookies: (file: File) => {
        const formData = new FormData();
        formData.append('cookies', file);
        return handleResponse(api.post<{ message: string }>('admin/system/youtube-cookies', formData));
    },
    getAdminStats: (options: { mine?: boolean } = {}) => handleResponse(api.get<AdminStats>(`admin/stats${options.mine ? '?mine=true' : ''}`)),
    getBrowser: (path = '') => handleResponse(api.get<any>(`browser?path=${encodeURIComponent(path)}`)),
    deleteBrowserPath: (path: string) => handleResponse(api.delete(`browser?path=${encodeURIComponent(path)}`)),
    renameBrowserPath: (oldPath: string, newPath: string) => handleResponse(api.put("browser", { oldPath, newPath })),
    syncActivityPub: () => handleResponse(api.post('ap/sync')),
    purgeLocalFederationCache: () => handleResponse(api.delete('admin/network/local-cache')),
    getAPIHealth: () => handleResponse(api.get<any>('admin/system/health')),

    // --- AI Library Assistant ---
    aiStatus: () => handleResponse(api.get<{ configured: boolean; model: string }>('ai/status')),
    aiChat: (messages: AiChatMessage[], context?: AiContext) =>
        handleResponse(api.post<AiChatResponse>('ai/chat', { messages, context }, { timeout: 120000 })),
    aiApply: (proposalId: string, actionIds?: string[]) =>
        handleResponse(api.post<AiApplyResponse>('ai/apply', { proposalId, actionIds }, { timeout: 120000 })),

    getRelatedTracks: (trackId: string | number, limit = 5) =>
        handleResponse(api.get<Track[]>(`catalog/tracks/${trackId}/related?limit=${limit}`)),

    uploadBackup: async (file: File, onProgress?: (percent: number) => void) => {
        // Chunked upload to avoid timeouts on large files/slow connections
        const CHUNK_SIZE = 5 * 1024 * 1024; // 5MB
        const MAX_RETRIES = 3;
        const uploadId = Date.now().toString() + "-" + Math.random().toString(36).substr(2, 9);
        const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

        let uploadedBytes = 0;

        for (let i = 0; i < totalChunks; i++) {
            const start = i * CHUNK_SIZE;
            const end = Math.min(start + CHUNK_SIZE, file.size);
            const chunk = file.slice(start, end);

            const formData = new FormData();
            formData.append("uploadId", uploadId);
            formData.append("chunkIndex", i.toString());
            formData.append("chunk", chunk);

            // Retry logic with exponential backoff
            let lastError: Error | null = null;
            for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
                try {
                    await handleResponse(api.post('admin/backup/chunk', formData, {
                        timeout: 300000 // 5m per chunk
                    }));
                    lastError = null;
                    break;
                } catch (error: unknown) {
                    lastError = error instanceof Error ? error : new Error(String(error));
                    console.warn(`Chunk ${i} upload failed (attempt ${attempt + 1} of ${MAX_RETRIES}):`, lastError.message);
                    if (attempt < MAX_RETRIES - 1) {
                        // Exponential backoff: 2s, 4s, 8s
                        await new Promise(r => setTimeout(r, 2000 * Math.pow(2, attempt)));
                    }
                }
            }
            if (lastError) {
                throw new Error(`Chunk ${i + 1}/${totalChunks} failed after ${MAX_RETRIES} attempts: ${lastError.message}`);
            }

            uploadedBytes += (end - start);
            if (onProgress) {
                const percent = Math.round((uploadedBytes / file.size) * 100);
                onProgress(percent);
            }
        }

        // Finalize — longer timeout since server may take a while to assemble chunks
        return handleResponse(api.post('admin/backup/restore-chunked', { uploadId }, {
            timeout: 300000 // 5m for assembly + response
        }));
    },

    // --- Identity ---
    rotateApKeys: () => handleResponse(api.post<{ rotated: number }>('admin/system/rotate-ap-keys')),
    getSiteApIdentity: () => handleResponse(api.get<{ publicKey: string, privateKey: string, handle?: string }>('admin/system/ap-identity')),

    // --- Admin: Users ---
    getUsers: () => handleResponse(api.get<User[]>('admin/system/users')),
    getCurrentUser: () => handleResponse(api.get<User>('admin/system/me')),
    createUser: (data: Partial<User> & { password: string }) => handleResponse(api.post<User>('admin/system/users', data)),
    updateUser: (id: string, data: Partial<User>) => handleResponse(api.put<User>(`admin/system/users/${id}`, data)),
    updateUserStatus: (id: string, active: boolean) => handleResponse(api.put(`admin/system/users/${id}/status`, { active })),

    // --- Artist profile requests (listener -> admin approval) ---
    getMyArtistRequest: () => handleResponse(api.get<{ requestedAt: string | null, hasArtist: boolean }>('users/me/artist-request')),
    requestArtistProfile: () => handleResponse(api.post<{ success: boolean; autoApproved?: boolean; token?: string; artistId?: number; message?: string }>('users/me/artist-request')),
    approveArtistRequest: (userId: string | number) => handleResponse(api.post<{ artistId: number }>(`admin/system/users/${userId}/approve-artist`)),
    dismissArtistRequest: (userId: string | number) => handleResponse(api.delete(`admin/system/users/${userId}/artist-request`)),
    deleteUser: (id: string) => handleResponse(api.delete(`admin/system/users/${id}`)),
    deleteUsersBatch: (ids: (string | number)[]) =>
        handleResponse(api.delete('admin/system/users/batch', { data: { ids } })),
    resetUserPassword: (id: string, password: string) => handleResponse(api.put(`admin/system/users/${id}/password`, { password })),
    
    // --- Admin: Settings ---
    getPublicGenres: () => handleResponse(api.get<{ name: string; trackCount: number }[]>('admin/genres')),
    getAdminSettings: () => handleResponse(api.get<SiteSettings>('admin/settings')),
    updateSettings: (data: Partial<SiteSettings>) => handleResponse(api.put<SiteSettings>('admin/settings', data)),

    // --- Admin: Artist identity (ActivityPub keys per artist) ---
    getArtistIdentity: (artistId: string) =>
        handleResponse(api.get<{ publicKey: string, privateKey: string }>(`admin/artists/${artistId}/identity`)),
    refreshArtistIdentity: (artistId: string) =>
        handleResponse(api.post<{ success: boolean, inboxes: number, message: string }>(`admin/artists/${artistId}/refresh-identity`)),

    // --- Storage ---
    getStorageOverview: () => handleResponse(api.get<InstanceStorage>('admin/storage/overview')),
    recomputeStorage: () => handleResponse(api.post<RecomputeStorageResult>('admin/storage/recompute')),
    getDriveFolder: () => handleResponse(api.get<DriveFolderStatus>('admin/storage/gdrive')),
    connectDriveFolder: (folder: string, serviceAccount?: string) =>
        handleResponse(api.put<DriveFolderStatus>('admin/storage/gdrive', { folder, serviceAccount })),
    removeDriveFolder: (id: string) => handleResponse(api.delete<DriveFolderStatus>(`admin/storage/gdrive/folders/${id}`)),
    syncDriveFolder: () => handleResponse(api.post<DriveFolderStatus>('admin/storage/gdrive/sync')),
    disconnectDriveFolder: () => handleResponse(api.delete<DriveFolderStatus>('admin/storage/gdrive')),
    getSystemResources: () => handleResponse(api.get<SystemResources>('admin/system/resources')),
    checkForUpdate: () => handleResponse(api.get<UpdateCheck>('admin/system/update-check')),
    
    // --- Admin: Plugins ---
    getPlugins: () => handleResponse(api.get<any[]>('admin/system/plugins')),
    togglePlugin: (pluginId: string, enabled: boolean) => handleResponse(api.put(`admin/system/plugins/${pluginId}/toggle`, { enabled })),
    getPluginSettings: (pluginId: string) => handleResponse(api.get<Record<string, string>>(`admin/system/plugins/${pluginId}/settings`)),
    updatePluginSettings: (pluginId: string, settings: Record<string, string>) => handleResponse(api.put(`admin/system/plugins/${pluginId}/settings`, settings)),

};
