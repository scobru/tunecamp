import crypto from "crypto";
import path from "path";
import type { Readable } from "stream";
import axios from "axios";
import jwt from "jsonwebtoken";
import pLimit from "p-limit";
import { parseStream } from "music-metadata";
import type { DatabaseService, Track } from "../../core/database.types.js";
import { BadRequestError, NotFoundError } from "../../common/errors.js";
import { audioContentType, slugify } from "../../../utils/audioUtils.js";
import { DRIVE_KEY_SETTING, DRIVE_SERVICE } from "./drive-constants.js";
import type { StreamResult } from "../media/media-engine.js";

const EXTERNAL_ID_PREFIX = "ext:gdrive-file:";
/** Drive files already imported once: one of these without a track was deleted by the owner. */
const IMPORTED_SETTING = "gdriveImported";
const SETTINGS = [DRIVE_KEY_SETTING, "gdriveFolders", "gdriveFolderId", "gdriveFolderName", "gdriveLastSync", "gdrivePlaylists", IMPORTED_SETTING];
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const FILES_URL = "https://www.googleapis.com/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
// Formats browsers decode as they are: Drive audio is relayed, never transcoded.
const AUDIO_EXTENSIONS = new Set([".mp3", ".flac", ".ogg", ".opus", ".wav", ".m4a", ".aac"]);

interface ServiceAccount {
	client_email: string;
	private_key: string;
}

interface LinkedFolder {
	id: string;
	name: string;
}

interface DriveFile {
	id: string;
	name: string;
	mimeType: string;
	size?: string;
	/** First-level subfolder it sits under, at any depth; its playlist. Missing for files in the root. */
	section?: { id: string; name: string };
	/** Path inside its linked folder, for playlist order. */
	path: string;
}

export interface DriveSyncResult {
	added: number;
	updated: number;
	removed: number;
	failed: number;
}

export interface DriveSyncOptions {
	/** Re-read tags of already-imported Drive tracks and update their metadata/albums in place. */
	rescan?: boolean;
}

function cleanTag(value?: string | null): string | null {
	const trimmed = value?.trim();
	if (!trimmed) return null;
	const lower = trimmed.toLowerCase();
	return lower === "null" || lower === "undefined" ? null : trimmed;
}

function parseYear(common: any): number | null {
	if (common?.year) return Number(common.year) || null;
	if (common?.date) {
		const parsed = parseInt(String(common.date).slice(0, 4), 10);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
	}
	return null;
}

export function parseFolderId(input: string): string {
	const id = input.trim().match(/(?:\/folders\/|[?&]id=)([\w-]+)/)?.[1] ?? input.trim();
	if (!/^[\w-]{10,}$/.test(id)) throw new BadRequestError("Paste the link of a Google Drive folder");
	return id;
}

function parseServiceAccount(raw: string): ServiceAccount {
	let key: any;
	try {
		key = JSON.parse(raw);
	} catch {
		throw new BadRequestError("The service account key is not valid JSON");
	}
	if (key?.type !== "service_account" || !key.client_email || !key.private_key) {
		throw new BadRequestError("This is not a Google service account key");
	}
	return key;
}

/**
 * Read-only link to one or more Google Drive folders. The owner shares them with a
 * service account, so Google itself limits access to those folders, and there is
 * no consent screen or user token that can expire.
 *
 * Its tracks have no file_path: everything that works on local files (scanner
 * cleanup, downloads, tag writing, storage usage) already skips such tracks.
 */
export class GoogleDriveFolder {
	private token: { key: string; value: string; expiresAt: number } | null = null;
	private syncing = false;

	constructor(private database: DatabaseService) {
		// Up to 8.4 imports were not recorded: start from the tracks there are now,
		// so that one deleted before the next sync already stays out.
		if (this.database.getSetting(IMPORTED_SETTING) == null) {
			this.database.setSetting(IMPORTED_SETTING, JSON.stringify(this.linkedTracks().map((t) => t.external_id)));
		}
	}

	isSyncing(): boolean {
		return this.syncing;
	}

	getStatus() {
		const key = this.database.getSetting(DRIVE_KEY_SETTING);
		const folders = this.linkedFolders();
		return {
			connected: !!key && folders.length > 0,
			folders,
			clientEmail: key ? parseServiceAccount(key).client_email : null,
			lastSync: this.database.getSetting("gdriveLastSync") || null,
			trackCount: this.linkedTracks().length,
		};
	}

	/** Links one more folder, verifying access before saving. Without `serviceAccount` the stored key is kept. */
	async connect(folder: string, serviceAccount?: string): Promise<void> {
		const rawKey = serviceAccount?.trim() || this.database.getSetting(DRIVE_KEY_SETTING);
		if (!rawKey) throw new BadRequestError("The service account key is required");
		const { client_email } = parseServiceAccount(rawKey);
		const folderId = parseFolderId(folder);

		let info: { name: string; mimeType: string };
		try {
			info = await this.getFile(rawKey, folderId);
		} catch (error: any) {
			const status = error.response?.status;
			if (status === 404) {
				throw new BadRequestError(`Folder not found. Share it with ${client_email} as Viewer, then try again`);
			}
			const reason = error.response?.data?.error_description || error.response?.data?.error?.message || error.message;
			throw new BadRequestError(`Google refused the connection: ${reason}`);
		}
		if (info.mimeType !== FOLDER_MIME) throw new BadRequestError("The link points to a file, not a folder");

		this.database.setSetting(DRIVE_KEY_SETTING, rawKey);
		const folders = this.linkedFolders();
		const linked = folders.find((f) => f.id === folderId);
		if (linked) linked.name = info.name;
		else folders.push({ id: folderId, name: info.name });
		this.database.setSetting("gdriveFolders", JSON.stringify(folders));
	}

	/** Unlinks one folder. The next sync drops its tracks, unless another linked folder holds them too. */
	removeFolder(id: string): void {
		const folders = this.linkedFolders();
		const rest = folders.filter((f) => f.id !== id);
		if (rest.length === folders.length) throw new NotFoundError("This folder is not linked");
		if (rest.length === 0) throw new BadRequestError("This is the only linked folder: disconnect Google Drive instead");
		this.database.setSetting("gdriveFolders", JSON.stringify(rest));
	}

	/** Forgets the key and the folders, and drops their tracks from the library. */
	disconnect(): void {
		this.removeTracks(this.linkedTracks().map((t) => t.id));
		this.syncPlaylists([]);
		for (const key of SETTINGS) this.database.setSetting(key, "");
		this.token = null;
	}

	/**
	 * Mirrors the linked folders into the library: adds new files, drops the ones that
	 * are gone. A track the owner deleted is not imported again while its file stays there.
	 * With `options.rescan`, already-imported Drive tracks also have their tags re-read
	 * and updated in place (preserving track ids and playlists).
	 */
	async sync(
		onProgress?: (done: number, total: number) => void,
		options?: DriveSyncOptions,
	): Promise<DriveSyncResult> {
		const rawKey = this.database.getSetting(DRIVE_KEY_SETTING);
		const folders = this.linkedFolders();
		if (!rawKey || folders.length === 0) throw new BadRequestError("No Google Drive folder is connected");
		if (this.syncing) throw new Error("A Google Drive sync is already running");

		this.syncing = true;
		try {
			// Any listing error aborts here, so an unreachable folder never empties the library.
			// shortcut: one unreachable folder also holds back the others, record each
			// track's linked folder if that becomes a nuisance.
			const files: DriveFile[] = [];
			for (const folder of folders) {
				try {
					const root = await this.getFile(rawKey, folder.id);
					files.push(...await this.listAudio(rawKey, { id: folder.id, name: root.name }));
				} catch (error: any) {
					throw new Error(`Could not read the folder "${folder.name}": ${error.message}`);
				}
			}

			const imported = new Set<string>(JSON.parse(this.database.getSetting(IMPORTED_SETTING) || "[]"));
			const known = new Set(
				(this.database.db.prepare("SELECT external_id FROM tracks WHERE external_id LIKE ?")
					.all(`${EXTERNAL_ID_PREFIX}%`) as { external_id: string }[]).map((r) => r.external_id),
			);
			const existingByExternalId = new Map(this.linkedTracks().map((t) => [t.external_id, t.id]));

			// A linked folder may sit inside another one, so the same file can be listed twice.
			const uniqueFiles = [...new Map(files.map((f) => [f.id, f])).values()];
			const fresh = uniqueFiles.filter((f) => {
				const externalId = EXTERNAL_ID_PREFIX + f.id;
				return !known.has(externalId) && !imported.has(externalId);
			});
			const toRefresh = options?.rescan
				? uniqueFiles.filter((f) => existingByExternalId.has(EXTERNAL_ID_PREFIX + f.id))
				: [];

			const total = fresh.length + toRefresh.length;
			let done = 0;
			let added = 0;
			let updated = 0;
			let failed = 0;
			const limit = pLimit(4);

			await Promise.all([
				...fresh.map((file) => limit(async () => {
					try {
						this.addTrack(file, await this.readTags(rawKey, file));
						known.add(EXTERNAL_ID_PREFIX + file.id);
						added++;
					} catch (error: any) {
						failed++;
						console.warn(`[GoogleDrive] Could not import "${file.name}": ${error.message}`);
					}
					onProgress?.(++done, total);
				})),
				...toRefresh.map((file) => limit(async () => {
					try {
						const trackId = existingByExternalId.get(EXTERNAL_ID_PREFIX + file.id)!;
						this.refreshTrack(trackId, file, await this.readTags(rawKey, file));
						updated++;
					} catch (error: any) {
						failed++;
						console.warn(`[GoogleDrive] Could not refresh "${file.name}": ${error.message}`);
					}
					onProgress?.(++done, total);
				})),
			]);

			const present = new Set(files.map((f) => EXTERNAL_ID_PREFIX + f.id));
			this.database.setSetting(IMPORTED_SETTING, JSON.stringify([...present].filter((id) => known.has(id) || imported.has(id))));
			const gone = this.linkedTracks().filter((t) => !present.has(t.external_id));
			this.removeTracks(gone.map((t) => t.id));
			this.syncPlaylists(files);

			this.database.setSetting("gdriveLastSync", new Date().toISOString());
			return { added, updated, removed: gone.length, failed };
		} finally {
			this.syncing = false;
		}
	}

	async getStream(track: Track, range?: string): Promise<StreamResult> {
		const rawKey = this.database.getSetting(DRIVE_KEY_SETTING);
		if (!rawKey || !track.external_id) throw new NotFoundError("Google Drive is not connected");
		try {
			const response = await this.openFile(rawKey, track.external_id.slice(EXTERNAL_ID_PREFIX.length), range);
			const length = response.headers["content-length"];
			return {
				stream: response.data,
				contentType: audioContentType(track.format),
				contentLength: length ? Number(length) : undefined,
				contentRange: response.headers["content-range"],
				statusCode: response.status,
			};
		} catch (error: any) {
			if (error.response?.status === 404) throw new NotFoundError("File no longer available on Google Drive");
			// The Axios error carries the access token in its request config: never rethrow it.
			throw new Error(`Google Drive stream failed: ${error.message}`);
		}
	}

	private linkedFolders(): LinkedFolder[] {
		const folders = this.database.getSetting("gdriveFolders");
		if (folders) return JSON.parse(folders);
		// Up to 8.3 there was a single folder, in two settings of its own.
		const id = this.database.getSetting("gdriveFolderId");
		return id ? [{ id, name: this.database.getSetting("gdriveFolderName") || id }] : [];
	}

	private linkedTracks() {
		return this.database.db
			.prepare("SELECT id, external_id FROM tracks WHERE service = ? AND file_path IS NULL")
			.all(DRIVE_SERVICE) as { id: number; external_id: string }[];
	}

	private removeTracks(ids: number[]): void {
		if (ids.length > 0) this.database.deleteTracksBatch(ids);
		const emptyAlbums = this.database.db.prepare(`
			SELECT id FROM albums WHERE slug LIKE 'gdrive-%' AND is_release = 0
			AND NOT EXISTS (SELECT 1 FROM tracks WHERE tracks.album_id = albums.id)
		`).all() as { id: number }[];
		if (emptyAlbums.length > 0) this.database.deleteAlbumsBatch(emptyAlbums.map((a) => a.id));
	}

	/**
	 * One private playlist per first-level subfolder of each linked folder, holding every track below it.
	 * Only Drive tracks are touched, so local tracks the owner adds stay. A playlist
	 * the owner deleted is not created again. Its name follows the folder on Drive
	 * until the owner renames it here.
	 */
	private syncPlaylists(files: DriveFile[]): void {
		const { db } = this.database;
		// `name` is the folder name last applied; 8.2.0 stored the bare playlist id.
		const playlists: Record<string, number | { id: number; name: string }> = JSON.parse(this.database.getSetting("gdrivePlaylists") || "{}");
		const trackIds = new Map(this.linkedTracks().map((t) => [t.external_id, t.id]));

		const sections = new Map<string, { name: string; tracks: number[] }>();
		for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }))) {
			const trackId = trackIds.get(EXTERNAL_ID_PREFIX + file.id);
			if (!file.section || trackId === undefined) continue;
			const section = sections.get(file.section.id) ?? { name: file.section.name.trim(), tracks: [] };
			section.tracks.push(trackId);
			sections.set(file.section.id, section);
		}

		const owner = db.prepare("SELECT username FROM admin WHERE id = ?")
			.get(this.database.getPrimaryAdminId()) as { username: string } | undefined;
		const clear = db.prepare(`
			DELETE FROM playlist_tracks WHERE playlist_id = ?
			AND track_id IN (SELECT id FROM tracks WHERE service = ? AND file_path IS NULL)
		`);
		const last = db.prepare("SELECT COALESCE(MAX(position), 0) AS position FROM playlist_tracks WHERE playlist_id = ?");
		const add = db.prepare("INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)");

		db.transaction(() => {
			for (const [folderId, { name, tracks }] of sections) {
				const link = playlists[folderId]
					?? { id: this.database.createPlaylist(name, owner?.username ?? "admin", "From Google Drive"), name };
				const { id, name: lastName } = typeof link === "number" ? { id: link, name: undefined } : link;
				playlists[folderId] = { id, name };
				const playlist = this.database.getPlaylist(id);
				if (!playlist) continue;
				// Without a last name nobody can tell who renamed what: Drive wins that once.
				if (playlist.name !== name && (lastName === undefined || playlist.name === lastName)) {
					this.database.updatePlaylistDetails(id, name);
				}
				clear.run(id, DRIVE_SERVICE);
				const { position } = last.get(id) as { position: number };
				tracks.forEach((trackId, i) => add.run(id, trackId, position + i + 1));
			}
			for (const [folderId, link] of Object.entries(playlists)) {
				if (sections.has(folderId)) continue;
				const id = typeof link === "number" ? link : link.id;
				clear.run(id, DRIVE_SERVICE);
				if (this.database.getPlaylistTracks(id).length === 0) this.database.deletePlaylist(id);
				delete playlists[folderId];
			}
			this.database.setSetting("gdrivePlaylists", JSON.stringify(playlists));
		})();
	}

	private async headers(rawKey: string): Promise<Record<string, string>> {
		if (this.token?.key !== rawKey || this.token.expiresAt < Date.now()) {
			const account = parseServiceAccount(rawKey);
			let assertion: string;
			try {
				assertion = jwt.sign(
					{ scope: "https://www.googleapis.com/auth/drive.readonly" },
					account.private_key,
					{ algorithm: "RS256", issuer: account.client_email, audience: TOKEN_URL, expiresIn: "1h" },
				);
			} catch {
				throw new BadRequestError("The private key inside the service account key is not valid");
			}
			const { data } = await axios.post(TOKEN_URL, new URLSearchParams({
				grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
				assertion,
			}));
			this.token = {
				key: rawKey,
				value: data.access_token,
				expiresAt: Date.now() + (data.expires_in - 60) * 1000,
			};
		}
		return { Authorization: `Bearer ${this.token.value}` };
	}

	private async getFile(rawKey: string, id: string): Promise<{ name: string; mimeType: string }> {
		const { data } = await axios.get(`${FILES_URL}/${id}`, {
			headers: await this.headers(rawKey),
			params: { fields: "name,mimeType", supportsAllDrives: true },
		});
		return data;
	}

	private async openFile(rawKey: string, id: string, range?: string) {
		const headers = await this.headers(rawKey);
		return axios.get<Readable>(`${FILES_URL}/${id}`, {
			headers: range ? { ...headers, Range: range } : headers,
			params: { alt: "media", supportsAllDrives: true },
			responseType: "stream",
		});
	}

	private async listAudio(rawKey: string, root: { id: string; name: string }): Promise<DriveFile[]> {
		const audio: DriveFile[] = [];
		const queue: (Pick<DriveFile, "section" | "path"> & { id: string; name: string })[] = [{ ...root, path: "" }];
		for (let folder = queue.shift(); folder; folder = queue.shift()) {
			let pageToken: string | undefined;
			do {
				const { data }: { data: any } = await axios.get(FILES_URL, {
					headers: await this.headers(rawKey),
					params: {
						q: `'${folder.id}' in parents and trashed = false`,
						fields: "nextPageToken,files(id,name,mimeType,size)",
						pageSize: 1000,
						supportsAllDrives: true,
						includeItemsFromAllDrives: true,
						pageToken,
					},
				});
				for (const file of data.files) {
					const filePath = `${folder.path}/${file.name}`;
					if (file.mimeType === FOLDER_MIME) {
						const child = { id: file.id, name: file.name };
						queue.push({ ...child, section: folder.section ?? child, path: filePath });
					} else if (AUDIO_EXTENSIONS.has(path.extname(file.name).toLowerCase())) {
						audio.push({ ...file, section: folder.section, path: filePath });
					}
				}
				pageToken = data.nextPageToken;
			} while (pageToken);
		}
		return audio;
	}

	/** Reads only as much of the file as the tag parser asks for, then hangs up. */
	private async readTags(rawKey: string, file: DriveFile) {
		const { data: stream } = await this.openFile(rawKey, file.id);
		let networkError: Error | undefined;
		stream.on("error", (error) => { networkError = error; });
		try {
			return await parseStream(
				stream,
				{ mimeType: audioContentType(path.extname(file.name)), size: Number(file.size) || undefined },
				{ skipCovers: true },
			);
		} catch {
			if (networkError) throw networkError;
			return null; // Unreadable tags: the file name is the title, as for local files.
		} finally {
			stream.destroy();
		}
	}

	private addTrack(file: DriveFile, metadata: Awaited<ReturnType<typeof parseStream>> | null): void {
		const { common, format } = metadata ?? {};
		const ext = path.extname(file.name);
		const artistId = this.findOrCreateArtist(cleanTag(common?.artist) ?? undefined);
		const ownerId = this.database.getPrimaryAdminId();
		this.database.createTrack({
			title: cleanTag(common?.title) || path.basename(file.name, ext),
			album_id: this.findOrCreateAlbum(common, ownerId),
			artist_id: artistId,
			owner_id: ownerId,
			track_num: common?.track?.no || null,
			duration: format?.duration || null,
			file_path: null,
			format: ext.slice(1).toLowerCase(),
			bitrate: format?.bitrate ? Math.round(format.bitrate / 1000) : null,
			sample_rate: format?.sampleRate || null,
			lossless_path: null,
			waveform: null,
			year: parseYear(common),
			genre: common?.genre?.filter(Boolean).join(", ") || null,
			url: null,
			service: DRIVE_SERVICE,
			external_id: EXTERNAL_ID_PREFIX + file.id,
			external_artwork: null,
			price: 0,
			price_usdc: 0,
			currency: "ETH",
			hash: null,
			mime_type: audioContentType(ext),
			file_size: 0, // Takes no space on this server, so it must not count against quotas.
		} as Parameters<DatabaseService["createTrack"]>[0]);
	}

	/**
	 * Re-applies tags from Drive to an existing track in place, preserving its row id
	 * (and therefore every playlist, play history and star pointing at it).
	 * Moves tracks out of old folder-named `gdrive-` albums into metadata albums or `null`,
	 * while leaving releases, published albums and manually assigned albums untouched.
	 */
	private refreshTrack(trackId: number, file: DriveFile, metadata: Awaited<ReturnType<typeof parseStream>> | null): void {
		const existing = this.database.getTrack(trackId);
		if (!existing) return;
		const { common, format } = metadata ?? {};
		const ext = path.extname(file.name);
		const ownerId = existing.owner_id ?? this.database.getPrimaryAdminId();

		const currentAlbum = existing.album_id ? this.database.getAlbum(existing.album_id) : null;
		const keepCurrentAlbum = !!currentAlbum && (
			currentAlbum.is_release ||
			currentAlbum.visibility !== "private" ||
			!currentAlbum.slug.startsWith("gdrive-")
		);
		const album_id = keepCurrentAlbum ? existing.album_id : this.findOrCreateAlbum(common, ownerId);

		const tagArtist = cleanTag(common?.artist);
		const artist_id = tagArtist
			? this.findOrCreateArtist(tagArtist)
			: (existing.artist_id ?? this.findOrCreateArtist(undefined));
		const tagTitle = cleanTag(common?.title);
		const genre = common?.genre?.filter(Boolean).join(", ") || null;
		const year = parseYear(common);

		const updates: Record<string, any> = {
			title: tagTitle || existing.title || path.basename(file.name, ext),
			album_id,
			artist_id,
			track_num: common?.track?.no || existing.track_num || null,
			duration: format?.duration || existing.duration || null,
			format: ext.slice(1).toLowerCase(),
			bitrate: format?.bitrate ? Math.round(format.bitrate / 1000) : existing.bitrate,
			sample_rate: format?.sampleRate || existing.sample_rate,
			year: year ?? existing.year,
			genre: genre ?? existing.genre,
			mime_type: audioContentType(ext),
		};
		if (tagArtist && existing.artist_id !== artist_id) {
			updates.artist_name = null;
		}
		this.database.updateTrack(trackId, updates);
	}

	private findOrCreateArtist(tag?: string): number {
		const name = tag?.trim() || "Unknown Artist";
		return this.database.getArtistByName(name)?.id
			?? this.database.createArtist(name, undefined, undefined, undefined, undefined, undefined, "private");
	}

	/**
	 * Creates or finds a private Drive album strictly from the file's album tag.
	 * Files without an album tag stay standalone (`null`) instead of using folder names,
	 * which are reserved for playlists. Always uses a `gdrive-tag-` slug so a Drive track
	 * never joins a public release by title collision.
	 */
	private findOrCreateAlbum(common: any, ownerId: number | null): number | null {
		const title = cleanTag(common?.album);
		if (!title) return null;
		const albumArtist = cleanTag(common?.albumartist) || cleanTag(common?.artist) || null;
		const artistId = this.findOrCreateArtist(albumArtist ?? undefined);
		const titleSlug = slugify(title) || crypto.createHash("sha256").update(title.toLowerCase()).digest("hex").slice(0, 12);
		const slug = `gdrive-tag-${artistId}-${titleSlug}`;
		const existing = this.database.getAlbumBySlug(slug);
		if (existing) return existing.id;
		const year = parseYear(common);
		return this.database.createAlbum({
			title,
			slug,
			artist_id: artistId,
			album_artist: albumArtist,
			owner_id: ownerId,
			date: year ? `${year}-01-01` : null,
			year,
			cover_path: null,
			genre: common?.genre?.filter(Boolean).join(", ") || "Library",
			description: "Imported from Google Drive",
			type: "album",
			download: null, price: 0, price_usdc: 0, currency: "ETH", external_links: null,
			is_public: false, visibility: "private", is_release: false, published_at: null,
			published_to_zen: false, published_to_ap: false, license: null, status: "draft",
		} as Parameters<DatabaseService["createAlbum"]>[0]);
	}
}
