import { Router, json } from "express";
import type { ServiceContainer } from "../../core/container.js";
import type { AuthenticatedRequest } from "../../middleware/auth.js";
import { rateLimit } from "../../middleware/rateLimit.js";
import { FidChallengeManager, FidPassportIssuer, FidSsoHandler } from "fid";
import { UserRole } from "../../common/visibility.js";
import { requestRelink } from "../../modules/auth/fid-relink.js";
import crypto from "node:crypto";

// Global FID challenge manager and passport issuer instances
const fidChallengeManager = new FidChallengeManager(10, 5);

/**
 * One-time authorization codes for the SSO code-exchange flow.
 *
 * The portal POSTs the SSO token and the derived ActivityPub seed straight to this
 * server and gets back a short-lived code instead of a session. Only the code travels
 * through the browser's address bar, so the seed never lands in history, in a Referer,
 * or in anything that reads `location`. The webapp then trades the code for its JWT.
 *
 * ponytail: in-process Map — matches the single-process SQLite deployment this instance
 * targets. Move to the DB (or Redis) if the server is ever run in cluster mode, otherwise
 * a code minted by one worker is unredeemable on another.
 */
const SSO_CODE_TTL_MS = 2 * 60 * 1000;
const ssoCodes = new Map<
	string,
	{ session: Record<string, unknown>; expiresAt: number }
>();

function mintSsoCode(session: Record<string, unknown>): string {
	const code = crypto.randomBytes(32).toString("base64url");
	ssoCodes.set(code, { session, expiresAt: Date.now() + SSO_CODE_TTL_MS });
	return code;
}

/** Redeems a code. Returns undefined if unknown, already used, or expired — codes are single-use. */
function redeemSsoCode(code: string): Record<string, unknown> | undefined {
	const entry = ssoCodes.get(code);
	if (!entry) return undefined;
	ssoCodes.delete(code);
	if (Date.now() > entry.expiresAt) return undefined;
	return entry.session;
}

// Codes are removed on redemption; this only clears the ones nobody ever came back for.
const ssoCodeSweeper = setInterval(() => {
	const now = Date.now();
	for (const [code, entry] of ssoCodes) {
		if (now > entry.expiresAt) ssoCodes.delete(code);
	}
}, SSO_CODE_TTL_MS);
ssoCodeSweeper.unref?.();

/**
 * One-time codes that let the FID portal act for an account that is signed in on this instance.
 *
 * The user's session lives here and their FID key lives in the portal, a different origin that
 * must not receive the session token. The instance's own webapp mints a code (it has the session)
 * and hands it to the portal in the URL fragment; the portal then signs a challenge with the key
 * and calls /set with the code. The code proves the account (a live session asked for it), the
 * signature proves the key, and /set binds the one to the other.
 *
 * ponytail: in-process Map, like the SSO codes above; move it to the DB if the server is ever
 * clustered.
 */
const LINK_CODE_TTL_MS = 5 * 60 * 1000;
const linkCodes = new Map<string, { username: string; expiresAt: number }>();

function mintLinkCode(username: string): string {
	const code = crypto.randomBytes(32).toString("base64url");
	linkCodes.set(code, { username, expiresAt: Date.now() + LINK_CODE_TTL_MS });
	return code;
}

/** The account a live code belongs to, without spending it (the challenge step only looks). */
function peekLinkCode(code: unknown): string | undefined {
	if (typeof code !== "string") return undefined;
	const entry = linkCodes.get(code);
	if (!entry) return undefined;
	if (Date.now() > entry.expiresAt) {
		linkCodes.delete(code);
		return undefined;
	}
	return entry.username;
}

const linkCodeSweeper = setInterval(() => {
	const now = Date.now();
	for (const [code, entry] of linkCodes) {
		if (now > entry.expiresAt) linkCodes.delete(code);
	}
}, LINK_CODE_TTL_MS);
linkCodeSweeper.unref?.();

export function createZenRoutes(container: ServiceContainer): Router {
	const authMiddleware = container.authMiddleware;
	const authService = container.authService;
	const database = container.database;
	const db = (database as any).db || database;
	const config = container.config;
	const router = Router();

	/**
	 * This instance's hostname for audience checks: the configured public URL,
	 * else the raw Host header. Not req.hostname, which follows a client-supplied
	 * X-Forwarded-Host behind the proxy.
	 */
	const ownInstanceHostname = (req: { get(name: string): string | undefined }): string | null => {
		const publicUrl = (database as any).getSetting?.("publicUrl") || config.publicUrl;
		try {
			if (publicUrl) return new URL(publicUrl).hostname.toLowerCase();
		} catch { /* fall through to the Host header */ }
		const host = req.get("host");
		return host ? host.replace(/:\d+$/, "").toLowerCase() : null;
	};
	router.use(json());

	const passportSecret =
		(config as any).jwtSecret || "tunecamp-zen-passport-secret";
	const passportIssuer = new FidPassportIssuer(passportSecret);
	const ssoHandler = new FidSsoHandler(passportSecret);

	/**
	 * GET /api/auth/zen/challenge
	 * Generates a cryptographic challenge to sign with a Zen SEA key via FID.
	 *
	 * Two callers: the instance's own webapp, which has a session, and the FID portal,
	 * which is a different origin with no cookie and names the account by the zenPubKey
	 * it holds the private half of. A challenge is only a server-generated nonce and
	 * authorises nothing by itself — /link below is the authenticating step, verifying
	 * the SEA signature over this nonce against the account's stored zen_pub. Rate
	 * limited because it is now reachable without a session.
	 */
	router.get(
		"/challenge",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 30 }),
		authMiddleware.optionalAuth,
		(req: AuthenticatedRequest, res) => {
			let username = req.username;

			// A link code stands in for the session when the portal asks (see mintLinkCode).
			if (!username) username = peekLinkCode(req.query.linkCode);

			if (!username) {
				const zenPubKey =
					typeof req.query.zenPubKey === "string" ? req.query.zenPubKey : "";
				if (!zenPubKey) {
					return res
						.status(401)
						.json({ error: "Authentication required, or pass zenPubKey" });
				}
				// Resolve the account exactly as /link does, so the challenge is stored under
				// the same username consumeChallenge will look it up by. Resolving from a
				// caller-supplied username instead would silently mismatch whenever the
				// account's alias differs from what the caller typed.
				const linkedUser = db
					.prepare("SELECT username FROM admin WHERE zen_pub = ?")
					.get(zenPubKey) as any;
				if (!linkedUser) {
					return res.status(404).json({
						error:
							"FID identity not found. If your account was linked before FID 5.0 (which re-keyed every identity), ask the administrator of this instance to relink it to your new key.",
					});
				}
				username = String(linkedUser.username);
			}

			const profile = authService.getUserProfile?.(username);
			const displayUsername = profile?.alias || username;
			const instanceDomain =
				req.hostname || (config as any).host || "localhost";

			const challenge = fidChallengeManager.createChallenge(
				displayUsername,
				instanceDomain,
			);

			return res.json({
				success: true,
				challenge,
			});
		},
	);

	/**
	 * POST /api/auth/zen/link
	 * Verifies the SEA signed challenge and returns an Instance Passport Badge via FID.
	 */
	router.post(
		"/link",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 10 }),
		async (req: AuthenticatedRequest, res) => {
			const { zenPubKey, challenge, seaSignature } = req.body;

			if (
				!zenPubKey ||
				!challenge ||
				!challenge.nonce ||
				!challenge.instanceDomain ||
				!seaSignature
			) {
				return res.status(400).json({
					error: "Missing zenPubKey, challenge, nonce, or seaSignature",
				});
			}

			// Look up the user by zen_pub — the portal authenticates via the
			// signed challenge, not a session cookie. This mirrors the /sso flow.
			const user = db
				.prepare(
					"SELECT id, username, artist_id, role, is_active, zen_pub, token_version FROM admin WHERE zen_pub = ?",
				)
				.get(zenPubKey) as any;

			if (!user) {
				return res.status(401).json({ error: "FID identity not found" });
			}

			const username = user.username;
			const profile = authService.getUserProfile?.(username);
			const displayUsername = profile?.alias || username;
			const instanceDomain =
				req.hostname || (config as any).host || "localhost";

			// Verify the Zen SEA signature over the challenge and consume the one-time nonce
			const isValid = await fidChallengeManager.consumeChallenge(
				displayUsername,
				challenge.nonce,
				seaSignature,
				zenPubKey,
			);
			if (!isValid) {
				return res.status(400).json({
					error: "Invalid signature, or invalid/expired challenge nonce",
				});
			}

			const passport = passportIssuer.issuePassport(
				instanceDomain,
				displayUsername,
				zenPubKey,
			);

			return res.json({
				success: true,
				passport,
			});
		},
	);

	/**
	 * POST /api/auth/zen/link-code
	 * Called by this instance's own webapp for a signed-in user: returns a short-lived code the
	 * user carries to the FID portal so it can bind a key to this account (see mintLinkCode).
	 */
	router.post(
		"/link-code",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 20 }),
		authMiddleware.requireUser,
		(req: AuthenticatedRequest, res) => {
			if (!req.username) {
				return res.status(401).json({ error: "Authentication required" });
			}
			return res.json({
				success: true,
				code: mintLinkCode(req.username),
				expiresInSeconds: LINK_CODE_TTL_MS / 1000,
			});
		},
	);

	/**
	 * POST /api/auth/zen/set
	 * First-time binding of a Zen SEA identity to the *currently authenticated* (password/JWT)
	 * account. Unlike /link, this does not look up the account by zen_pub — there is none yet —
	 * it trusts the session and only verifies that the caller holds the private key for
	 * zenPubKey via the signed challenge. This is the endpoint the "Sign Challenge" flow on
	 * the portal/website should point users back to.
	 */
	router.post(
		"/set",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 10 }),
		authMiddleware.optionalAuth,
		async (req: AuthenticatedRequest, res) => {
			const { zenPubKey, challenge, seaSignature, linkCode } = req.body;
			// The session, or a code the instance's own webapp minted for it (the portal cannot
			// send the session token from its origin).
			const username = req.username || peekLinkCode(linkCode);

			if (!username) {
				return res.status(401).json({ error: "Authentication required" });
			}
			if (!zenPubKey || !challenge || !challenge.nonce || !seaSignature) {
				return res
					.status(400)
					.json({ error: "Missing zenPubKey, challenge, or seaSignature" });
			}

			const profile = authService.getUserProfile?.(username);
			const displayUsername = profile?.alias || username;

			// The challenge must have been issued to this same session (GET /challenge resolves
			// `username` from the JWT when one is present), so the nonce is already bound to us.
			const isValid = await fidChallengeManager.consumeChallenge(
				displayUsername,
				challenge.nonce,
				seaSignature,
				zenPubKey,
			);
			if (!isValid) {
				return res.status(400).json({
					error: "Invalid signature, or invalid/expired challenge nonce",
				});
			}

			const user = authService.getUserByUsername(username);
			if (!user) {
				return res.status(404).json({ error: "User not found" });
			}

			const taken = db
				.prepare("SELECT id FROM admin WHERE zen_pub = ? AND id != ?")
				.get(zenPubKey, user.id);
			if (taken) {
				return res.status(409).json({
					error: "This Zen identity is already linked to a different account",
				});
			}

			// Clear the vault along with the key it belonged to: `zen_priv` holds
			// the *old* pair encrypted under the user's password, so leaving it in
			// place would pair a new public key with a private key that does not
			// match it — and chat E2EE now derives its shared secret from exactly
			// this pair. The client re-uploads a vault for the new identity via
			// POST /api/auth/zen/keys.
			db.prepare(
				"UPDATE admin SET zen_pub = ?, zen_priv = NULL WHERE id = ?",
			).run(zenPubKey, user.id);

			// A code is good for one binding. A relink request that was waiting for an admin is
			// moot now that the owner proved the account from a live session.
			if (typeof linkCode === "string") linkCodes.delete(linkCode);
			db.prepare(
				"UPDATE admin SET fid_relink_pub = NULL, fid_relink_requested_at = NULL WHERE id = ?",
			).run(user.id);

			return res.json({ success: true, zenPub: zenPubKey });
		},
	);

	/**
	 * GET /api/auth/zen/user/:username/public
	 * Returns ONLY public profile data and public releases/tracks for Zen identity aggregation.
	 */
	router.get("/user/:username/public", async (req, res) => {
		const { username } = req.params;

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
					console.warn("[ZEN-PUBLIC] Warning querying artists by name:", e);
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
					console.warn("[ZEN-PUBLIC] Warning querying fallback albums:", e);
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
				console.warn("[ZEN-PUBLIC] Error querying playlists:", e);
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
				console.warn("[ZEN-PUBLIC] Error querying starred_items:", e);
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
				console.warn("[ZEN-PUBLIC] Error querying followed artists:", e);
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
			console.error("[ZEN-PUBLIC] Error fetching public profile:", err);
			return res.status(500).json({ error: "Internal server error" });
		}
	});

	/**
	 * POST /api/auth/zen/verify
	 * Verifies an Instance Passport JSON to cryptographically prove it was issued by this instance.
	 * Accessible via public CORS so the global portal can call it.
	 */

	/**
	 * POST /api/auth/zen/verify
	 * Verifies an Instance Passport JSON to cryptographically prove it was issued by this instance.
	 * Accessible via public CORS so the global portal can call it.
	 */
	router.post("/verify", (req, res) => {
		const {
			instanceDomain,
			localUsername,
			zenPubKey,
			issuedAt,
			passportSignature,
		} = req.body;

		if (
			!instanceDomain ||
			!localUsername ||
			!zenPubKey ||
			!issuedAt ||
			!passportSignature
		) {
			return res
				.status(400)
				.json({ valid: false, error: "Malformed passport" });
		}

		const valid = passportIssuer.verifyPassport({
			instanceDomain,
			localUsername,
			zenPubKey,
			issuedAt,
			passportSignature,
			publicDataEndpoint: "",
		});

		if (valid) {
			return res.json({ valid: true });
		} else {
			return res.status(400).json({ valid: false, error: "Invalid signature" });
		}
	});

	/**
	 * POST /api/auth/zen/sso
	 * Verifies the SSO Token from the Global Portal and registers/logs in the user.
	 */
	router.post(
		"/sso",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 10 }),
		async (req, res) => {
			try {
				const { ssoToken, apSeed } = req.body;
				if (!ssoToken || !apSeed) {
					return res
						.status(400)
						.json({ error: "Missing ssoToken or apSeed payload" });
				}

				// Verify SSO token using FidSsoHandler from fid package
				let validation;
				try {
					validation = await ssoHandler.validateSsoToken(ssoToken);
				} catch (e) {
					// Handle buffer length mismatch in older fid package (fixed in f75135d)
					if (
						e instanceof RangeError &&
						e.message.includes("Input buffers must have the same byte length")
					) {
						return res
							.status(400)
							.json({ error: "Invalid passport signature" });
					}
					// Re-throw other unexpected errors
					throw e;
				}

				if (!validation.valid) {
					const status = validation.error?.includes("expired") ? 401 : 400;
					return res.status(status).json({ error: validation.error });
				}

				// The token names the instance it was issued for. fid checks the signature,
				// expiry and replay (per process), not the audience: without this, any
				// instance a user signs in to could replay their token here within 15 minutes.
				const ownDomain = ownInstanceHostname(req);
				if (!ownDomain || String(ssoToken.instanceDomain || "").toLowerCase() !== ownDomain) {
					return res.status(400).json({ error: "SSO token was issued for another instance" });
				}

				// Derive Ed25519 keypair from apSeed (Zero-Knowledge Proof of Master Key)
				const ED25519_PKCS8_HEADER = Buffer.from(
					"302e020100300506032b657004220420",
					"hex",
				);
				const seedBuffer = Buffer.from(apSeed, "hex");

				if (seedBuffer.length !== 32) {
					return res.status(400).json({ error: "Invalid apSeed length" });
				}

				const derPrivateKey = Buffer.concat([ED25519_PKCS8_HEADER, seedBuffer]);

				const privateKeyObj = crypto.createPrivateKey({
					key: derPrivateKey,
					format: "der",
					type: "pkcs8",
				});
				const publicKeyObj = crypto.createPublicKey(privateKeyObj);

				const privateKeyPem = privateKeyObj
					.export({ type: "pkcs8", format: "pem" })
					.toString();
				const publicKeyPem = publicKeyObj
					.export({ type: "spki", format: "pem" })
					.toString();

				const desiredUsername = ssoToken.username;
				// Stable identity key stored in zen_pub: the Zen SEA secp256k1 public key.
				// It is the same on every instance, which is what makes the identity portable.
				//
				// Read from masterKeySource first, because that is the copy fid verifies the
				// signature against; the flat `zenPubKey` is a second, independent field on
				// the same wire payload. fid 4.0.1 refuses a token whose two copies disagree,
				// so today they cannot differ — but selecting the account by the key that was
				// *not* verified is what made them worth forging in the first place, and this
				// route should not depend on a library check to stay sound.
				const zenPubKey =
					ssoToken.masterKeySource?.pubKey ?? ssoToken.zenPubKey;

				// Belt and braces against an older or patched-out fid: a token that names two
				// different keys never authenticates anyone here.
				if (
					ssoToken.masterKeySource?.pubKey &&
					ssoToken.zenPubKey &&
					ssoToken.masterKeySource.pubKey !== ssoToken.zenPubKey
				) {
					return res.status(400).json({ error: "SSO token identity mismatch" });
				}

				if (!zenPubKey) {
					return res.status(400).json({ error: "SSO token carries no identity key" });
				}

				// Look up by FID identity (zen_pub) first, never by username: matching on
				// username/alias alone would let anyone log in as an unrelated existing
				// account (possibly a curator/admin) just by picking a colliding handle.
				let user = db
					.prepare(
						"SELECT id, username, artist_id, role, is_active, zen_pub, token_version FROM admin WHERE zen_pub = ?",
					)
					.get(zenPubKey) as any;

				let isNewUser = false;
				let userId: number;

				if (!user) {
					// Check if the desired username is already taken by a password account.
					// Creating a duplicate with a mangled username + random password silently
					// breaks that user's ability to log in with their real password, and the
					// admin cannot fix it because the edit modal used to send the password to
					// the wrong endpoint. Instead, refuse and guide the user to bind FID from
					// their existing account settings after a password login.
					const collision = authService.getUserByUsername(desiredUsername);
					if (collision) {
						// A FID-only account that already has a key is one created before fid 5.0
						// re-keyed every identity. It has no password and the old key can no longer be
						// verified, so the new key only earns a request for the administrator to
						// approve (Admin > Users), never a login.
						const outcome = requestRelink(db, desiredUsername, zenPubKey);
						if (outcome !== "not-eligible") {
							return res.status(409).json({
								error:
									outcome === "requested"
										? "Username already exists and is linked to a different FID identity, probably one created before FID 5.0 re-keyed every identity. A request to relink it to your new key was sent to the administrator of this instance: you can sign in once they approve it. If you can still sign in to this instance another way, open your Profile and use 'Link my FID identity' instead."
										: "Username already exists and is linked to a different FID identity. A relink request for this account is already waiting for the administrator of this instance to approve or dismiss it.",
								code: "FID_KEY_CHANGED",
								relinkRequested: outcome === "requested",
							});
						}
						return res.status(409).json({
							error:
								"Username already exists. Log in with your password first, then link your FID identity from your profile.",
							code: "USERNAME_TAKEN",
						});
					}

					isNewUser = true;
					const randomPassword = crypto.randomBytes(16).toString("hex");
					const DEFAULT_QUOTA = 1024 * 1024 * 1024;
					const role = UserRole.NORMAL_USER;

					const created = await authService.createUser(
						desiredUsername,
						randomPassword,
						null,
						DEFAULT_QUOTA,
						zenPubKey,
						role,
					);
					userId = created.id;
					user = authService.getUserByUsername(desiredUsername);
				} else {
					userId = user.id;

					// Update ActivityPub keys on existing artist if present
					if (user.artist_id && publicKeyPem && privateKeyPem) {
						const artist = db
							.prepare("SELECT public_key FROM artists WHERE id = ?")
							.get(user.artist_id) as { public_key?: string } | undefined;
						if (!artist || !artist.public_key) {
							db.prepare(
								"UPDATE artists SET public_key = ?, private_key = ? WHERE id = ?",
							).run(publicKeyPem, privateKeyPem, user.artist_id);
						}
					}
				}

				if (!user) {
					return res
						.status(500)
						.json({ error: "Failed to retrieve user after creation" });
				}

				// SSO never hits the login route, so ensureUserKeys() never runs for
				// these accounts and their /users/<username> actor would 404 forever.
				// The apSeed-derived key is the right one to store: it is deterministic
				// per (identity, domain), so the actor survives a re-registration.
				if (publicKeyPem && privateKeyPem) {
					const apKeys = db
						.prepare("SELECT ap_public_key FROM admin WHERE id = ?")
						.get(userId) as { ap_public_key?: string | null } | undefined;
					if (!apKeys?.ap_public_key) {
						db.prepare(
							"UPDATE admin SET ap_public_key = ?, ap_private_key = ? WHERE id = ?",
						).run(publicKeyPem, privateKeyPem, userId);
					}
				}

				// Generate JWT Token
				const token = authService.generateToken({
					userId,
					isAdmin: user.role === "admin" || user.role === "root_admin",
					username: user.username,
					artistId: user.artist_id,
					role: user.role,
					isActive: user.is_active === 1,
					tokenVersion: (user as any).token_version ?? 0,
				});

				const session = {
					success: true,
					token,
					expiresIn: "7d",
					username: user.username,
					artistId: user.artist_id,
					role: user.role,
					isNewUser,
				};

				// Code mode: the caller is the identity portal, a third party that must never
				// hold a session for this instance. Hand back only a one-time code, which the
				// user's own browser trades for the JWT on /sso/exchange.
				if (req.body?.mode === "code") {
					return res.json({
						success: true,
						code: mintSsoCode(session),
						expiresIn: SSO_CODE_TTL_MS / 1000,
					});
				}

				return res.json(session);
			} catch (error: any) {
				console.error("SSO Login error:", error.message, error.stack);
				res.status(500).json({ error: "SSO Login failed" });
			}
		},
	);

	/**
	 * POST /api/auth/zen/sso/exchange
	 * Trades a one-time code minted by POST /sso (mode: "code") for the session JWT.
	 * Codes expire after 2 minutes and are burned on the first redemption.
	 */
	router.post(
		"/sso/exchange",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 30 }),
		(req, res) => {
			const { code } = req.body ?? {};
			if (typeof code !== "string" || !code) {
				return res.status(400).json({ error: "Missing code" });
			}

			const session = redeemSsoCode(code);
			if (!session) {
				return res
					.status(400)
					.json({ error: "Invalid, expired or already used code" });
			}

			return res.json(session);
		},
	);

	return router;
}


