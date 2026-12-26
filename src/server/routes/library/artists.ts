import { Router, json } from "express";
import type { DatabaseService } from "../../core/database.js";
import type { AuthenticatedRequest } from "../../middleware/auth.js";
import path from "path";
import fs from "fs-extra";
import { getPlaceholderSVG } from "../../../utils/audioUtils.js";
import { resolveSafePath } from "../../../utils/fileUtils.js";
import { VisibilityGuardian, VisibilityProfile, Capability } from "../../common/visibility.js";
import type { MetadataService } from "../../modules/catalog/metadata.service.js";
import type { CatalogService } from "../../modules/catalog/catalog.service.js";
import type { DiscoveryService } from "../../modules/catalog/discovery.service.js";
import { BadRequestError, NotFoundError } from "../../common/errors.js";
import { serveCachedList, invalidateListCacheOnMutation } from "../../common/list-cache.js";
import { DRIVE_SERVICE } from "../../modules/storage/drive-constants.js";
import { SITE_ACTOR_ID } from "../../core/site-actor.js";
import type { ServiceContainer } from "../../core/container.js";

/**
 * Artists Routes — Handles artist profile discovery and content listings.
 * Refactored to separate Discovery (Read) from Catalog (Write).
 */
export function createArtistsRoutes(container: ServiceContainer): Router {
    const musicDir = container.musicDir;
    const metadataService = container.metadataService;
    const catalogService = container.catalogService;
    const discoveryService = container.discoveryService;
    const library = container.library;
    const social = container.social;
    const database = container.database;
    const publishingService: ServiceContainer['publishingService'] = (container as any).publishingService;
    const apService = container.apService;
    const router = Router();
    router.use(json());
    router.use(invalidateListCacheOnMutation);

    /**
     * GET /api/artists
     * List artists visible to the caller. Supports ?scope=instance|library|all (default: all).
     */
    router.get("/", async (req: AuthenticatedRequest, res) => {
        try {
            const isAdmin = req.isAdmin || req.isSuperUser;
            const username = req.username;
            const rawScope = String(req.query.scope || "all").toLowerCase();
            const scope: "instance" | "library" | "all" =
                rawScope === "instance" || rawScope === "library" ? rawScope : "all";

            // The response varies by access scope: admins see every artist;
            // everyone else sees public + their own + their starred, and the
            // payload also carries per-user starred/rating flags. The cache key
            // must encode all of that so users never see each other's view.
            const scopeKey = `artists:${isAdmin ? "admin" : "user"}:s${scope}:a${req.artistId ?? "-"}:u${username ?? "anon"}`;

            await serveCachedList(req, res, scopeKey, () => {
                // Fetch all artists so that we can check if they have public content
                // even if their default visibility in the artists table is 'private' (default from scanner)
                const allArtists = library.getArtists(VisibilityProfile.ALL_ACCESS);

                // 1. Determine which artists have PUBLIC formal releases
                const publicReleases = library.getReleases(VisibilityProfile.PUBLIC_STAGE);
                const formalReleaseArtistIds = new Set(
                    publicReleases.map(r => r.artist_id).filter(id => id !== null)
                );

                // 2. Determine which artists have PUBLIC library albums
                const publicAlbums = library.getAlbums(VisibilityProfile.PUBLIC_STAGE);
                const publicAlbumArtistIds = new Set(
                    publicAlbums.map(a => a.artist_id).filter(id => id !== null)
                );

                // 3. Determine which artists have PUBLIC tracks
                const publicTracks = library.getTracks(undefined, VisibilityProfile.PUBLIC_STAGE);
                const publicTrackArtistIds = new Set(
                    publicTracks.map(t => t.artist_id).filter(id => id !== null)
                );

                // 4. Determine which artists are STARRED by the user
                const starredItems = username ? social.getStarredItems(username, 'artist') : [];
                const starredArtistIds = new Set(starredItems.map((i: any) => parseInt(i.item_id, 10)).filter(id => !isNaN(id)));

                // 5. Real artwork presence (avoids returning broken/blank 1x1 PNG URLs)
                const artistIdsWithCover: Set<number> | null =
                    typeof (library as any).getArtistIdsWithCover === "function"
                        ? (library as any).getArtistIdsWithCover()
                        : null;

                const mapped = allArtists
                    .filter(artist => {
                        if (isAdmin) return true;
                        if (artist.id === SITE_ACTOR_ID) return false;
                        if (req.artistId && artist.id === req.artistId) return true;
                        if (formalReleaseArtistIds.has(artist.id)) return true;
                        if (publicAlbumArtistIds.has(artist.id)) return true;
                        if (publicTrackArtistIds.has(artist.id)) return true;
                        if (starredArtistIds.has(artist.id)) return true;
                        return false;
                    })
                    .map(a => {
                        const isReleasing = formalReleaseArtistIds.has(a.id);
                        const hasPublicContent =
                            isReleasing ||
                            publicAlbumArtistIds.has(a.id) ||
                            publicTrackArtistIds.has(a.id);
                        const isInstanceArtist =
                            a.isLibraryArtist === false ||
                            a.visibility === "public" ||
                            a.visibility === "unlisted" ||
                            hasPublicContent ||
                            (req.artistId != null && a.id === req.artistId);
                        const hasCover = artistIdsWithCover
                            ? artistIdsWithCover.has(a.id)
                            : Boolean(a.photo_path);

                        return {
                            ...a,
                            hasCover,
                            coverImage: hasCover ? `/api/artists/${a.id}/cover` : null,
                            bannerImage: a.banner_path ? `/api/artists/${a.id}/banner` : null,
                            isInstanceArtist,
                            isLibraryArtist: !isInstanceArtist,
                            isReleasing,
                            hasPublicContent,
                            starred: username ? social.isStarred(username, 'artist', String(a.id)) : false,
                            rating: username ? social.getItemRating(username, 'artist', String(a.id)) : 0
                        };
                    });

                if (scope === "instance") return mapped.filter(a => a.id !== SITE_ACTOR_ID && a.hasPublicContent);
                if (scope === "library") return mapped.filter(a => a.id !== SITE_ACTOR_ID && !a.isInstanceArtist);
                return mapped;
            });
        } catch (error) {
            console.error("Error getting artists:", error);
            res.status(500).json({ error: "Failed to fetch artists" });
        }
    });

    /**
     * POST /api/artists
     * Create a new artist profile (Admin only)
     */
    router.post("/", async (req: AuthenticatedRequest, res) => {
        if (!req.isAdmin && !req.isSuperUser) {
            return res.status(401).json({ error: "Unauthorized" });
        }
        try {
            const { name, bio, photoPath, walletAddress, externalLinks, status } = req.body;
            if (!name) {
                return res.status(400).json({ error: "Artist name is required" });
            }
            const newArtistId = library.createArtist(name, bio, photoPath, walletAddress, externalLinks, status);
            res.status(201).json({ id: newArtistId, name, bio });
        } catch (error) {
            console.error("Error creating artist:", error);
            res.status(500).json({ error: "Failed to create artist" });
        }
    });

    /**
     * PUT /api/artists/:id
     * Update an artist profile (Admin or self only)
     */
    router.put("/:id", async (req: AuthenticatedRequest, res) => {
        if (!req.username) {
            return res.status(401).json({ error: "Unauthorized" });
        }

        try {
            const id = parseInt(req.params.id);
            if (isNaN(id)) {
                return res.status(400).json({ error: "Invalid artist ID" });
            }

            const artist = library.getArtist(id);
            if (!artist) {
                return res.status(404).json({ error: "Artist not found" });
            }

            const isAdmin = req.isAdmin || req.isSuperUser;
            const isSelf = req.artistId && req.artistId === id;

            if (!isAdmin && !isSelf) {
                return res.status(403).json({ error: "Forbidden: You can only edit your own profile" });
            }

            const { name, bio, photoPath, links, postParams, walletAddress, visibility, canSell, manuallyApprovesFollowers } = req.body;
            const maf = manuallyApprovesFollowers !== undefined
                ? (manuallyApprovesFollowers === true || manuallyApprovesFollowers === 1 || manuallyApprovesFollowers === 'true')
                : undefined;

            library.updateArtist(
                id,
                name,
                bio,
                photoPath,
                links ? (typeof links === 'string' ? JSON.parse(links) : links) : undefined,
                postParams !== undefined ? (postParams === null ? null : (typeof postParams === 'string' ? JSON.parse(postParams) : postParams)) : undefined,
                walletAddress,
                visibility,
                maf
            );

            // Sales verification is an admin trust decision: artists must not be
            // able to enable selling on their own profile.
            if (canSell !== undefined && (req.isAdmin || req.isRootAdmin)) {
                library.setArtistCanSell(id, canSell === true || canSell === 'true' || canSell === 1);
            }

            const updated = library.getArtist(id);
            res.json(updated);

            // Name, bio, links and avatar are the actor's `name`, `summary`,
            // `attachment` and `icon`: remote servers cache all of it and refresh
            // only when an actor `Update` arrives. Announced after the response,
            // and never allowed to fail the edit the artist just saved.
            if (apService) {
                apService.broadcastActorUpdate(id)
                    .then(({ inboxes }) => console.log(`🔄 [AP] Profile change for artist ${id} announced to ${inboxes} inbox(es)`))
                    .catch(e => console.error(`❌ [AP] Failed to announce profile change for artist ${id}:`, e));
            }
        } catch (error) {
            console.error("Error updating artist:", error);
            res.status(500).json({ error: "Failed to update artist" });
        }
    });

    /**
     * GET /api/artists/starred
     * Get user's starred artists
     */
    router.get("/starred", async (req: AuthenticatedRequest, res: any) => {
        if (!req.username) return res.status(401).json({ error: "Unauthorized" });
        try {
            const starredItems = social.getStarredItems(req.username, 'artist');
            // Return IDs for easy lookup
            res.json(starredItems.map((i: any) => i.item_id));
        } catch (error) {
            console.error("Error getting starred artists:", error);
            res.status(500).json({ error: "Failed to fetch starred artists" });
        }
    });

    /**
     * GET /api/artists/:id
     */
    router.get("/:id", (req: AuthenticatedRequest, res) => {
        try {
            const param = req.params.id;
            let artist;

            if (/^-?\d+$/.test(param)) {
                artist = library.getArtist(parseInt(param, 10));
            } else {
                artist = library.getArtistBySlug(param);
            }

            if (!artist) {
                return res.status(404).json({ error: "Artist not found" });
            }

             const isAdmin = req.isAdmin || req.isSuperUser || (req.artistId && req.artistId === artist.id);
             const username = req.username;
 
             // Get formal releases (visible to everyone if public)
             const formalReleases = library.getReleasesByArtist(artist.id, isAdmin ? VisibilityProfile.ALL_ACCESS : VisibilityProfile.PUBLIC_STAGE, artist.name);
             const publicFormalReleases = formalReleases.filter(r => r.visibility === 'public' || r.visibility === 'unlisted');
 
             // Get all library albums (non-formal releases) - fetch with ALL_ACCESS if we need to filter starred items, or just PUBLIC_STAGE otherwise
             const allLibraryAlbums = library.getAlbumsByArtist(artist.id, VisibilityProfile.ALL_ACCESS, artist.name);
 
             // Get starred items for user to enable visibility override
             const starredAlbums = username ? social.getStarredItems(username, 'album') : [];
             const starredAlbumIds = new Set(starredAlbums.map((i: any) => parseInt(i.item_id, 10)).filter(id => !isNaN(id)));
 
             const starredTracks = username ? social.getStarredItems(username, 'track') : [];
             const starredTrackIds = new Set(starredTracks.map((i: any) => parseInt(i.item_id, 10)).filter(id => !isNaN(id)));
 
             const allArtistTracks = library.getTracksByArtist(artist.id, VisibilityProfile.ALL_ACCESS, artist.name);
             const starredTrackAlbumIds = new Set(
                 allArtistTracks.filter(t => starredTrackIds.has(t.id)).map(t => t.album_id).filter(id => id !== null)
             );
 
             // Filter library albums based on visibility and starred status
             const libraryAlbums = allLibraryAlbums.filter(album => {
                 if (isAdmin) return true;
                 if (album.visibility === 'public' || album.visibility === 'unlisted') return true;
                 if (req.userId && album.owner_id === req.userId) return true;
                 if (starredAlbumIds.has(album.id)) return true;
                 if (starredTrackAlbumIds.has(album.id)) return true;
                 return false;
             });
 
             // Filter loose tracks based on visibility and starred status
             const looseTracks = allArtistTracks.filter(track => {
                 if (track.album_id) return false; // not loose track
                 if (isAdmin) return true;
                 const trackVisibility = (track as any).visibility || (track.service === DRIVE_SERVICE ? 'private' : 'public');
                 if (trackVisibility === 'public' || trackVisibility === 'unlisted') return true;
                 if (req.userId && (track as any).owner_id === req.userId) return true;
                 if (starredTrackIds.has(track.id)) return true;
                 return false;
             });
 
             const hasCover = Boolean(
                 artist.photo_path ||
                 formalReleases.some(r => r.cover_path) ||
                 allLibraryAlbums.some(a => a.cover_path) ||
                 allArtistTracks.some(t => t.external_artwork)
             );
             const isInstanceArtist =
                 artist.isLibraryArtist === false ||
                 artist.visibility === "public" ||
                 artist.visibility === "unlisted" ||
                 publicFormalReleases.length > 0 ||
                 libraryAlbums.some(a => a.visibility === "public" || a.visibility === "unlisted") ||
                 (req.artistId != null && req.artistId === artist.id);

             const mappedLooseTracks = looseTracks.map(t => ({
                 ...t,
                 artistId: t.artist_id,
                 albumId: t.album_id,
                 artistName: t.artist_name || artist.name,
                 path: t.file_path,
             }));

             res.json({
                 ...artist,
                 hasCover,
                 coverImage: hasCover ? `/api/artists/${artist.id}/cover` : null,
                 bannerImage: artist.banner_path ? `/api/artists/${artist.id}/banner` : null,
                 isInstanceArtist,
                 isLibraryArtist: !isInstanceArtist,
                 releases: publicFormalReleases.map(r => ({ ...r, coverImage: r.cover_path })),
                 albums: libraryAlbums.map(a => ({ ...a, coverImage: a.cover_path })),
                 tracks: mappedLooseTracks,
                 starred: req.username ? social.isStarred(req.username, 'artist', String(artist.id)) : false,
                 rating: req.username ? social.getItemRating(req.username, 'artist', String(artist.id)) : 0
             });
         } catch (error) {
             console.error("Error getting artist:", error);
             res.status(500).json({ error: "Failed to fetch artist" });
         }
     });

    /**
     * GET /api/artists/:id/banner
     * Serve the custom page-header banner image for an artist
     */
    router.get("/:id/banner", (req, res) => {
        try {
            const param = req.params.id;
            let artist;
            if (/^-?\d+$/.test(param)) {
                artist = library.getArtist(parseInt(param, 10));
            } else {
                artist = library.getArtistBySlug(param);
            }

            if (!artist || !artist.banner_path) {
                return res.status(404).json({ error: "No banner image" });
            }

            if (artist.banner_path.startsWith('http')) {
                return res.redirect(artist.banner_path);
            }

            const bannerPath = path.join(musicDir, artist.banner_path);
            if (fs.existsSync(bannerPath)) {
                return res.sendFile(path.resolve(bannerPath), { maxAge: 86400000 });
            }

            return res.status(404).json({ error: "Banner file not found" });
        } catch (e) {
            res.status(500).send("Error loading banner");
        }
    });

    /**
     * GET /api/artists/:id/cover
     */
    router.get("/:id/cover", (req, res) => {
        try {
            const param = req.params.id;
            let artist;
            if (/^-?\d+$/.test(param)) {
                artist = library.getArtist(parseInt(param, 10));
            } else {
                artist = library.getArtistBySlug(param);
            }

            let photoPathToUse = artist?.photo_path;
            
            // Fallback: If no custom artist photo, try to find cover art from their releases, albums, or tracks
            if (artist && !photoPathToUse) {
                // 1. Try formal releases
                const releases = library.getReleasesByArtist(artist.id, VisibilityProfile.ALL_ACCESS);
                const releaseWithCover = releases.find(r => r.cover_path);
                if (releaseWithCover) {
                    photoPathToUse = releaseWithCover.cover_path;
                } else {
                    // 2. Try library albums
                    const albums = library.getAlbumsByArtist(artist.id, VisibilityProfile.ALL_ACCESS);
                    const albumWithCover = albums.find(a => a.cover_path);
                    if (albumWithCover) {
                        photoPathToUse = albumWithCover.cover_path;
                    } else {
                        // 3. Try tracks
                        const tracks = library.getTracksByArtist(artist.id, VisibilityProfile.ALL_ACCESS);
                        const trackWithCover = tracks.find(t => t.external_artwork);
                        if (trackWithCover) {
                            photoPathToUse = trackWithCover.external_artwork;
                        }
                    }
                }
            }
            
            if (photoPathToUse) {
                if (photoPathToUse.startsWith('http')) {
                    return res.redirect(photoPathToUse);
                }
                
                let photoPath = "";
                if (photoPathToUse === "/api/settings/logo") {
                    const assetsDir = path.join(musicDir, "assets");
                    if (fs.existsSync(assetsDir)) {
                        const files = fs.readdirSync(assetsDir);
                        const logoFile = files.find(f => f.startsWith("site-logo."));
                        if (logoFile) photoPath = path.join(assetsDir, logoFile);
                    }
                } else if (photoPathToUse === "/api/settings/cover") {
                    const assetsDir = path.join(musicDir, "assets");
                    if (fs.existsSync(assetsDir)) {
                        const files = fs.readdirSync(assetsDir);
                        const coverFile = files.find(f => f.startsWith("site-cover."));
                        if (coverFile) photoPath = path.join(assetsDir, coverFile);
                    }
                } else {
                    photoPath = resolveSafePath(musicDir, photoPathToUse) || "";
                }

                if (photoPath && fs.existsSync(photoPath)) {
                    return res.sendFile(path.resolve(photoPath), { maxAge: 86400000 });
                }
            }
            
            // Fallback to website/tunecamp.jpg (JPEG is supported by Mastodon!)
            const defaultJpgPath = path.join(process.cwd(), "website", "tunecamp.jpg");
            if (fs.existsSync(defaultJpgPath)) {
                res.setHeader("Content-Type", "image/jpeg");
                res.setHeader("Cache-Control", "public, max-age=86400");
                return res.sendFile(path.resolve(defaultJpgPath));
            }
            
            // Second fallback: 1x1 transparent PNG
            const transparentPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
            res.setHeader("Content-Type", "image/png");
            res.setHeader("Cache-Control", "public, max-age=86400");
            res.send(transparentPng);
        } catch (e) {
            res.status(500).send("Error loading cover");
        }
    });

    /**
     * POST /api/artists/:id/star
     */
    router.post("/:id/star", async (req: AuthenticatedRequest, res) => {
        if (!req.username) return res.status(401).json({ error: "Unauthorized" });
        const id = parseInt(req.params.id);
        
        const artist = library.getArtist(id);
        if (!artist) return res.status(404).json({ error: "Artist not found" });

        if (req.context && !VisibilityGuardian.can(req.context, Capability.VIEW_PRIVATE_LIBRARY)) {
            // Same rule as GET /: whatever a listener can see in the list, they can favorite
            const isPublic = artist.visibility === 'public' || artist.visibility === 'unlisted'
                || library.getReleasesByArtist(artist.id, VisibilityProfile.PUBLIC_STAGE).length > 0
                || library.getAlbumsByArtist(artist.id, VisibilityProfile.PUBLIC_STAGE).length > 0
                || library.getTracksByArtist(artist.id, VisibilityProfile.PUBLIC_STAGE).length > 0;
            if (!isPublic) {
                return res.status(403).json({ error: "You can only favorite public artists" });
            }
        }

        social.starItem(req.username, 'artist', String(id));
        res.json({ success: true, starred: true });
    });

    /**
     * DELETE /api/artists/:id/star
     */
    router.delete("/:id/star", async (req: AuthenticatedRequest, res) => {
        if (!req.username) return res.status(401).json({ error: "Unauthorized" });
        const id = parseInt(req.params.id);
        social.unstarItem(req.username, 'artist', String(id));
        res.json({ success: true, starred: false });
    });

    /**
     * GET /api/artists/:id/posts
     */
    router.get("/:id/posts", async (req: AuthenticatedRequest, res) => {
        try {
            const param = req.params.id;
            let artist;

            if (/^-?\d+$/.test(param)) {
                artist = library.getArtist(parseInt(param, 10));
            } else {
                artist = library.getArtistBySlug(param);
            }

            if (!artist) return res.status(404).json({ error: "Artist not found" });

            const isAdmin = (req as any).isAdmin === true;
            const profile = isAdmin ? VisibilityProfile.ALL_ACCESS : VisibilityProfile.PUBLIC_STAGE;
            const posts = social.getPostsByArtist(artist.id, profile);
            
            const mappedPosts = posts.map(p => ({
                ...p,
                artistId: p.artist_id,
                createdAt: p.created_at,
                publishedAt: p.published_at,
                updatedAt: p.created_at, // fallback
                artistName: artist.name,
                artistSlug: artist.slug,
                artistPhoto: artist.photo_path
            }));
            
            res.json(mappedPosts);

        } catch (error) {
            console.error("Error getting artist posts:", error);
            res.status(500).json({ error: "Failed to get artist posts" });
        }
    });

    // Resolve an artist by numeric id or slug
    const resolveArtist = (param: string) =>
        /^-?\d+$/.test(param) ? library.getArtist(parseInt(param, 10)) : library.getArtistBySlug(param);

    // Owner = the artist themselves (artistId match) or any admin
    const canManageArtist = (req: AuthenticatedRequest, artistId: number) =>
        req.isAdmin || req.isSuperUser || (req.artistId != null && Number(req.artistId) === Number(artistId));

    /**
     * GET /api/artists/:id/events
     * Public list of upcoming events (admins/owner see past events too).
     */
    router.get("/:id/events", (req: AuthenticatedRequest, res) => {
        try {
            const artist = resolveArtist(req.params.id);
            if (!artist) return res.status(404).json({ error: "Artist not found" });
            const showAll = canManageArtist(req, artist.id);
            res.json(social.getEventsByArtist(artist.id, !showAll));
        } catch (error) {
            console.error("Error getting artist events:", error);
            res.status(500).json({ error: "Failed to get events" });
        }
    });

    /**
     * POST /api/artists/:id/events
     * Create a live event (owner/admin). Optionally announce it to the Fediverse.
     */
    router.post("/:id/events", async (req: AuthenticatedRequest, res) => {
        try {
            const artist = resolveArtist(req.params.id);
            if (!artist) return res.status(404).json({ error: "Artist not found" });
            if (!canManageArtist(req, artist.id)) return res.status(403).json({ error: "Not authorized for this artist" });

            const { title, event_date, venue, city, country, ticket_url, description, announce } = req.body;
            if (!title || !event_date) {
                return res.status(400).json({ error: "title and event_date are required" });
            }

            const id = social.createEvent(artist.id, { title, event_date, venue, city, country, ticket_url, description });

            // Federate as a post announcement (reuses the proven posts → ActivityPub pipeline)
            if (announce && publishingService) {
                try {
                    const when = new Date(event_date).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
                    const where = [venue, city, country].filter(Boolean).join(", ");
                    const lines = [
                        `🎤 **${artist.name}** live: ${title}`,
                        `📅 ${when}${where ? ` — 📍 ${where}` : ""}`,
                        description ? `\n${description}` : "",
                        ticket_url ? `\n🎟️ Tickets: ${ticket_url}` : "",
                    ].filter(Boolean);
                    const postId = social.createPost(artist.id, lines.join("\n"), 'public', `Live: ${title}`, where || undefined);
                    publishingService.syncPost(postId).catch(e => console.error("Failed to federate event post:", e));
                } catch (e) {
                    console.error("Failed to build event announcement:", e);
                }
            }

            res.status(201).json(social.getEvent(id));
        } catch (error) {
            console.error("Error creating artist event:", error);
            res.status(500).json({ error: "Failed to create event" });
        }
    });

    /**
     * PUT /api/artists/:id/events/:eventId
     * Update a live event (owner/admin).
     */
    router.put("/:id/events/:eventId", (req: AuthenticatedRequest, res) => {
        try {
            const artist = resolveArtist(req.params.id);
            if (!artist) return res.status(404).json({ error: "Artist not found" });
            if (!canManageArtist(req, artist.id)) return res.status(403).json({ error: "Not authorized for this artist" });

            const eventId = parseInt(req.params.eventId, 10);
            const existing = social.getEvent(eventId);
            if (!existing || existing.artist_id !== artist.id) return res.status(404).json({ error: "Event not found" });

            const { title, event_date, venue, city, country, ticket_url, description } = req.body;
            if (!title || !event_date) return res.status(400).json({ error: "title and event_date are required" });

            social.updateEvent(eventId, { title, event_date, venue, city, country, ticket_url, description });
            res.json(social.getEvent(eventId));
        } catch (error) {
            console.error("Error updating artist event:", error);
            res.status(500).json({ error: "Failed to update event" });
        }
    });

    /**
     * DELETE /api/artists/:id/events/:eventId
     * Delete a live event (owner/admin).
     */
    router.delete("/:id/events/:eventId", (req: AuthenticatedRequest, res) => {
        try {
            const artist = resolveArtist(req.params.id);
            if (!artist) return res.status(404).json({ error: "Artist not found" });
            if (!canManageArtist(req, artist.id)) return res.status(403).json({ error: "Not authorized for this artist" });

            const eventId = parseInt(req.params.eventId, 10);
            const existing = social.getEvent(eventId);
            if (!existing || existing.artist_id !== artist.id) return res.status(404).json({ error: "Event not found" });

            social.deleteEvent(eventId);
            res.json({ message: "Event deleted" });
        } catch (error) {
            console.error("Error deleting artist event:", error);
            res.status(500).json({ error: "Failed to delete event" });
        }
    });

    /**
     * POST /api/artists/:id/repair-links
     * Internal tool to fix tracks/albums not linked to their artist record
     */
    router.post("/:id/repair-links", async (req: AuthenticatedRequest, res) => {
        if (!req.isAdmin && !req.isSuperUser) return res.status(403).json({ error: "Forbidden" });
        
        const id = parseInt(req.params.id);
        const artist = library.getArtist(id);
        if (!artist) return res.status(404).json({ error: "Artist not found" });

        console.log(`🔧 [Repair] Repairing links for artist: ${artist.name} (#${artist.id})`);
        const results = library.repairArtistLinks(artist.id, artist.name);
        
        res.json({ 
            success: true, 
            message: `Linked ${results.tracks} tracks and ${results.albums} albums to artist ${artist.name}`,
            ...results
        });
    });

    /**
     * DELETE /api/artists/:id
     * Delete artist and un-link their content (Admin only)
     */
    router.delete("/:id", async (req: AuthenticatedRequest, res) => {
        if (!req.isAdmin && !req.isSuperUser) return res.status(403).json({ error: "Forbidden" });
        
        const id = parseInt(req.params.id);
        const artist = library.getArtist(id);
        if (!artist) return res.status(404).json({ error: "Artist not found" });

        try {
            // Check if artist has releases, albums, or tracks
            const libraryAlbums = library.getAlbumsByArtist(id, VisibilityProfile.ALL_ACCESS);
            const formalReleases = library.getReleasesByArtist(id, VisibilityProfile.ALL_ACCESS);
            const tracks = library.getTracksByArtist(id, VisibilityProfile.ALL_ACCESS);

            if (libraryAlbums.length > 0 || formalReleases.length > 0 || tracks.length > 0) {
                return res.status(400).json({ 
                    error: "Cannot delete artist: they still have associated content. Un-link or delete content first.",
                    counts: { albums: libraryAlbums.length, releases: formalReleases.length, tracks: tracks.length }
                });
            }

            // Check if artist is associated with a user account
            try {
                const user = (database as any).db.prepare("SELECT username FROM admin WHERE artist_id = ?").get(id);
                if (user) {
                    return res.status(400).json({ error: "Cannot delete artist: they are associated with a user account." });
                }
            } catch (e) {
                console.error("Error checking user association:", e);
            }

            library.deleteArtist(id);
            res.json({ success: true, message: `Artist ${artist.name} deleted` });

        } catch (error) {
            console.error("Error deleting artist:", error);
            res.status(500).json({ error: "Failed to delete artist" });
        }
    });

    return router;
}
