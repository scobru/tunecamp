import { Router, json } from "express";
import type { DatabaseService } from "../../core/database.js";
import type { ScannerService } from "../../modules/catalog/scanner.service.js";
import type { PublishingService } from "../../modules/publishing/publishing.service.js";
import type { AuthService } from "../../modules/auth/auth.service.js";
import { wrapAsync } from "../../middleware/error-handling.js";
import { VisibilityGuardian, VisibilityProfile, Capability, UserRole } from "../../common/visibility.js";
import { canDownloadAlbum, createDownloadAccessLookups, downloadDenialError } from "../../common/download-access.js";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../common/errors.js";
import { serveCachedList, invalidateListCacheOnMutation } from "../../common/list-cache.js";
import path from "path";
import fs from "fs-extra";
import { getPlaceholderSVG } from "../../../utils/audioUtils.js";
import { resolveSafePath } from "../../../utils/fileUtils.js";
import { resolveReleaseDir } from "../../common/release-dir.js";

interface CreateReleaseBody {
    title: string;
    artistName?: string;
    artistId?: number;
    artist_id?: number;
    /** Admin/Manager only: assign the owning user account for this release. */
    owner_id?: number | null;
    date?: string;
    description?: string;
    track_ids?: number[];
    type?: 'album' | 'single' | 'liveset' | 'podcast';
    year?: number;
    license?: string;
    visibility?: 'public' | 'private' | 'unlisted';
    price?: number;
    priceUsdc?: number;
    currency?: 'ETH' | 'USD' | 'USDC' | 'USDT';
    externalLinks?: string;
    coverPath?: string;
    albumArtist?: string;
    productType?: string;
    product_type?: string;
    podcastAuthor?: string;
    podcast_author?: string;
    podcastEmail?: string;
    podcast_email?: string;
    podcastCategory?: string;
    podcast_category?: string;
    podcastExplicit?: boolean | number;
    podcast_explicit?: boolean | number;
}

import type { ServiceContainer } from "../../core/container.js";

/**
 * Publishing gate: only Managers/Root Admins, or Curators linked to an artist
 * profile, may create or manage formal releases. Listeners (role 'user') are
 * consumers and are rejected even if a stale artist_id is on their account.
 */
function canPublish(req: any): boolean {
    return VisibilityGuardian.canPublishContent({
        userId: req.userId,
        artistId: req.artistId,
        role: req.role
    });
}

/**
 * Per-item ownership gate for a release. Centralizes the owner/artist check so
 * a Listener promoted to Artist can manage releases linked to their artist
 * profile even when an admin/import created them without an explicit owner.
 */
function canManageRelease(req: any, release: { owner_id?: number | null; artist_id?: number | null }): boolean {
    return VisibilityGuardian.canManageItem(
        { userId: req.userId, artistId: req.artistId, role: req.role },
        release
    );
}

/**
 * The release category lives on the `type` column (album | single | ep | liveset | podcast).
 * `product_type` (music | podcast) is kept as a derived field for backward compatibility
 * with the podcast RSS feeds and the Subsonic podcast channel. This keeps both in sync
 * regardless of which one a caller supplies.
 */
function syncReleaseCategory(data: { type?: string; product_type?: string; productType?: string }): void {
    const productType = data.product_type ?? data.productType;
    // If the caller marks this as a podcast via either field, normalize both.
    if (data.type === 'podcast' || productType === 'podcast') {
        data.type = 'podcast';
        data.product_type = 'podcast';
    } else if (data.type !== undefined) {
        // A non-podcast type was set explicitly → it can't be a podcast product.
        data.product_type = 'music';
    } else if (productType !== undefined) {
        data.product_type = 'music';
    }
}

/**
 * Release Routes — Orchestrates the creation and management of formal releases.
 * These are separated from the raw scanned library tracks.
 */
export function createReleaseRouter(container: ServiceContainer): Router {
    const scanner = container.scannerService;
    const publishing = container.publishingService;
    const auth = container.authService;
    const musicDir = container.musicDir;
    const library = container.library;
    const social = container.social;
    const database = container.database;
    // Commercial gate for the ZIP route (see common/download-access.ts).
    const downloadLookups = createDownloadAccessLookups({
        library,
        identity: (container as any).identity,
        integration: (container as any).integration,
    });
    const router = Router();
    router.use(json());
    router.use(invalidateListCacheOnMutation);

    /** Artists with can_sell disabled publish free releases only: price fields
     *  are stripped here so the catalog never advertises a Buy button that
     *  checkout (which enforces the same flag) would refuse. */
    function stripPricesIfNotSellable(artistId: number | null | undefined, body: any): void {
        if (!artistId || typeof database.getArtistSimple !== 'function') return;
        const artist: any = database.getArtistSimple(artistId);
        if (artist && artist.can_sell === 0) {
            body.price = 0;
            body.priceUsdc = 0;
            body.price_usdc = 0;
            body.price_usdt = 0;
        }
    }

    /**
     * GET /api/releases
     * Returns all releases the user is allowed to see.
     */
    router.get("/", wrapAsync(async (req: any, res: any) => {
        try {
            const isAdmin = req.isAdmin || req.isSuperUser;
            const username = req.username;
            // Admins see all; logged-in users see public + their own + starred; anon sees public.
            // Varies by role, userId, and username (for per-user starred/rating flags).
            const scopeKey = `releases:${isAdmin ? "admin" : "user"}:u${req.userId ?? "anon"}:n${username ?? "anon"}`;

            await serveCachedList(req, res, scopeKey, () => {
                const starredItems = username && social?.getStarredItems ? social.getStarredItems(username, "album") : [];
                const starredSet = new Set<string>(starredItems.map((i: any) => String(i.item_id)));
                const ratingsMap = username && social?.getItemRatings ? social.getItemRatings(username, "album") : null;

                let releases: any[] = [];
                if (isAdmin) {
                    // For Admins and Super Users, return ALL formal releases (including drafts/private)
                    releases = library.getReleases(VisibilityProfile.ALL_ACCESS).map(r => ({ ...r, is_formal_release: true }));
                } else if (req.userId) {
                    // For logged-in users, merge their own releases with public ones.
                    // "Own" means either owned (owner_id) or linked to their artist
                    // profile (artist_id) — a release created by an admin/import for
                    // an artist may carry artist_id without an explicit owner_id, so
                    // both lookups are needed to mirror the "My Music" view (admin.ts).
                    const ownedFormalReleases = library.getReleasesByOwner(req.userId, VisibilityProfile.ALL_ACCESS).map(r => ({ ...r, is_formal_release: true }));

                    const seenIds = new Set(ownedFormalReleases.map(r => r.id));
                    releases = [...ownedFormalReleases];

                    if (req.artistId) {
                        const artistReleases = library.getReleasesByArtist(req.artistId, VisibilityProfile.ALL_ACCESS).map(r => ({ ...r, is_formal_release: true }));
                        for (const r of artistReleases) {
                            if (!seenIds.has(r.id)) {
                                releases.push(r);
                                seenIds.add(r.id);
                            }
                        }
                    }

                    const publicReleases = library.getReleases(VisibilityProfile.PUBLIC_STAGE).map(r => ({ ...r, is_formal_release: true }));
                    for (const r of publicReleases) {
                        if (!seenIds.has(r.id)) {
                            releases.push(r);
                            seenIds.add(r.id);
                        }
                    }

                    if (starredSet.size > 0 && typeof library.getRelease === "function") {
                        for (const rawId of starredSet) {
                            const numericId = parseInt(rawId, 10);
                            if (isNaN(numericId) || seenIds.has(numericId)) continue;
                            const starredRelease = library.getRelease(numericId);
                            if (!starredRelease) continue;
                            // Only expose starred releases the caller is allowed to see
                            // (public/unlisted, or their own/artist-linked).
                            if (
                                starredRelease.visibility !== "private" ||
                                starredRelease.owner_id === req.userId ||
                                (req.artistId && starredRelease.artist_id === req.artistId)
                            ) {
                                releases.push({ ...starredRelease, is_formal_release: true });
                                seenIds.add(starredRelease.id);
                            }
                        }
                    }
                } else {
                    // For anonymous users, only show public formal releases
                    releases = library.getReleases(VisibilityProfile.PUBLIC_STAGE).map(r => ({ ...r, is_formal_release: true }));
                }
                return releases.map((r: any) => ({
                    ...r,
                    coverImage: r.coverImage ?? r.cover_path,
                    starred: username
                        ? (starredSet.has(String(r.id)) || Boolean(social?.isStarred?.(username, "album", String(r.id))))
                        : false,
                    rating: username
                        ? (ratingsMap?.get(String(r.id)) ?? social?.getItemRating?.(username, "album", String(r.id)) ?? 0)
                        : 0,
                }));
            });
        } catch (error) {
            console.error("Error getting releases:", error);
            res.status(500).json({ error: "Failed to fetch releases" });
        }
    }));

    /**
     * POST /api/admin/releases
     * Create a new formal release (Admin/Artist only)
     */
    router.post("/", wrapAsync(async (req: any, res: any) => {
        if (!canPublish(req)) throw new ForbiddenError("Unauthorized");
        if (!req.isAdmin && !req.isActive) throw new ForbiddenError("Account not active");

        const body = req.body as CreateReleaseBody;
        if (!body.title) throw new BadRequestError("Title is required");

        // Keep the release category (type) and the legacy product_type in sync.
        syncReleaseCategory(body);

        stripPricesIfNotSellable(body.artist_id || body.artistId, body);

        // Owner assignment: by default a release is owned by its creator. Managers/
        // Root Admins may instead assign it to another user account (owner_id) so that
        // user can manage/edit it (canManageItem gates on owner_id). Non-privileged
        // callers can never reassign ownership — their release is always their own.
        const canAssignOwner = req.context
            ? VisibilityGuardian.can(req.context, Capability.MANAGE_ALL_CONTENT)
            : false;
        const requestedOwnerId =
            body.owner_id === undefined || body.owner_id === null || body.owner_id === ("" as any)
                ? null
                : Number(body.owner_id);
        const resolvedOwnerId = canAssignOwner && requestedOwnerId != null && !Number.isNaN(requestedOwnerId)
            ? requestedOwnerId
            : (req.userId || null);

        // Prevent rapid duplicate creation (double-submission prevention)
        const checkArtistId = body.artist_id || body.artistId || null;
        const checkOwnerId = req.userId || null;
        if (checkArtistId || checkOwnerId) {
            let recentReleases: any[] = [];
            if (checkArtistId && typeof library.getReleasesByArtist === 'function') {
                recentReleases = library.getReleasesByArtist(checkArtistId, VisibilityProfile.ALL_ACCESS);
            } else if (checkOwnerId && typeof library.getReleasesByOwner === 'function') {
                recentReleases = library.getReleasesByOwner(checkOwnerId, VisibilityProfile.ALL_ACCESS);
            }

            const duplicate = recentReleases.find(r => {
                if (r.title.toLowerCase() !== body.title.toLowerCase()) return false;
                if (!r.created_at) return false;
                // Support both SQLite 'YYYY-MM-DD HH:MM:SS' and ISO formats
                const createdTime = Date.parse(r.created_at.replace(" ", "T"));
                return !isNaN(createdTime) && (Date.now() - createdTime) < 10000; // 10-second threshold
            });

            if (duplicate) {
                console.log(`🛡️ [Releases] Blocked duplicate release creation in rapid succession for "${body.title}"`);
                return res.status(201).json(duplicate); // Return the existing release instead of duplicating
            }
        }

        const slug = body.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "release";
        
        let newReleaseId: number;

        try {
            newReleaseId = database.transaction(() => {
                const rid = library.createRelease({
                    title: body.title,
                    slug: slug,
                    artist_id: body.artist_id || body.artistId || null,
                    owner_id: resolvedOwnerId,
                    date: body.date || new Date().toISOString(),
                    description: body.description || null,
                    type: body.type || 'album',
                    year: body.year || new Date().getFullYear(),
                    license: body.license || null,
                    visibility: body.visibility || 'private',
                    price: body.price || 0,
                    price_usdc: body.priceUsdc || 0,
                    currency: body.currency || 'ETH',
                    external_links: body.externalLinks || null,
                    cover_path: body.coverPath || null,
                    status: 'draft',
                    published_at: null,
                    published_to_zen: false,
                    published_to_ap: false,
                    is_public: false,
                    is_release: true,
                    album_artist: body.albumArtist || null,
                    genre: "Release",
                    download: null,
                    product_type: body.product_type || body.productType || 'music',
                    podcast_author: body.podcast_author || body.podcastAuthor || null,
                    podcast_email: body.podcast_email || body.podcastEmail || null,
                    podcast_category: body.podcast_category || body.podcastCategory || null,
                    podcast_explicit: body.podcast_explicit || body.podcastExplicit || 0
                });

                if (body.track_ids && body.track_ids.length > 0) {
                    library.syncReleaseTracks(rid, body.track_ids);
                }

                return rid;
            });

            const createdRelease = library.getRelease(newReleaseId);
            if (createdRelease && createdRelease.visibility === 'public') {
                await publishing.syncRelease(newReleaseId).catch(e => console.error("Sync failed:", e));
            }
            res.status(201).json(createdRelease);
        } catch (error) {
            console.error("Error creating release:", error);
            res.status(500).json({ error: "Failed to create release" });
        }
    }));

    /**
     * GET /api/releases/:id
     */
    router.get("/:id", wrapAsync(async (req: any, res: any) => {
        const idParam = req.params.id;
        let release;

        if (/^\d+$/.test(idParam)) {
            release = library.getRelease(parseInt(idParam, 10));
        } else {
            release = library.getReleaseBySlug(idParam);
        }

        if (!release) throw new NotFoundError("Release not found");

        const tracks = library.getReleaseTracks(release.id);
        
        const mappedTracks = tracks.map(t => ({
            ...t,
            starred: req.username ? social.isStarred(req.username, 'track', String(t.id)) : false,
            rating: req.username ? social.getItemRating(req.username, 'track', String(t.id)) : 0
        }));

        res.json({
            ...release,
            tracks: mappedTracks,
            starred: req.username ? social.isStarred(req.username, 'album', String(release.id)) : false,
            rating: req.username ? social.getItemRating(req.username, 'album', String(release.id)) : 0
        });
    }));

    /**
     * GET /api/releases/:id/download (ZIP)
     *
     * Free-download endpoint for a whole release. The webapp links here for
     * releases (`album.download === 'free'`); without this route the request
     * fell through to the SPA catch-all and returned a blank page instead of a
     * file. Mirrors the album ZIP route but resolves either a numeric id or a
     * slug (the frontend uses `slug || id`).
     */
    router.get("/:id/download", wrapAsync(async (req: any, res: any) => {
        const param = req.params.id as string;
        let release: any;
        if (/^\d+$/.test(param)) {
            release = library.getRelease(parseInt(param, 10)) || library.getAlbum(parseInt(param, 10));
        } else {
            release = library.getReleaseBySlug(param) || library.getAlbumBySlug(param);
        }
        if (!release) throw new NotFoundError("Release not found");

        const isPrivileged = req.isAdmin || req.isSuperUser || (release.owner_id != null && release.owner_id === req.userId);
        if (!isPrivileged && release.visibility === 'private') {
            throw new ForbiddenError("Access denied");
        }

        const decision = canDownloadAlbum(
            release,
            req.context || { role: UserRole.GUEST },
            downloadLookups,
            { code: typeof req.query.code === "string" ? req.query.code : null }
        );
        if (!decision.allowed) throw downloadDenialError(decision.reason);

        const tracks = library.getReleaseTracks(release.id);
        if (!tracks || tracks.length === 0) throw new NotFoundError("No tracks found");

        // Only local audio files can be bundled; streaming/linked tracks
        // (null or http(s) paths) have no on-disk payload to zip.
        const localTracks = tracks.filter((t: any) =>
            t.file_path &&
            !t.file_path.startsWith('http://') &&
            !t.file_path.startsWith('https://')
        );
        if (localTracks.length === 0) throw new NotFoundError("No downloadable audio files for this release");

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(release.title || 'release')}.zip"`);

        const archiver = (await import('archiver')).default;
        const archive = archiver('zip', { zlib: { level: 9 }, statConcurrency: 50 });

        archive.on('warning', (err: any) => {
            if (err.code === 'ENOENT') {
                console.warn(`[Releases] Missing file skipped in ZIP: ${err.message}`);
            } else {
                throw err;
            }
        });

        archive.pipe(res);

        for (const track of localTracks) {
            const trackPath = path.join(musicDir, track.file_path as string);
            archive.file(trackPath, { name: path.basename(trackPath) });
        }
        await archive.finalize();
    }));

    /**
     * GET /api/releases/:id/cover
     */
    router.get("/:id/cover", wrapAsync(async (req: any, res: any) => {
        try {
            const param = req.params.id as string;
            let releaseId: number;
            
            // Handle external metadata covers if requested via ext: prefix
            // (Used by Search and Discovery components)
            if (param.startsWith("ext:")) {
                // Search for external metadata if metadata service was available here
                // For now, return placeholder or fallback
                const svg = getPlaceholderSVG("No Cover");
                res.setHeader("Content-Type", "image/svg+xml");
                return res.send(svg);
            }

            let release = null;
            if (/^\d+$/.test(param)) {
                const releaseId = parseInt(param, 10);
                release = library.getRelease(releaseId) || library.getAlbum(releaseId);
            } else {
                release = library.getReleaseBySlug(param) || library.getAlbumBySlug(param);
            }
            
            let releaseCoverPath = release?.cover_path;
            
            // Fallback: if the release doesn't have an explicit cover_path, check if any of its tracks has one
            if (release && !releaseCoverPath) {
                const releaseTracks = (database as any).getReleaseTracks ? library.getReleaseTracks(release.id) : library.getTracksByAlbum(release.id);
                const trackWithCover = releaseTracks.find((t: any) => t.external_artwork || t.externalArtwork);
                if (trackWithCover) {
                    releaseCoverPath = (trackWithCover as any).external_artwork || (trackWithCover as any).externalArtwork;
                }
            }

            if (releaseCoverPath) {
                if (releaseCoverPath.startsWith('http')) {
                    return res.redirect(releaseCoverPath);
                }
                const coverPath = resolveSafePath(musicDir, releaseCoverPath);
                if (coverPath && await fs.pathExists(coverPath)) {
                    return res.sendFile(path.resolve(coverPath), { maxAge: 0 });
                }
            }
            
            const svg = getPlaceholderSVG(release?.title || "No Cover");
            res.setHeader("Content-Type", "image/svg+xml");
            res.setHeader("Cache-Control", "public, max-age=3600");
            return res.send(svg);
        } catch (e) {
            console.error("Error loading release cover:", e);
            res.status(500).send("Error loading cover");
        }
    }));

    /**
     * GET /api/releases/:id/artwork/:filename
     * Serves additional artwork booklet images, with path traversal checks.
     */
    router.get("/:id/artwork/:filename", wrapAsync(async (req: any, res: any) => {
        try {
            const param = req.params.id as string;
            const filename = req.params.filename as string;

            // Basic validation to prevent directory traversal
            if (filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
                throw new BadRequestError("Invalid filename");
            }

            let release = null;
            if (/^\d+$/.test(param)) {
                const releaseId = parseInt(param, 10);
                release = library.getRelease(releaseId) || library.getAlbum(releaseId);
            } else {
                release = library.getReleaseBySlug(param) || library.getAlbumBySlug(param);
            }

            if (!release) {
                throw new NotFoundError("Release not found");
            }

            // The files are placed in: musicDir/releases/<slug>/artwork/<filename>
            const artworkPath = path.join(resolveReleaseDir(musicDir, release.slug), "artwork", filename);
            if (await fs.pathExists(artworkPath)) {
                return res.sendFile(path.resolve(artworkPath), { maxAge: 86400000 });
            }

            throw new NotFoundError("Artwork not found");
        } catch (e) {
            console.error("Error loading additional artwork:", e);
            if (e instanceof BadRequestError || e instanceof NotFoundError) {
                res.status(e.statusCode).json({ error: e.message });
            } else {
                res.status(500).send("Error loading additional artwork");
            }
        }
    }));

    /**
     * PUT /api/admin/releases/:id
     */
    router.put("/:id", wrapAsync(async (req: any, res: any) => {
        if (!canPublish(req)) throw new ForbiddenError("Unauthorized");

        const id = parseInt(req.params.id);
        const release = library.getRelease(id);
        if (!release) throw new NotFoundError("Release not found");

        if (!canManageRelease(req, release)) throw new ForbiddenError("Access denied");

        const body = req.body;

        // Keep the release category (type) and the legacy product_type in sync.
        syncReleaseCategory(body);

        stripPricesIfNotSellable(body.artist_id ?? body.artistId ?? release.artist_id, body);

        database.transaction(() => {
            library.updateRelease(id, body);
            if (body.track_ids) {
                library.syncReleaseTracks(id, body.track_ids);
            }
        });

        if (body.visibility === 'public' || release.visibility === 'public') {
            await publishing.syncRelease(id).catch(e => console.error("Sync failed:", e));
        }

        res.json({ success: true, message: "Release updated" });
    }));

    /**
     * DELETE /api/admin/releases/:id
     */
    router.delete("/:id", wrapAsync(async (req: any, res: any) => {
        if (!canPublish(req)) throw new ForbiddenError("Unauthorized");

        const id = parseInt(req.params.id);
        const release = library.getRelease(id);
        if (!release) throw new NotFoundError("Release not found");

        if (!canManageRelease(req, release)) throw new ForbiddenError("Access denied");

        try {
            if (release.published_to_ap) {
                await publishing.unpublishReleaseFromAP(release);
            }
            
            library.deleteRelease(id);
            res.json({ success: true, message: "Release deleted" });
        } catch (error) {
            console.error("Error deleting release:", error);
            res.status(500).json({ error: "Failed to delete release" });
        }
    }));

    /**
     * POST /api/releases/:id/report
     * Submit a report for a release.
     */
    router.post("/:id/report", wrapAsync(async (req: any, res: any) => {
        const releaseId = parseInt(req.params.id);
        const release = library.getRelease(releaseId);
        if (!release) throw new NotFoundError("Release not found");

        const { reason, details, name, email } = req.body;
        if (!reason) {
            throw new BadRequestError("Reason is required");
        }

        const reporterId = req.userId || null;

        const reportId = database.createReport({
            reporter_id: reporterId,
            reporter_name: name || null,
            reporter_email: email || null,
            release_id: releaseId,
            reason,
            details: details || null
        });

        res.json({ success: true, reportId });
    }));

    return router;
}
