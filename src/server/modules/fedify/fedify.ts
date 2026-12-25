import crypto from "crypto";
import { createFederation, Person, Endpoints, CryptographicKey, Follow, Accept, Undo, Announce, Service, Note, Like, Image, Create, Audio, Article, Move, Delete, Update } from "@fedify/fedify";
import { BetterSqliteKvStore } from "./fedify-kv.js";
import { createSafeFederationLoaders, isSsrfBlockedError } from "./safe-loader.js";
import { isLocalOrigin } from "./inbox-guard.js";
import { renderApMarkdown } from "../../common/ap-markdown.js";
import type { DatabaseService } from "../../core/database.js";
import type { ServerConfig } from "../../core/config.js";
import { Temporal } from "@js-temporal/polyfill";
import { VisibilityProfile } from "../../common/visibility.js";
import { getSiteHandle, isSiteHandle, SITE_ACTOR_ID } from "../../core/site-actor.js";

export function createFedify(dbService: DatabaseService, config: ServerConfig) {
    const db = dbService.db;
    const kv = new BetterSqliteKvStore(db);

    const getAuthenticatedLoader = async (ctx: any, localHandle?: string) => {
        try {
            const identifier = localHandle || getSiteHandle(dbService);
            return await ctx.getDocumentLoader({ identifier });
        } catch (e: any) {
            console.warn(`⚠️ Failed to get authenticated document loader for ${localHandle || getSiteHandle(dbService)}:`, e.message);
            return ctx.documentLoader;
        }
    };

    // Persist a remote actor's profile (name/avatar/inbox) so followers render with
    // their real identity in the dashboard instead of showing up as "Unknown".
    const cacheFollowerActor = (actor: any) => {
        const uri = actor?.id?.toString();
        if (!uri) return;
        try {
            dbService.upsertRemoteActor({
                uri,
                type: actor instanceof Person ? 'Person' : 'Service',
                username: actor.preferredUsername?.toString() || null,
                name: actor.name?.toString() || null,
                summary: (actor as any).summary?.toString() || null,
                icon_url: (actor as any).icon?.id?.toString() || (actor as any).icon?.toString() || null,
                inbox_url: actor.inboxId?.toString() || null,
                outbox_url: actor.outboxId?.toString() || null,
            });
        } catch (e: any) {
            console.warn(`⚠️ Failed to cache follower actor ${uri}:`, e?.message);
        }
    };

    // Only fall back from an authenticated document load to an unauthenticated one
    // when the remote rejected the signed request — never retry an SSRF-blocked or
    // timed-out URL (which previously doubled timeout probes to ~21s).
    const loadWithFallback = async <T>(authLoad: () => Promise<T>, fallbackLoad: () => Promise<T>): Promise<T | null> => {
        try {
            const primary = await authLoad();
            if (primary != null) return primary;
        } catch (error) {
            if (isSsrfBlockedError(error)) return null;
        }
        try {
            return await fallbackLoad();
        } catch {
            return null;
        }
    };

    const federation = createFederation<void>({
        kv,
        ...createSafeFederationLoaders(kv, () => dbService.getSetting("publicUrl") || config.publicUrl),
    });

    federation.setNodeInfoDispatcher("/nodeinfo/2.1", async (ctx) => {
        const publicUrl = dbService.getSetting("publicUrl") || config.publicUrl;
        const baseUrl = publicUrl ? new URL(publicUrl) : ctx.url;
        const siteHandle = getSiteHandle(dbService);
        return {
            software: {
                name: "tunecamp",
                version: { major: 2, minor: 0, patch: 1 },
                homepage: new URL("/", baseUrl),
            },
            protocols: ["activitypub"],
            usage: {
                users: { total: 0 },
                localPosts: 0,
                localComments: 0,
            },
            metadata: {
                // Expose the site-actor URI so remote TuneCamp instances can
                // resolve our instance actor when bare-domain WebFinger guesses
                // miss (discoverSiteActor fallback via getActorIdFromNodeInfo).
                actorId: new URL(`/users/${siteHandle}`, baseUrl).href,
                nodeName: dbService.getSetting("siteName") || config.siteName || "TuneCamp",
            },
        };
    });

    // Validates actor handles: @slug@domain
    federation.setActorDispatcher("/users/{handle}", async (ctx, handle) => {
        let name: string | null = null;
        let summary: string | null = null;
        let publicKey: string | null = null;
        let icon: URL | undefined;
        let type: 'Person' | 'Service' = 'Person';
        let slug = handle;
        let alsoKnownAs: string[] | null = null;
        let movedTo: string | null = null;
        let manuallyApprovesFollowers = false;

        if (isSiteHandle(handle, dbService)) {
            name = dbService.getSetting("siteName") || config.siteName || "TuneCamp Instance";
            summary = dbService.getSetting("siteDescription") || "Tunecamp Federation Actor";
            publicKey = dbService.getSetting("site_public_key") || null;
            type = 'Service';
        } else {
            const artist = dbService.isArtistLinkedToUserBySlug(handle) ? dbService.getArtistBySlug(handle) : null;
            if (artist) {
                name = artist.name;
                summary = artist.bio || "";
                publicKey = artist.public_key || null;
                slug = artist.slug;
                alsoKnownAs = artist.also_known_as || null;
                movedTo = artist.moved_to || null;
                manuallyApprovesFollowers = !!(artist as any).manually_approves_followers;
            } else {
                // Phase 4: Fall back to regular user account
                const user = dbService.getUserByUsername(handle);
                if (!user?.ap_public_key) return null;
                name = user.username;
                summary = "";
                publicKey = user.ap_public_key;
                slug = user.username;
            }
        }

        const publicUrl = dbService.getSetting("publicUrl") || config.publicUrl;
        const baseUrl = publicUrl ? new URL(publicUrl) : ctx.url;

        // Check for keys
        let cryptoKey: crypto.webcrypto.CryptoKey | undefined;
        if (publicKey) {
            try {
                const pubKeyObj = crypto.createPublicKey(publicKey);
                cryptoKey = await crypto.webcrypto.subtle.importKey(
                    "spki",
                    pubKeyObj.export({ format: "der", type: "spki" }),
                    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
                    true,
                    ["verify"]
                );
            } catch (e) {
                console.error(`Failed to import public key for ${handle}:`, e);
            }
        }

        const actorOptions = {
            id: new URL(`/users/${slug}`, baseUrl),
            preferredUsername: slug,
            name: name,
            summary: summary,
            inbox: new URL(`/users/${slug}/inbox`, baseUrl),
            outbox: new URL(`/users/${slug}/outbox`, baseUrl),
            followers: new URL(`/users/${slug}/followers`, baseUrl),
            following: new URL(`/users/${slug}/following`, baseUrl),
            icon: new Image({ url: new URL(`/api/artists/${slug}/cover`, baseUrl) }),
            image: new Image({ url: new URL(`/api/artists/${slug}/cover`, baseUrl) }),
            url: new URL(isSiteHandle(handle, dbService) ? "/" : `/@${slug}`, baseUrl),
            endpoints: new Endpoints({
                sharedInbox: new URL("/inbox", baseUrl)
            }),
            publicKey: cryptoKey ? new CryptographicKey({
                id: new URL(`/users/${slug}#main-key`, baseUrl),
                owner: new URL(`/users/${slug}`, baseUrl),
                publicKey: cryptoKey
            }) : undefined,
            aliases: alsoKnownAs && alsoKnownAs.length > 0 ? alsoKnownAs.map(uri => new URL(uri)) : undefined,
            successor: movedTo ? new URL(movedTo) : undefined,
            manuallyApprovesFollowers,
        };

        return type === 'Service' ? new Service(actorOptions) : new Person(actorOptions);
    })
        .setKeyPairsDispatcher(async (ctx, handle) => {
            let publicKey: string | null = null;
            let privateKeyStr: string | null = null;

            if (isSiteHandle(handle, dbService)) {
                publicKey = dbService.getSetting("site_public_key") || null;
                privateKeyStr = dbService.getSetting("site_private_key") || null;
            } else {
                const artist = dbService.isArtistLinkedToUserBySlug(handle) ? dbService.getArtistBySlug(handle) : null;
                if (artist) {
                    publicKey = artist.public_key || null;
                    privateKeyStr = artist.private_key || null;
                } else {
                    // Phase 4: regular user account
                    const user = dbService.getUserByUsername(handle);
                    if (!user?.ap_public_key) return [];
                    publicKey = user.ap_public_key;
                    privateKeyStr = user.ap_private_key || null;
                }
            }

            if (!privateKeyStr || !publicKey) return [];

            const privKeyObj = crypto.createPrivateKey(privateKeyStr);
            const pubKeyObj = crypto.createPublicKey(publicKey);

            const privateKey = await crypto.webcrypto.subtle.importKey(
                "pkcs8",
                privKeyObj.export({ format: "der", type: "pkcs8" }),
                { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
                true,
                ["sign"]
            );

            const publicKeyObj = await crypto.webcrypto.subtle.importKey(
                "spki",
                pubKeyObj.export({ format: "der", type: "spki" }),
                { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
                true,
                ["verify"]
            );

            return [{ privateKey, publicKey: publicKeyObj }];
        });

    // Object Dispatcher for Audio - provides structured track metadata
    federation.setObjectDispatcher(Audio, "/audio/{id}", async (ctx, { id }) => {
        const track = dbService.getTrack(Number(id));
        if (!track) return null;
        
        const artist = dbService.getArtist(track.artist_id || 0);
        const publicUrl = dbService.getSetting("publicUrl") || config.publicUrl;
        const baseUrl = publicUrl ? new URL(publicUrl) : ctx.url;

        return new Audio({
            id: ctx.getObjectUri(Audio, { id }),
            name: track.title,
            duration: track.duration ? Temporal.Duration.from({ seconds: Math.floor(track.duration) }) : undefined,
            url: new URL(`/api/tracks/${track.id}/stream`, baseUrl),
            mediaType: "audio/mpeg",
            attribution: artist ? new URL(`/users/${artist.slug}`, baseUrl) : undefined,
            // Use the track's own cover, which falls back to the album cover (and
            // then a placeholder) when the track has no artwork of its own — instead
            // of always advertising the artist avatar.
            icon: new Image({
                url: new URL(`/api/tracks/${track.id}/cover`, baseUrl),
                mediaType: "image/jpeg"
            })
        });
    });

    // Outbox Dispatcher - allows other instances to fetch historical content
    federation.setOutboxDispatcher("/users/{handle}/outbox", async (ctx, handle, cursor) => {
        const isSite = isSiteHandle(handle, dbService);
        const artist = isSite ? null : dbService.getArtistBySlug(handle);
        if (!artist && !isSite) return null;

        let activities: any[] = [];
        const publicUrl = dbService.getSetting("publicUrl") || config.publicUrl;
        const baseUrl = publicUrl ? new URL(publicUrl) : ctx.url;

        if (artist) {
            // Get public releases
            const releases = dbService.getReleasesByArtist(artist.id, VisibilityProfile.PUBLIC_STAGE);
            
            // Get public posts
            const posts = dbService.getPostsByArtist(artist.id, VisibilityProfile.PUBLIC_STAGE);

            // Fetch tracks for all releases
            const releaseIds = releases.map(r => r.id);
            const allTracks = dbService.getTracksByAlbumIds(releaseIds);
            const tracksByRelease = new Map<number, any[]>();
            for (const track of allTracks) {
                if (!track.album_id) continue;
                if (!tracksByRelease.has(track.album_id)) tracksByRelease.set(track.album_id, []);
                tracksByRelease.get(track.album_id)!.push(track);
            }

            // Combine and create Fedify activities
            for (const release of releases) {
                const tracks = tracksByRelease.get(release.id) || [];
                const published = release.published_at || release.created_at;
                const albumUrl = new URL(`/releases/${release.slug}`, baseUrl);
                
                // If we have tracks, we can emit an Audio object for the first track
                // as a primary object, or use MusicAlbum (but Audio is better supported for playback)
                if (tracks.length > 0) {
                    const mainTrack = tracks[0];
                    activities.push(new Create({
                        id: new URL(`/ap/activity/release/${release.slug}`, baseUrl),
                        actor: new URL(`/users/${artist.slug}`, baseUrl),
                        published: published ? Temporal.Instant.fromEpochMilliseconds(new Date(published).getTime()) : undefined,
                        to: new URL("https://www.w3.org/ns/activitystreams#Public"),
                        object: new Audio({
                            id: ctx.getObjectUri(Audio, { id: String(mainTrack.id) }),
                            name: `${release.title} - ${mainTrack.title}`,
                            duration: mainTrack.duration ? Temporal.Duration.from({ seconds: Math.floor(mainTrack.duration) }) : undefined,
                            url: new URL(`/api/tracks/${mainTrack.id}/stream`, baseUrl),
                            mediaType: "audio/mpeg",
                            attribution: new URL(`/users/${artist.slug}`, baseUrl),
                            // Inherit the album cover when the track has no artwork
                            // of its own (track-cover → album-cover → placeholder).
                            icon: new Image({
                                url: new URL(`/api/tracks/${mainTrack.id}/cover`, baseUrl),
                                mediaType: "image/jpeg"
                            })
                        })
                    }));
                } else {
                    // Fallback to Note if no tracks found
                    activities.push(new Create({
                        id: new URL(`/ap/activity/release/${release.slug}`, baseUrl),
                        actor: new URL(`/users/${artist.slug}`, baseUrl),
                        published: published ? Temporal.Instant.fromEpochMilliseconds(new Date(published).getTime()) : undefined,
                        to: new URL("https://www.w3.org/ns/activitystreams#Public"),
                        object: new Note({
                            id: new URL(`/ap/note/release/${release.slug}`, baseUrl),
                            content: `<p>New release available: <a href="${albumUrl}">${release.title}</a></p>`,
                            url: albumUrl,
                            published: published ? Temporal.Instant.fromEpochMilliseconds(new Date(published).getTime()) : undefined,
                            attribution: new URL(`/users/${artist.slug}`, baseUrl),
                        })
                    }));
                }
            }

            for (const post of posts) {
                const published = post.published_at || post.created_at;

                const fedifyAttachments: any[] = [];
                const imageRegex = /!\[([^\]]*)\]\(([^)]+)\)/g;
                let match;
                while ((match = imageRegex.exec(post.content)) !== null) {
                    const alt = match[1];
                    let urlStr = match[2];
                    if (urlStr.startsWith('/')) {
                        urlStr = `${baseUrl}${urlStr}`;
                    }
                    try {
                        const parsedUrl = new URL(urlStr);
                        const ext = urlStr.split('.').pop()?.toLowerCase() || '';
                        let mediaType = 'image/jpeg';
                        if (ext === 'png') mediaType = 'image/png';
                        else if (ext === 'webp') mediaType = 'image/webp';
                        else if (ext === 'gif') mediaType = 'image/gif';
                        else if (ext === 'avif') mediaType = 'image/avif';

                        fedifyAttachments.push(new Image({
                            url: parsedUrl,
                            mediaType: mediaType,
                            name: alt || undefined
                        }));
                    } catch (e) {
                        console.error("Invalid URL in post markdown for Fedify attachment:", urlStr, e);
                    }
                }

                // Images federate as attachments (Mastodon strips inline <img>); drop the
                // image markdown from the body so other software doesn't render it twice.
                const body = fedifyAttachments.length > 0
                    ? post.content.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
                    : post.content;
                let contentHtml = renderApMarkdown(body);
                if (post.title) {
                    contentHtml = `<h2>${post.title}</h2>` +
                        (post.summary ? `<p><em>${post.summary}</em></p><hr>` : "") +
                        contentHtml;
                }

                activities.push(new Create({
                    id: new URL(`/ap/activity/post/${post.slug}`, baseUrl),
                    actor: new URL(`/users/${artist.slug}`, baseUrl),
                    published: published ? Temporal.Instant.fromEpochMilliseconds(new Date(published).getTime()) : undefined,
                    to: new URL("https://www.w3.org/ns/activitystreams#Public"),
                    object: new Article({
                        id: new URL(`/ap/article/post/${post.slug}`, baseUrl),
                        name: post.title || undefined,
                        summary: post.summary || undefined,
                        content: contentHtml,
                        url: new URL(`/artists/${artist.slug}?post=${post.slug}`, baseUrl),
                        published: published ? Temporal.Instant.fromEpochMilliseconds(new Date(published).getTime()) : undefined,
                        attribution: new URL(`/users/${artist.slug}`, baseUrl),
                        attachments: fedifyAttachments.length > 0 ? fedifyAttachments : undefined,
                    })
                }));
            }
        }

        // Sort by date descending
        activities.sort((a, b) => {
            const aTime = a.published ? a.published.epochMilliseconds : 0;
            const bTime = b.published ? b.published.epochMilliseconds : 0;
            return bTime - aTime;
        });

        return {
            items: activities,
        };
    });

    // Followers dispatcher
    federation.setFollowersDispatcher("/users/{handle}/followers", async (ctx, handle, cursor) => {
        let artistId: number;
        if (isSiteHandle(handle, dbService)) {
            artistId = SITE_ACTOR_ID;
        } else {
            const artist = dbService.getArtistBySlug(handle);
            if (!artist) return null;
            artistId = artist.id;
        }
        const followers = dbService.getFollowers(artistId);
        return {
            // Skip followers whose inbox could not be resolved yet — `new URL('')`
            // throws and would break the whole followers collection response.
            items: followers
                .filter(f => f.inbox_uri)
                .map(f => ({
                    id: new URL(f.actor_uri),
                    inboxId: new URL(f.inbox_uri)
                })),
        };
    });

    // Following dispatcher (always empty for artists)
    federation.setFollowingDispatcher("/users/{handle}/following", async (ctx, handle, cursor) => {
        return {
            items: [],
        };
    });

    const getLocalOrigins = (ctx?: any): string[] => {
        const origins: string[] = [];
        const configured = dbService.getSetting("publicUrl") || config.publicUrl;
        if (configured) origins.push(configured);
        if (ctx?.origin) origins.push(ctx.origin);
        return origins;
    };

    // Inbox listeners for handling Follow/Unfollow activities
    federation
        .setInboxListeners("/users/{handle}/inbox", "/inbox")
        .on(Follow, async (ctx, follow) => {
            if (follow.objectId == null) return;
            const localOrigins = getLocalOrigins(ctx);
            if (isLocalOrigin(follow.actorId?.toString(), localOrigins)) {
                console.warn(`⛔ Ignoring inbound Follow claiming local actor: ${follow.actorId?.toString()}`);
                return;
            }

            const parsed = ctx.parseUri(follow.objectId);
            if (parsed?.type !== "actor") return;

            const handle = parsed.identifier;
            const isSite = isSiteHandle(handle, dbService);

            const docLoader = await getAuthenticatedLoader(ctx, isSite ? getSiteHandle(dbService) : handle);
            const follower = await loadWithFallback(
                () => follow.getActor({ documentLoader: docLoader }),
                () => follow.getActor(ctx),
            );

            // Derive the follower URI even when the actor document could not be
            // fetched — `Follow.actorId` is always present — so a transient network
            // failure never silently drops the follow (which previously required the
            // remote to re-send the request, and left nothing to recover on restart).
            const followerUri = follower?.id?.toString() || follow.actorId?.toString();
            if (!followerUri || isLocalOrigin(followerUri, localOrigins)) {
                console.warn(`⚠️ Follow for ${handle} received with missing or local actor URI; ignoring.`);
                return;
            }
            const followerInbox = follower?.inboxId?.toString() || "";
            const sharedInbox = follower?.endpoints?.sharedInbox?.toString();

            const outcome = handleFollowActivity(dbService, handle, isSite, followerUri, followerInbox, sharedInbox, follower, cacheFollowerActor);
            if (!outcome || !outcome.autoAccept) return;

            if (outcome.follower) {
                await ctx.sendActivity(
                    { handle: outcome.handle },
                    outcome.follower,
                    new Accept({ actor: follow.objectId, object: follow }),
                ).catch(e => console.warn(`⚠️ Failed to send Accept to ${followerUri}:`, e?.message));
            } else {
                console.warn(`⚠️ Follower ${followerUri} accepted for ${outcome.handle}, but Accept not sent (actor unresolved).`);
            }
        })
        .on(Accept, async (ctx, accept) => {
            // Handle Accept from a Relay
            const localOrigins = getLocalOrigins(ctx);
            if (isLocalOrigin(accept.actorId?.toString(), localOrigins)) return;
            const docLoader = await getAuthenticatedLoader(ctx, getSiteHandle(dbService));
            const actor = await loadWithFallback(
                () => accept.getActor({ documentLoader: docLoader }),
                () => accept.getActor(ctx),
            );
            if (isLocalOrigin(actor?.id?.toString(), localOrigins)) return;
            handleAcceptActivity(dbService, actor);
        })
        .on(Announce, async (ctx, announce) => {
            const localOrigins = getLocalOrigins(ctx);
            if (isLocalOrigin(announce.actorId?.toString(), localOrigins)) {
                console.warn(`⛔ Ignoring inbound Announce claiming local actor: ${announce.actorId?.toString()}`);
                return;
            }
            try {
                const objectUri = announce.objectId?.toString();
                if (objectUri && dbService.getApNote(objectUri)) {
                    const docLoader = await getAuthenticatedLoader(ctx, getSiteHandle(dbService));
                    const actor = await loadWithFallback(
                        () => announce.getActor({ documentLoader: docLoader }),
                        () => announce.getActor(ctx),
                    );
                    if (isLocalOrigin(actor?.id?.toString(), localOrigins)) return;
                    handleAnnounceBoost(dbService, objectUri, announce.id?.toString(), actor);
                    return;
                }
            } catch (e) {
                console.error("❌ Error processing Announce boost:", e);
            }

            // This is where "Discovery" happens via Relay or Federating Instances
            try {
                const docLoader = await getAuthenticatedLoader(ctx, getSiteHandle(dbService));
                const object = await loadWithFallback(
                    () => announce.getObject({ documentLoader: docLoader }),
                    () => announce.getObject(ctx),
                );
                if (!(object instanceof Note) && !(object instanceof Audio)) return;

                const author = await loadWithFallback(
                    () => (object as any).getAttribution({ documentLoader: docLoader }),
                    () => (object as any).getAttribution(ctx),
                );
                if (!author) return;

                await handleAnnounceDiscovery(dbService, object, author, localOrigins);
            } catch (e) {
                console.error("❌ Error processing Announce:", e);
            }
        })
        .on(Like, async (ctx, like) => {
            const localOrigins = getLocalOrigins(ctx);
            if (isLocalOrigin(like.actorId?.toString(), localOrigins)) return;
            const objectUri = like.objectId?.toString();
            if (!objectUri) return;

            const note = dbService.getApNote(objectUri);
            if (!note) {
                console.log(`⚠️ Received Like for unknown object: ${objectUri}`);
                return;
            }

            const artist = note.artist_id ? dbService.getArtist(note.artist_id) : null;
            const docLoader = await getAuthenticatedLoader(ctx, artist?.slug || getSiteHandle(dbService));
            const actor = await loadWithFallback(
                () => like.getActor({ documentLoader: docLoader }),
                () => like.getActor(ctx),
            );
            if (isLocalOrigin(actor?.id?.toString(), localOrigins)) return;
            handleLikeActivity(dbService, objectUri, like.id?.toString(), actor);
        })
        .on(Undo, async (ctx, undo) => {
            const localOrigins = getLocalOrigins(ctx);
            if (isLocalOrigin(undo.actorId?.toString(), localOrigins)) return;
            const docLoader = await getAuthenticatedLoader(ctx, getSiteHandle(dbService));
            const object = await loadWithFallback(
                () => undo.getObject({ documentLoader: docLoader }),
                () => undo.getObject(ctx),
            );

            if (object instanceof Follow) {
                const follow = object;
                if (follow.objectId == null) return;

                const parsed = ctx.parseUri(follow.objectId);
                if (parsed?.type !== "actor") return;

                const handle = parsed.identifier;
                const isSite = isSiteHandle(handle, dbService);
                if (!isSite && !dbService.getArtistBySlug(handle)) return;

                const docLoaderFollow = await getAuthenticatedLoader(ctx, isSite ? getSiteHandle(dbService) : handle);
                const unfollower = await loadWithFallback(
                    () => undo.getActor({ documentLoader: docLoaderFollow }),
                    () => undo.getActor(ctx),
                );
                const unfollowerUri = unfollower?.id?.toString();
                if (isLocalOrigin(unfollowerUri, localOrigins)) return;
                handleUndoFollow(dbService, handle, isSite, unfollowerUri);
            } else if (object instanceof Like) {
                const like = object;
                const objectUri = like.objectId?.toString();
                if (!objectUri) return;
                const note = dbService.getApNote(objectUri);
                if (!note) return;

                const artist = note.artist_id ? dbService.getArtist(note.artist_id) : null;
                const docLoaderLike = await getAuthenticatedLoader(ctx, artist?.slug || getSiteHandle(dbService));
                const actor = await loadWithFallback(
                    () => undo.getActor({ documentLoader: docLoaderLike }),
                    () => undo.getActor(ctx),
                );
                const actorUri = actor?.id?.toString();
                if (isLocalOrigin(actorUri, localOrigins)) return;
                handleUndoLike(dbService, objectUri, actorUri);
            } else if (object instanceof Announce) {
                const announce = object;
                const objectUri = announce.objectId?.toString();
                if (!objectUri || !dbService.getApNote(objectUri)) return;

                const docLoaderAnnounce = await getAuthenticatedLoader(ctx, getSiteHandle(dbService));
                const actor = await loadWithFallback(
                    () => undo.getActor({ documentLoader: docLoaderAnnounce }),
                    () => undo.getActor(ctx),
                );
                const actorUri = actor?.id?.toString();
                if (isLocalOrigin(actorUri, localOrigins)) return;
                handleUndoAnnounce(dbService, objectUri, actorUri);
            }
        })
        .on(Create, async (ctx, create) => {
            // Without this listener, normal posts (a Create wrapping a Note/Article) from
            // remote accounts a local artist follows are delivered to the inbox and then
            // silently dropped — they never reach `remote_content`, so they never show up
            // in the "following"/"all" timeline. Mirror the logic of the legacy manual
            // inbox in routes/network/activitypub.ts, which only the /api/ap mount could
            // reach and so never ran for real federation traffic.
            try {
                const localOrigins = getLocalOrigins(ctx);
                const actorUri = create.actorId?.toString();
                if (!actorUri) return;
                if (
                    isLocalOrigin(actorUri, localOrigins) ||
                    isLocalOrigin(create.objectId?.toString(), localOrigins) ||
                    isLocalOrigin(create.id?.toString(), localOrigins)
                ) {
                    console.warn(`⛔ Ignoring inbound Create claiming local actor or object: actor=${actorUri}`);
                    return;
                }
                // Never dereference a cross-origin object IRI: handleCreateActivity rejects
                // cross-origin objects anyway, so fetching them would only act as an SSRF sink.
                if (create.objectId && !sameOrigin(create.objectId.toString(), actorUri)) {
                    return;
                }
                const docLoader = await getAuthenticatedLoader(ctx, getSiteHandle(dbService));
                const object = await loadWithFallback(
                    () => create.getObject({ documentLoader: docLoader }),
                    () => create.getObject(ctx),
                );
                if (!object) return;

                const actor = await loadWithFallback(
                    () => create.getActor({ documentLoader: docLoader }),
                    () => create.getActor(ctx),
                );
                await handleCreateActivity(dbService, object as any, actorUri, actor, create.id?.toString(), cacheFollowerActor, localOrigins);
            } catch (e) {
                console.error("❌ Error processing Create:", e);
            }
        })
        .on(Move, async (ctx, move) => {
            try {
                const localOrigins = getLocalOrigins(ctx);
                const oldActorUri = move.actorId?.toString();
                const newActorUri = move.targetId?.toString();

                if (!oldActorUri || !newActorUri) {
                    console.warn("⚠️ Received Move activity without actor or target ID.");
                    return;
                }
                if (isLocalOrigin(oldActorUri, localOrigins) || isLocalOrigin(newActorUri, localOrigins)) {
                    console.warn(`⛔ Ignoring inbound Move involving local actor: ${oldActorUri} -> ${newActorUri}`);
                    return;
                }

                console.log(`📥 Received Move activity via Fedify: ${oldActorUri} is moving to ${newActorUri}`);

                // 1. Fetch the target actor (new profile) to verify the backlink (alsoKnownAs/aliases)
                const documentLoader = await getAuthenticatedLoader(ctx, getSiteHandle(dbService));
                const newActor = await move.getTarget({ documentLoader }).catch(() => null);

                if (!newActor || !(newActor instanceof Person || newActor instanceof Service)) {
                    console.warn(`⚠️ Move verification failed: target ${newActorUri} is not a valid Actor or could not be loaded.`);
                    return;
                }

                // 2. Read aliases from the new actor
                const aliases: string[] = [];
                for await (const alias of newActor.getAliases({ documentLoader })) {
                    if (alias.id) {
                        aliases.push(alias.id.toString());
                    }
                }

                handleMoveActivity(dbService, oldActorUri, newActorUri, newActor, aliases);
            } catch (e) {
                console.error("❌ Error processing Move activity:", e);
            }
        })
        .on(Delete, async (ctx, del) => {
            try {
                const localOrigins = getLocalOrigins(ctx);
                handleDeleteObject(dbService, del.objectId?.toString(), del.actorId?.toString(), localOrigins);
            } catch (e) {
                console.error("❌ Error processing Delete:", e);
            }
        })
        .on(Update, async (ctx, update) => {
            try {
                const localOrigins = getLocalOrigins(ctx);
                const actorUri = update.actorId?.toString();
                if (!actorUri) return;
                if (
                    isLocalOrigin(actorUri, localOrigins) ||
                    isLocalOrigin(update.objectId?.toString(), localOrigins)
                ) {
                    console.warn(`⛔ Ignoring inbound Update claiming local actor or object: actor=${actorUri}`);
                    return;
                }
                if (update.objectId && !sameOrigin(update.objectId.toString(), actorUri)) {
                    return;
                }
                const docLoader = await getAuthenticatedLoader(ctx, getSiteHandle(dbService));
                const object = await loadWithFallback(
                    () => update.getObject({ documentLoader: docLoader }),
                    () => update.getObject(ctx),
                );
                if (!object) return;

                let author: any = null;
                if (object instanceof Note || object instanceof Article || object instanceof Audio) {
                    author = await loadWithFallback(
                        () => update.getActor({ documentLoader: docLoader }),
                        () => update.getActor(ctx),
                    );
                }
                await handleUpdateObject(dbService, object, actorUri, author, cacheFollowerActor, localOrigins);
            } catch (e) {
                console.error("❌ Error processing Update:", e);
            }
        });

    return federation;
}

/**
 * True when both URIs live on the same server. A signed activity proves who sent
 * it, not who wrote the object it carries: an object (or a claimed author) on
 * another origin must not be filed under, or edited/deleted by, the sender.
 */
export function sameOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
    try {
        return !!a && !!b && new URL(a).origin === new URL(b).origin;
    } catch {
        return false;
    }
}

/**
 * When an ActivityPub object carries explicit `attributedTo` IRIs, every one of
 * them must match the verified activity actor. Prevents a sender on a shared
 * server (or with a forged object payload) from attributing content to a
 * different actor than the one that signed the activity.
 */
export function matchesActorAttribution(object: any, actorUri: string | null | undefined): boolean {
    if (!object || !actorUri) return false;
    const ids: string[] = [];
    if (Array.isArray(object.attributionIds) && object.attributionIds.length > 0) {
        for (const id of object.attributionIds) {
            if (id) ids.push(id.toString());
        }
    } else if (object.attributionId) {
        ids.push(object.attributionId.toString());
    }
    if (ids.length === 0) return true;
    return ids.every((id) => id === actorUri);
}

/**
 * Feed content is kept only from actors someone here follows or from known
 * TuneCamp instances; anything else would let any server grow `remote_content`
 * without bound and push posts into the public network feed.
 */
export function acceptsFeedFrom(dbService: DatabaseService, actorUri: string): boolean {
    if (dbService.getRemoteActor(actorUri)?.is_followed) return true;
    try {
        const origin = new URL(actorUri).origin;
        return !!dbService.db.prepare("SELECT 1 FROM federated_instances WHERE origin = ?").get(origin);
    } catch {
        return false; // malformed URI, or discovery has not created its table yet
    }
}

/**
 * Maps a remote Note/Article/Audio to a `remote_content` row: a release when it
 * carries audio (an Audio object, or a Note with an audio attachment), else a post.
 */
export async function toRemoteContent(object: any, actorUri: string, author: any): Promise<any | null> {
    const apId = object?.id?.toString();
    if (!apId) return null;
    const raw = object.content?.toString() || object.summary?.toString() || "";
    let audioUrl: string | null = null;
    let coverUrl: string | null = null;
    let duration: number | null = null;

    if (object instanceof Audio) {
        audioUrl = apId || object.url?.toString() || null;
        duration = object.duration ? object.duration.total("second") : null;
        const icon: any = await object.getIcon().catch(() => null);
        coverUrl = icon?.id?.toString() || icon?.url?.toString() || null;
    } else if (object instanceof Note) {
        for await (const attachment of object.getAttachments()) {
            const type = (attachment as any).type?.toString().toLowerCase();
            const mediaType = (attachment as any).mediaType?.toString().toLowerCase();
            if (type?.includes("audio") || mediaType?.startsWith("audio/")) {
                audioUrl = attachment.id?.toString() || (attachment as any).url?.toString() || null;
                duration = (attachment as any).duration || null;
            } else if (type?.includes("image") || mediaType?.startsWith("image/")) {
                coverUrl = attachment.id?.toString() || (attachment as any).url?.toString() || null;
            }
        }
    }

    const isRelease = !!audioUrl;
    const name = author?.name?.toString() || author?.preferredUsername?.toString();
    return {
        ap_id: apId,
        actor_uri: actorUri,
        type: isRelease ? "release" : "post",
        title: object.name?.toString() || raw.replace(/<[^>]*>?/gm, "").substring(0, 80) || "Untitled",
        content: raw,
        url: object.url?.toString() || null,
        cover_url: coverUrl,
        stream_url: audioUrl,
        artist_name: name || (isRelease ? "Unknown Artist" : "Remote Artist"),
        album_name: isRelease ? object.summary?.toString() || null : null,
        duration,
        published_at: object.published?.toString() || new Date().toISOString(),
    };
}

/**
 * Apply an inbound Delete activity. Extracted from the inbox closure so the
 * branching (account deletion vs object deletion) is unit-testable without a
 * full Fedify context.
 */
export function handleDeleteObject(
    dbService: DatabaseService,
    objectId: string | undefined,
    actorUri: string | undefined,
    localOrigins?: string | Iterable<string>,
): void {
    if (!objectId) return;
    if (localOrigins && (isLocalOrigin(actorUri, localOrigins) || isLocalOrigin(objectId, localOrigins))) {
        return;
    }

    // Account deletion: Delete(Actor) — the deleted object IS the actor.
    // Drop them as a follower everywhere (per-artist + the site actor).
    if (actorUri && objectId === actorUri) {
        dbService.removeAllFollowers(actorUri);
        console.log(`🗑️ Remote actor deleted (optimized with single query); removed as follower: ${actorUri}`);
        return;
    }

    // Object deletion: a reply to one of our notes, or remote content we cached —
    // only the one its sender wrote; anyone can sign a Delete naming any id.
    if (!actorUri) return;
    if (dbService.deleteApReply(objectId, actorUri)) {
        console.log(`🗑️ Deleted federated reply ${objectId}`);
    }
    dbService.deleteRemoteContent(objectId, actorUri);
    console.log(`🗑️ Processed Delete for object ${objectId}`);
}

/**
 * Apply an inbound Update activity to an already-resolved object. Extracted from
 * the inbox closure so the actor-refresh vs content-refresh branching is
 * unit-testable. `cacheActor` is injected (the inbox passes its cacheFollowerActor).
 */
export async function handleUpdateObject(
    dbService: DatabaseService,
    object: any,
    updateActorId: string | undefined,
    author: any,
    cacheActor: (actor: any) => void,
    localOrigins?: string | Iterable<string>,
): Promise<void> {
    if (
        localOrigins &&
        (isLocalOrigin(updateActorId, localOrigins) || isLocalOrigin(object?.id?.toString(), localOrigins))
    ) {
        return;
    }

    // Actor profile update (avatar/name/key change) → refresh the cached actor,
    // strictly only when the actor is updating its own profile.
    if (object instanceof Person || object instanceof Service) {
        const targetId = object.id?.toString();
        if (!updateActorId || !targetId || targetId !== updateActorId) return;
        cacheActor(object);
        console.log(`🔄 Updated remote actor profile: ${targetId}`);
        return;
    }

    // Content edit → refresh stored remote content we already hold, and only
    // when the sender owns the object on the object's own server.
    if (object instanceof Note || object instanceof Article || object instanceof Audio) {
        const apId = object.id?.toString();
        if (!apId || !updateActorId || !sameOrigin(apId, updateActorId)) return;
        if (!matchesActorAttribution(object, updateActorId)) return;
        const existing = dbService.getRemoteContent(apId);
        if (!existing) return;
        if (existing.actor_uri && existing.actor_uri !== updateActorId) return;
        const row = await toRemoteContent(object, updateActorId, author);
        if (!row) return;
        dbService.upsertRemoteContent(row);
        console.log(`🔄 Updated remote content: ${apId}`);
    }
}

export interface FollowOutcome {
    /** Local handle (site handle or artist slug) the Accept should be sent from. */
    handle: string;
    /** False when the artist requires manual approval — request left pending. */
    autoAccept: boolean;
    /** The resolved follower actor to send the Accept to, if resolved. */
    follower: any;
}

/**
 * Apply an inbound Follow: persist the follower (site-wide or per-artist) and
 * decide whether an Accept should be sent back. Extracted so the site-vs-artist
 * and auto-vs-manual-approval branching is unit-testable without a live ctx.
 */
export function handleFollowActivity(
    dbService: DatabaseService,
    handle: string,
    isSite: boolean,
    followerUri: string,
    followerInbox: string,
    sharedInbox: string | undefined,
    follower: any,
    cacheActor: (actor: any) => void,
): FollowOutcome | null {
    if (isSite) {
        console.log(`📥 New site follower: ${followerUri}`);
        dbService.addFollower(-1, followerUri, followerInbox, sharedInbox);
        dbService.acceptFollower(-1, followerUri);
        if (follower) cacheActor(follower);
        return { handle, autoAccept: true, follower };
    }

    const artist = dbService.getArtistBySlug(handle);
    if (!artist) return null;

    dbService.addFollower(artist.id, followerUri, followerInbox, sharedInbox);
    if (follower) cacheActor(follower);
    console.log(`📥 New follower for ${artist.name}: ${followerUri}`);

    if ((artist as any).manually_approves_followers) {
        console.log(`⏳ Follow from ${followerUri} left pending — ${artist.name} requires manual approval.`);
        return { handle, autoAccept: false, follower };
    }

    dbService.acceptFollower(artist.id, followerUri);
    return { handle, autoAccept: true, follower };
}

/** Apply an inbound Accept (from a relay): cache the accepting actor. */
export function handleAcceptActivity(dbService: DatabaseService, actor: any): void {
    if (!actor) return;
    console.log(`✅ Received Accept from: ${actor.id?.toString()}`);
    dbService.upsertRemoteActor({
        uri: actor.id?.toString() || "",
        type: actor instanceof Person ? 'Person' : 'Service',
        username: actor.preferredUsername?.toString() || null,
        name: actor.name?.toString() || null,
        summary: actor.summary?.toString() || null,
        icon_url: (actor as any).icon?.id?.toString() || (actor as any).icon?.toString() || null,
        inbox_url: actor.inboxId?.toString() || null,
        outbox_url: actor.outboxId?.toString() || null,
    });
}

/** Apply an Announce that boosts one of our own notes (caller has already confirmed the note exists). */
export function handleAnnounceBoost(dbService: DatabaseService, objectUri: string, announceId: string | undefined, actor: any): void {
    if (!actor || !actor.id) return;
    const actorUri = actor.id.toString();
    dbService.addApInteraction(objectUri, actorUri, 'announce', announceId);
    console.log(`🔁 Boost received from ${actorUri} for note ${objectUri}`);
    dbService.upsertRemoteActor({
        uri: actorUri,
        type: actor instanceof Person ? 'Person' : 'Service',
        username: actor.preferredUsername?.toString() || null,
        name: actor.name?.toString() || null,
        summary: (actor as any).summary?.toString() || null,
        icon_url: (actor as any).icon?.id?.toString() || (actor as any).icon?.toString() || null,
        inbox_url: actor.inboxId?.toString() || null,
        outbox_url: actor.outboxId?.toString() || null,
    });
}

/**
 * Apply an Announce that discovers remote content (Note/Audio) via a relay or
 * federating instance we don't already know. Maps the object to our
 * `remote_content` schema and caches the author.
 */
export async function handleAnnounceDiscovery(
    dbService: DatabaseService,
    object: InstanceType<typeof Note> | InstanceType<typeof Audio>,
    author: any,
    localOrigins?: string | Iterable<string>,
): Promise<void> {
    const authorUri = author?.id?.toString() || "";
    const objectUri = object.id?.toString();
    if (localOrigins && (isLocalOrigin(authorUri, localOrigins) || isLocalOrigin(objectUri, localOrigins))) {
        return;
    }
    // The author is whatever `attributedTo` claims: believe it only when the
    // object lives on the author's own server, or anyone can publish under
    // the name of an artist we follow.
    if (!sameOrigin(objectUri, authorUri)) return;
    if (!matchesActorAttribution(object, authorUri)) return;
    if (!acceptsFeedFrom(dbService, authorUri)) return;

    const row = await toRemoteContent(object, authorUri, author);
    if (!row || row.type !== "release") return; // Only care about tracks/releases

    console.log(`📡 Discovered remote content: ${row.ap_id} by ${row.artist_name}`);
    dbService.upsertRemoteActor({
        uri: authorUri,
        type: author instanceof Person ? 'Person' : 'Service',
        username: author.preferredUsername?.toString() || null,
        name: author.name?.toString() || null,
        summary: author.summary?.toString() || null,
        icon_url: (author as any).icon?.id?.toString() || (author as any).icon?.toString() || null,
        inbox_url: (author as any).inboxId?.toString() || null,
        outbox_url: (author as any).outboxId?.toString() || null,
    });
    dbService.upsertRemoteContent(row);
}

/** Apply an inbound Like (caller has already resolved `objectUri` maps to one of our notes). */
export function handleLikeActivity(dbService: DatabaseService, objectUri: string, likeId: string | undefined, actor: any): void {
    const note = dbService.getApNote(objectUri);
    if (!note) {
        console.log(`⚠️ Received Like for unknown object: ${objectUri}`);
        return;
    }
    if (!actor || !actor.id) return;
    const actorUri = actor.id.toString();

    dbService.addLike(actorUri, note.note_type as 'album' | 'track' | 'post', note.content_id);
    dbService.addApInteraction(objectUri, actorUri, 'like', likeId);
    console.log(`❤️ Like received from ${actorUri} for ${note.note_type} ${note.content_slug}`);

    dbService.upsertRemoteActor({
        uri: actorUri,
        type: actor instanceof Person ? 'Person' : 'Service',
        username: actor.preferredUsername?.toString() || null,
        name: actor.name?.toString() || null,
        summary: (actor as any).summary?.toString() || null,
        icon_url: (actor as any).icon?.id?.toString() || (actor as any).icon?.toString() || null,
        inbox_url: actor.inboxId?.toString() || null,
        outbox_url: actor.outboxId?.toString() || null,
    });
}

/** Apply an inbound Undo(Follow) — i.e. an unfollow. */
export function handleUndoFollow(dbService: DatabaseService, handle: string, isSite: boolean, unfollowerUri: string | undefined): void {
    if (!unfollowerUri) return;

    if (isSite) {
        console.log(`📥 Site unfollowed by: ${unfollowerUri}`);
        dbService.removeFollower(-1, unfollowerUri);
        return;
    }

    const artist = dbService.getArtistBySlug(handle);
    if (!artist) return;

    dbService.removeFollower(artist.id, unfollowerUri);
    console.log(`📥 Unfollowed ${artist.name}: ${unfollowerUri}`);
}

/** Apply an inbound Undo(Like) (caller has already confirmed the note exists). */
export function handleUndoLike(dbService: DatabaseService, objectUri: string, actorUri: string | undefined): void {
    if (!actorUri) return;
    const note = dbService.getApNote(objectUri);
    if (!note) return;

    dbService.removeLike(actorUri, note.note_type as 'album' | 'track' | 'post', note.content_id);
    dbService.removeApInteraction(objectUri, actorUri, 'like');
    console.log(`💔 Undo Like received from ${actorUri} for ${note.note_type} ${note.content_slug}`);
}

/** Apply an inbound Undo(Announce) (caller has already confirmed the note exists). */
export function handleUndoAnnounce(dbService: DatabaseService, objectUri: string, actorUri: string | undefined): void {
    if (!actorUri) return;
    const note = dbService.getApNote(objectUri);
    if (!note) return;

    dbService.removeApInteraction(objectUri, actorUri, 'announce');
    console.log(`💔 Undo Announce received from ${actorUri} for ${note.note_type} ${note.content_slug}`);
}

/**
 * Apply an inbound Create wrapping a Note/Article/Audio: either store it as a
 * thread reply (if it replies to one of our notes) or as a feed item in
 * `remote_content`. Extracted so the reply-vs-feed branching and per-type
 * mapping is unit-testable without a live ctx.
 */
export async function handleCreateActivity(
    dbService: DatabaseService,
    object: InstanceType<typeof Note> | InstanceType<typeof Article> | InstanceType<typeof Audio>,
    actorUri: string,
    actor: any,
    createId: string | undefined,
    cacheActor: (actor: any) => void,
    localOrigins?: string | Iterable<string>,
): Promise<void> {
    const objectId = object.id?.toString();
    // Never accept inbound activities claiming a local actor or local object id.
    if (
        localOrigins &&
        (isLocalOrigin(actorUri, localOrigins) ||
            isLocalOrigin(objectId, localOrigins) ||
            isLocalOrigin(createId, localOrigins))
    ) {
        return;
    }
    // Bind object identity to the verified activity actor.
    if (!matchesActorAttribution(object, actorUri)) return;

    // 1. Reply handling: if this Create replies to one of OUR notes (or to an
    //    existing reply on one), store it as a thread reply instead of a feed item.
    const inReplyTo = (object as any).replyTargetId?.toString();
    if (inReplyTo) {
        let parentNote = dbService.getApNote(inReplyTo);
        let targetNoteId = inReplyTo;
        if (!parentNote) {
            const parentReply = dbService.getApReply(inReplyTo);
            if (parentReply) {
                parentNote = dbService.getApNote(parentReply.note_id);
                targetNoteId = parentReply.note_id;
            }
        }

        if (parentNote) {
            const replyUri = objectId || createId;
            if (replyUri && sameOrigin(replyUri, actorUri) && !(localOrigins && isLocalOrigin(replyUri, localOrigins))) {
                if (actor) cacheActor(actor);
                const content = (object as any).content?.toString() || (object as any).summary?.toString() || "";
                dbService.addApReply(targetNoteId, replyUri, actorUri, content, object.published?.toString() || new Date().toISOString());
                console.log(`💬 Stored reply from ${actorUri} on note ${targetNoteId} (replying to ${inReplyTo})`);
            }
        }
        // A reply that isn't to one of our notes is not a feed item — stop here.
        return;
    }

    // 2. Feed item handling (Post or Release/Track): the sender's own object,
    //    from an actor we follow or a known TuneCamp instance.
    if (!sameOrigin(objectId, actorUri) || !acceptsFeedFrom(dbService, actorUri)) return;
    if (actor) cacheActor(actor);

    const row = await toRemoteContent(object, actorUri, actor);
    if (!row) return;
    dbService.upsertRemoteContent(row);
    console.log(`📡 Stored remote ${row.type} via Create inbox: ${row.ap_id}`);
}

/**
 * Apply a verified Move: caller has already fetched the target actor and its
 * `alsoKnownAs` aliases. This just checks the backlink and updates followers.
 */
export function handleMoveActivity(
    dbService: DatabaseService,
    oldActorUri: string,
    newActorUri: string,
    newActor: any,
    aliases: string[],
): void {
    if (!aliases.includes(oldActorUri)) {
        console.warn(`⚠️ Move verification failed: new actor ${newActorUri} does not list old actor ${oldActorUri} in its alsoKnownAs (aliases found: ${JSON.stringify(aliases)}).`);
        return;
    }

    const newInbox = newActor.inboxId?.toString();
    const newSharedInbox = newActor.endpoints?.sharedInbox?.toString();
    if (!newInbox) {
        console.warn(`⚠️ Move warning: new actor ${newActorUri} doesn't expose an inboxId. Cannot update followers inbox.`);
        return;
    }

    dbService.updateFollowerUri(oldActorUri, newActorUri, newInbox, newSharedInbox);
    console.log(`✅ Move complete! Updated follower record from ${oldActorUri} to ${newActorUri}`);

    const existingRemote = dbService.getRemoteActor(oldActorUri);
    if (existingRemote) {
        dbService.upsertRemoteActor({
            uri: newActorUri,
            type: newActor instanceof Person ? 'Person' : 'Service',
            username: newActor.preferredUsername?.toString() || null,
            name: newActor.name?.toString() || null,
            summary: (newActor as any).summary?.toString() || null,
            icon_url: (newActor as any).icon?.id?.toString() || (newActor as any).icon?.toString() || null,
            inbox_url: newInbox,
            outbox_url: newActor.outboxId?.toString() || null,
            is_followed: existingRemote.is_followed,
        });
        dbService.unfollowActor(oldActorUri);
    }
}
