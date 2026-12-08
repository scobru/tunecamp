import type { ServiceContainer } from "../../core/container.js";

/**
 * What the website player imports from an account: its public releases and playlists,
 * the items it starred and the artists it follows. Served to the account itself only
 * (GET /api/library/me/instance), since likes are not public unless the user opts in.
 */
export function createInstanceSnapshotHandler(container: ServiceContainer) {
	const authService = container.authService;
	const db = ((container.database as any).db || container.database) as any;

	return async (username: string, res: any) => {

		try {
			const user = authService.getUserByUsername(username);
			if (!user || !user.is_active) {
				return res.status(404).json({ error: "User not found or inactive" });
			}

			const profile = authService.getUserProfile?.(user.username);
			const userAlias = profile?.alias || user.username;

			// Get public artist profile if linked
			let artist: any = null;
			if (user.artist_id) {
				artist = db
					.prepare(
						`SELECT id, name, bio, photo_path as image_url FROM artists WHERE id = ?`,
					)
					.get(user.artist_id);
			}
			if (!artist && (user as any).artist_name) {
				artist = db
					.prepare(
						`SELECT id, name, bio, photo_path as image_url FROM artists WHERE LOWER(name) = LOWER(?)`,
					)
					.get((user as any).artist_name);
			}
			if (!artist) {
				artist = db
					.prepare(
						`SELECT id, name, bio, photo_path as image_url FROM artists WHERE LOWER(name) = LOWER(?) OR LOWER(name) = LOWER(?)`,
					)
					.get(user.username, userAlias);
			}

			// Collect all unique artist names associated with this user account
			const artistNames = Array.from(
				new Set(
					[
						user.username,
						userAlias,
						(user as any).artist_name,
						artist?.name,
					].filter(Boolean) as string[],
				),
			);

			// Collect all artist IDs linked to user or matching any of their artist names
			const artistIds: number[] = [];
			if (user.artist_id) artistIds.push(user.artist_id);
			if (artist?.id && !artistIds.includes(artist.id))
				artistIds.push(artist.id);

			if (artistNames.length > 0) {
				try {
					const nameConds = artistNames
						.map(() => "LOWER(name) = LOWER(?)")
						.join(" OR ");
					const matchedArtists =
						db
							.prepare(`SELECT id FROM artists WHERE ${nameConds}`)
							.all(...artistNames) || [];
					for (const a of matchedArtists) {
						if (a.id && !artistIds.includes(a.id)) artistIds.push(a.id);
					}
				} catch (e) {
					console.warn("[PUBLIC-PROFILE] Warning querying artists by name:", e);
				}
			}

			const placeholders =
				artistIds.length > 0 ? artistIds.map(() => "?").join(",") : "0";
			const namePlaceholders =
				artistNames.length > 0
					? artistNames.map(() => "LOWER(?)").join(",")
					: "''";

			// Get public releases/albums for this user or their artists
			let releases: any[] = [];
			try {
				const albumQuery = `
                    SELECT DISTINCT id, title, date as release_date, type, status, visibility
                    FROM albums
                    WHERE (
                        owner_id = ? 
                        OR (artist_id IS NOT NULL AND artist_id IN (${placeholders}))
                        OR (album_artist IS NOT NULL AND LOWER(album_artist) IN (${namePlaceholders}))
                        OR owner_id IS NULL
                    )
                    AND (
                        visibility = 'public' 
                        OR (visibility IS NOT NULL AND visibility != 'private')
                        OR is_public = 1 
                        OR is_release = 1 
                        OR status = 'published'
                        OR status = 'released'
                    )
                `;
				const queryParams = [user.id, ...artistIds, ...artistNames];
				releases = db.prepare(albumQuery).all(...queryParams) || [];
			} catch (queryErr) {
				try {
					releases =
						db
							.prepare(
								`SELECT id, title, date as release_date, type FROM albums WHERE artist_id IN (${placeholders})`,
							)
							.all(...artistIds) || [];
				} catch (e) {
					console.warn("[PUBLIC-PROFILE] Warning querying fallback albums:", e);
				}
			}
			// cover_path is a server-local filesystem path, not a URL — point at the
			// dedicated cover route instead so cross-instance clients get a real image.
			releases = releases.map((r: any) => ({
				...r,
				cover_url: `/api/albums/${r.id}/cover`,
			}));

			// Get public playlists created by user
			let playlists: any[] = [];
			try {
				playlists =
					db
						.prepare(
							`SELECT id, name, created_at FROM playlists WHERE (LOWER(username) = LOWER(?) OR LOWER(username) = LOWER(?)) AND is_public = 1`,
						)
						.all(user.username, userAlias) || [];
			} catch (e) {
				console.warn("[PUBLIC-PROFILE] Error querying playlists:", e);
			}
			playlists = playlists.map((p: any) => ({
				...p,
				cover_url: `/api/playlists/${p.id}/cover`,
			}));

			// Get public likes / starred items created by user (tracks & public albums/releases)
			let likes: any[] = [];
			try {
				likes =
					db
						.prepare(`
                    SELECT s.item_type as type, s.item_id as id, s.created_at,
                           COALESCE(a.title, ta.title) as album_title,
                           COALESCE(a.id, ta.id) as album_id,
                           COALESCE(a.slug, ta.slug) as album_slug,
                           COALESCE(NULLIF(a.album_artist, ''), a_ar.name, (SELECT artist_name FROM tracks WHERE album_id = a.id AND artist_name IS NOT NULL AND artist_name != '' LIMIT 1)) as album_artist,
                           a.year as album_year,
                           a.type as album_type,
                           a.is_release as album_is_release,
                           t.title as track_title,
                           COALESCE(NULLIF(t.artist_name, ''), t_ar.name) as track_artist,
                           t.album_id as track_album_id,
                           t.duration as duration
                    FROM starred_items s
                    LEFT JOIN albums a ON (s.item_type = 'album' OR s.item_type = 'release') AND CAST(a.id AS TEXT) = s.item_id
                    LEFT JOIN artists a_ar ON a.artist_id = a_ar.id
                    LEFT JOIN tracks t ON s.item_type = 'track' AND CAST(t.id AS TEXT) = s.item_id
                    LEFT JOIN artists t_ar ON t.artist_id = t_ar.id
                    LEFT JOIN albums ta ON t.album_id = ta.id
                    WHERE (LOWER(s.username) = LOWER(?) OR LOWER(s.username) = LOWER(?))
                      AND s.item_type IN ('track', 'album', 'release')
                      AND (
                          (s.item_type = 'track' AND t.id IS NOT NULL AND (ta.id IS NULL OR ta.visibility IS NULL OR ta.visibility != 'private' OR ta.is_public = 1))
                          OR ((s.item_type = 'album' OR s.item_type = 'release') AND a.id IS NOT NULL AND (a.visibility IS NULL OR a.visibility != 'private' OR a.is_public = 1))
                      )
                    ORDER BY s.id DESC LIMIT 200
                `)
						.all(user.username, userAlias) || [];
			} catch (e) {
				console.warn("[PUBLIC-PROFILE] Error querying starred_items:", e);
			}
			likes = likes.map((l: any) => {
				const coverAlbumId = l.album_id || l.track_album_id;
				return {
					...l,
					album_cover: coverAlbumId
						? `/api/albums/${coverAlbumId}/cover`
						: null,
				};
			});

			// Get followed/starred artists for user
			let followedArtists: any[] = [];
			try {
				followedArtists =
					db
						.prepare(`
                    SELECT ar.id as id, ar.name as name, ar.slug as slug, s.created_at as created_at
                    FROM starred_items s
                    JOIN artists ar ON CAST(ar.id AS TEXT) = s.item_id
                    WHERE (LOWER(s.username) = LOWER(?) OR LOWER(s.username) = LOWER(?))
                      AND s.item_type = 'artist'
                    ORDER BY s.id DESC LIMIT 200
                `)
						.all(user.username, userAlias) || [];
			} catch (e) {
				console.warn("[PUBLIC-PROFILE] Error querying followed artists:", e);
			}
			followedArtists = followedArtists.map((a: any) => ({
				...a,
				cover_url: `/api/artists/${a.id}/cover`,
			}));

			return res.json({
				success: true,
				publicProfile: {
					username: userAlias || user.username,
					artistName:
						artist?.name ||
						(user as any).artist_name ||
						userAlias ||
						user.username,
					bio: artist?.bio || null,
					imageUrl: profile?.avatar || artist?.image_url || null,
					joinedAt: user.created_at,
				},
				publicReleases: releases,
				publicPlaylists: playlists,
				publicLikes: likes,
				publicArtists: followedArtists,
			});
		} catch (err: any) {
			console.error("[LIBRARY] Error building instance snapshot:", err);
			return res.status(500).json({ error: "Internal server error" });
		}
	};
}
