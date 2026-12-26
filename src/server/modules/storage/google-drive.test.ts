import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import crypto from "crypto";
import { PassThrough, Readable } from "stream";
import axios from "axios";
import { createDatabase } from "../../core/database.js";
import { VisibilityProfile } from "../../common/visibility.js";

/** Per-file metadata returned by the mocked `parseStream`, keyed by Drive file id. */
let fileTags: Record<string, { common?: Record<string, any>; format?: Record<string, any> }> = {};

jest.unstable_mockModule("music-metadata", () => ({
	parseFile: async () => ({ common: {}, format: {} }),
	parseStream: async (stream: Readable) => {
		const chunks: Buffer[] = [];
		for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		const id = Buffer.concat(chunks).toString("utf8");
		const tags = fileTags[id];
		return { common: tags?.common ?? {}, format: tags?.format ?? {} };
	},
}));

const { Scanner } = await import("../catalog/scanner.js");
const { MediaEngine, sendStreamResult } = await import("../media/media-engine.js");
const { GoogleDriveFolder, parseFolderId } = await import("./google-drive.js");

const FOLDER = "root-folder-id";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const KEY = JSON.stringify({
	type: "service_account",
	client_email: "reader@example.iam.gserviceaccount.com",
	private_key: crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
});

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: {} } });

describe("GoogleDriveFolder", () => {
	let db: any;
	let drive: InstanceType<typeof GoogleDriveFolder>;
	/** Folder id -> children, as the Drive API would list them. */
	let tree: Record<string, any[]>;
	let mediaRequests: any[];
	let get: any;

	beforeEach(async () => {
		jest.spyOn(console, "log").mockImplementation(() => {});
		jest.spyOn(console, "warn").mockImplementation(() => {});
		db = createDatabase(":memory:");
		drive = new GoogleDriveFolder(db);
		mediaRequests = [];
		fileTags = {};
		tree = {
			[FOLDER]: [
				{ id: "album-folder-1", name: "First Album", mimeType: FOLDER_MIME },
				{ id: "file-loose", name: "Loose.mp3", mimeType: "audio/mpeg", size: "10" },
				{ id: "file-cover", name: "cover.jpg", mimeType: "image/jpeg" },
			],
			"album-folder-1": [{ id: "file-nested", name: "Nested.flac", mimeType: "audio/flac", size: "10" }],
		};
		jest.spyOn(axios, "post").mockResolvedValue({ data: { access_token: "token", expires_in: 3600 } });
		get = jest.spyOn(axios, "get").mockImplementation(async (url: string, config: any) => {
			if (config.params.q) return { data: { files: tree[config.params.q.split("'")[1]] ?? [] } };
			const id = url.split("/").pop()!;
			if (config.params.alt === "media") {
				mediaRequests.push({ id, range: config.headers.Range });
				return {
					data: Readable.from([Buffer.from(id)]),
					status: config.headers.Range ? 206 : 200,
					headers: { "content-length": String(id.length), "content-range": config.headers.Range && "bytes 0-4/5" },
				};
			}
			if (!tree[id]) throw httpError(404);
			return { data: { name: "My Music", mimeType: FOLDER_MIME } };
		});
		await drive.connect(`https://drive.google.com/drive/folders/${FOLDER}?usp=sharing`, KEY);
	});

	afterEach(() => {
		jest.restoreAllMocks();
		db.db.close();
	});

	const tracks = () => db.db.prepare("SELECT * FROM tracks ORDER BY title").all() as any[];

	it("accepts folder links and ids, and nothing that could alter the Drive query", () => {
		expect(parseFolderId("https://drive.google.com/drive/u/0/folders/abc_DEF-123456?usp=x")).toBe("abc_DEF-123456");
		expect(parseFolderId("abc_DEF-123456")).toBe("abc_DEF-123456");
		expect(() => parseFolderId("x' in parents or 'y")).toThrow("Google Drive folder");
	});

	it("does not save a folder it cannot open", async () => {
		await expect(drive.connect("another-folder-id")).rejects.toThrow("Share it with reader@example.iam.gserviceaccount.com");
		expect(drive.getStatus().folders).toEqual([{ id: FOLDER, name: "My Music" }]);
	});

	it("never includes the key in the status", () => {
		expect(JSON.stringify(drive.getStatus())).not.toContain("PRIVATE KEY");
	});

	it("imports untagged audio without creating folder-named albums, once", async () => {
		expect(await drive.sync()).toEqual({ added: 2, updated: 0, removed: 0, failed: 0 });
		expect(await drive.sync()).toEqual({ added: 0, updated: 0, removed: 0, failed: 0 });

		expect(tracks().map((t) => [t.title, t.format, t.file_path, t.album_id])).toEqual([
			["Loose", "mp3", null, null],
			["Nested", "flac", null, null],
		]);
		const albums = db.db.prepare("SELECT title, visibility FROM albums WHERE slug LIKE 'gdrive-%' ORDER BY title").all();
		expect(albums).toEqual([]);
	});

	it("creates private albums only from metadata tags, keyed by artist and album title", async () => {
		tree[FOLDER].push({ id: "album-folder-2", name: "CHICAGO JAZZ", mimeType: FOLDER_MIME });
		tree["album-folder-2"] = [
			{ id: "file-same-album", name: "Track 2.mp3", mimeType: "audio/mpeg", size: "10" },
			{ id: "file-other-artist", name: "Other.mp3", mimeType: "audio/mpeg", size: "10" },
		];
		fileTags = {
			"file-nested": { common: { title: "Xtal", artist: "Aphex Twin", album: "Selected Ambient Works", year: 1992, genre: ["Ambient"], track: { no: 1 } }, format: { duration: 291 } },
			"file-same-album": { common: { title: "Tha", artist: "Aphex Twin", album: "Selected Ambient Works", year: 1992, track: { no: 2 } } },
			"file-other-artist": { common: { title: "Homonym", artist: "Another Artist", album: "Selected Ambient Works" } },
			"file-loose": { common: { title: "No Album", artist: "Abstructure", album: "null" } },
		};

		// A public release with the same title must never absorb Drive tracks.
		const publicArtistId = db.createArtist("Aphex Twin", undefined, undefined, undefined, undefined, undefined, "public");
		const publicReleaseId = db.createAlbum({
			title: "Selected Ambient Works",
			slug: "selected-ambient-works",
			artist_id: publicArtistId,
			owner_id: db.getPrimaryAdminId(),
			is_public: true,
			visibility: "public",
			is_release: true,
			status: "released",
			type: "album",
		});

		expect(await drive.sync()).toEqual({ added: 4, updated: 0, removed: 0, failed: 0 });

		const driveAlbums = db.db.prepare("SELECT id, title, slug, visibility, is_release FROM albums WHERE slug LIKE 'gdrive-%' ORDER BY id").all() as any[];
		expect(driveAlbums).toHaveLength(2);
		expect(driveAlbums.every((a) => a.visibility === "private" && a.is_release === 0)).toBe(true);
		expect(driveAlbums.every((a) => a.id !== publicReleaseId)).toBe(true);

		const byTitle = new Map(tracks().map((t) => [t.title, t]));
		// Same artist + album across two different Drive folders share one private Drive album.
		expect(byTitle.get("Xtal").album_id).toBe(byTitle.get("Tha").album_id);
		expect(byTitle.get("Xtal").album_id).not.toBe(publicReleaseId);
		// Different artist with the same album title gets a separate album.
		expect(byTitle.get("Homonym").album_id).not.toBe(byTitle.get("Xtal").album_id);
		// "null" album tag is treated as missing -> standalone track.
		expect(byTitle.get("No Album").album_id).toBeNull();
	});

	it("drops tracks removed from the folder, with their empty metadata album", async () => {
		fileTags = {
			"file-nested": { common: { title: "Nested", artist: "Artist A", album: "Tagged Album" } },
		};
		await drive.sync();
		expect(db.db.prepare("SELECT COUNT(*) AS n FROM albums WHERE title = 'Tagged Album'").get().n).toBe(1);
		tree["album-folder-1"] = [];
		expect(await drive.sync()).toEqual({ added: 0, updated: 0, removed: 1, failed: 0 });
		expect(tracks().map((t) => t.title)).toEqual(["Loose"]);
		expect(db.db.prepare("SELECT COUNT(*) AS n FROM albums WHERE title = 'Tagged Album'").get().n).toBe(0);
	});

	it("does not bring back a track the owner deleted, until its folder is linked again", async () => {
		await drive.sync();
		db.deleteTracksBatch(tracks().map((t) => t.id));
		expect(await drive.sync()).toEqual({ added: 0, updated: 0, removed: 0, failed: 0 });
		tree[FOLDER].push({ id: "file-new", name: "New.mp3", mimeType: "audio/mpeg", size: "10" });
		await drive.sync();
		expect(tracks().map((t) => t.title)).toEqual(["New"]);

		drive.disconnect();
		await drive.connect(FOLDER, KEY);
		expect((await drive.sync()).added).toBe(3);
	});

	it("respects deletions made right after updating from a version that did not record imports", async () => {
		await drive.sync();
		db.db.prepare("DELETE FROM settings WHERE key = 'gdriveImported'").run();
		drive = new GoogleDriveFolder(db);
		db.deleteTracksBatch(tracks().map((t) => t.id));
		expect((await drive.sync()).added).toBe(0);
	});

	it("retries a file whose import failed", async () => {
		const impl = get.getMockImplementation();
		get.mockImplementation(async (url: string, config: any) => {
			if (config.params.alt === "media") throw httpError(500);
			return impl(url, config);
		});
		expect(await drive.sync()).toEqual({ added: 0, updated: 0, removed: 0, failed: 2 });
		get.mockImplementation(impl);
		expect((await drive.sync()).added).toBe(2);
	});

	describe("rescan", () => {
		it("fixes legacy folder-named albums in place without losing Drive or custom playlists", async () => {
			tree[FOLDER] = [{ id: "acid-folder", name: "ACID HOUSE", mimeType: FOLDER_MIME }];
			tree["acid-folder"] = [
				{ id: "file-untagged", name: "Raw Acid.mp3", mimeType: "audio/mpeg", size: "10" },
				{ id: "file-tagged", name: "Tagged Acid.mp3", mimeType: "audio/mpeg", size: "10" },
			];
			fileTags = {
				"file-untagged": { common: { title: "Raw Acid", artist: "Abstructure" } },
				"file-tagged": { common: { title: "Tagged Acid", artist: "Phuture", album: "Acid Tracks", year: 1987, genre: ["Acid House"] } },
			};

			await drive.sync();

			// Simulate legacy state (pre-8.7.0): both tracks point to a folder-named `gdrive-` album
			// owned by Abstructure, and are also inside a user-created custom playlist.
			const abstructureId = db.getArtistByName("Abstructure").id;
			const legacyAlbumId = db.createAlbum({
				title: "ACID HOUSE",
				slug: "gdrive-acid-folder-acid-house",
				artist_id: abstructureId,
				album_artist: "Abstructure",
				owner_id: db.getPrimaryAdminId(),
				is_public: false,
				visibility: "private",
				is_release: false,
				status: "draft",
				type: "album",
			});
			const beforeTracks = tracks();
			const rawTrackBefore = beforeTracks.find((t) => t.title === "Raw Acid");
			const taggedTrackBefore = beforeTracks.find((t) => t.title === "Tagged Acid");
			db.updateTrack(rawTrackBefore.id, { album_id: legacyAlbumId, genre: "Manually Tagged" });
			db.updateTrack(taggedTrackBefore.id, { album_id: legacyAlbumId });
			// Delete the newly-created metadata album so both tracks only live in legacyAlbumId.
			db.db.prepare("DELETE FROM albums WHERE slug LIKE 'gdrive-tag-%'").run();

			const customPlaylistId = db.createPlaylist("My Set", "admin");
			db.addTrackToPlaylist(customPlaylistId, rawTrackBefore.id);
			db.addTrackToPlaylist(customPlaylistId, taggedTrackBefore.id);

			const result = await drive.sync(undefined, { rescan: true });
			expect(result).toEqual({ added: 0, updated: 2, removed: 0, failed: 0 });

			// Same row ids preserved -> playlists keep all tracks.
			const rawAfter = db.getTrack(rawTrackBefore.id);
			const taggedAfter = db.getTrack(taggedTrackBefore.id);
			expect(rawAfter.album_id).toBeNull();
			// Manual metadata on an untagged field is not wiped by rescan.
			expect(rawAfter.genre).toBe("Manually Tagged");
			expect(taggedAfter.album_title).toBe("Acid Tracks");
			expect(taggedAfter.year).toBe(1987);

			// Legacy folder-named album is gone.
			expect(db.getAlbum(legacyAlbumId)).toBeUndefined();

			// Both the Drive folder playlist and custom playlist are intact.
			const drivePlaylist = (db.getPlaylists("admin", VisibilityProfile.ALL_ACCESS) as any[]).find((p) => p.name === "ACID HOUSE");
			expect(drivePlaylist).toBeDefined();
			expect(db.getPlaylistTracks(drivePlaylist.id).map((t: any) => t.id).sort()).toEqual([rawTrackBefore.id, taggedTrackBefore.id].sort());
			expect(db.getPlaylistTracks(customPlaylistId).map((t: any) => t.id)).toEqual([rawTrackBefore.id, taggedTrackBefore.id]);
		});

		it("keeps deleted Drive tracks out and preserves release or manual album assignments during rescan", async () => {
			fileTags = {
				"file-loose": { common: { title: "Loose", artist: "Artist A" } },
				"file-nested": { common: { title: "Nested", artist: "Artist B" } },
			};
			await drive.sync();

			const loose = tracks().find((t) => t.title === "Loose");
			const nested = tracks().find((t) => t.title === "Nested");

			// Owner deletes "Nested" and manually moves "Loose" into a custom non-gdrive album.
			db.deleteTracksBatch([nested.id]);
			const manualAlbumId = db.createAlbum({
				title: "Curated Compilation",
				slug: "curated-compilation",
				artist_id: loose.artist_id,
				owner_id: db.getPrimaryAdminId(),
				is_public: false,
				visibility: "private",
				is_release: false,
				status: "draft",
				type: "album",
			});
			db.updateTrack(loose.id, { album_id: manualAlbumId });

			// Even if the file on Drive now has an album tag, the manual album stays, and deleted track stays out.
			fileTags["file-loose"] = { common: { title: "Loose (Remaster)", artist: "Artist A", album: "Drive Tag Album" } };
			expect(await drive.sync(undefined, { rescan: true })).toEqual({ added: 0, updated: 1, removed: 0, failed: 0 });

			expect(tracks()).toHaveLength(1);
			expect(db.getTrack(loose.id).album_id).toBe(manualAlbumId);
			expect(db.getTrack(loose.id).title).toBe("Loose (Remaster)");
		});

		it("runs during Scanner.scanDirectory and reports progress", async () => {
			fileTags = {
				"file-nested": { common: { title: "Nested", artist: "Artist A", album: "Real Album" } },
			};
			await drive.sync();
			// Assign an old folder-named album to verify Scanner.scanDirectory repairs it.
			const legacyAlbumId = db.createAlbum({
				title: "First Album",
				slug: "gdrive-album-folder-1-first-album",
				artist_id: db.getArtistByName("Artist A").id,
				owner_id: db.getPrimaryAdminId(),
				is_public: false,
				visibility: "private",
				is_release: false,
				status: "draft",
				type: "album",
			});
			const nestedBefore = tracks().find((t) => t.title === "Nested");
			db.updateTrack(nestedBefore.id, { album_id: legacyAlbumId });
			db.db.prepare("DELETE FROM albums WHERE slug LIKE 'gdrive-tag-%'").run();

			const scanner = new Scanner(db, { pathExists: async () => false, readdir: async () => [] } as any, undefined, drive);
			const messages: (string | undefined)[] = [];
			const scanResult = await scanner.scanDirectory("/nonexistent-music-dir", (_done, _total, msg) => messages.push(msg));

			expect(scanResult.failed).toEqual([]);
			expect(scanResult.successful).toHaveLength(2);
			expect(messages.some((m) => m?.includes("Google Drive"))).toBe(true);
			expect(db.getTrack(nestedBefore.id).album_title).toBe("Real Album");
			expect(db.getAlbum(legacyAlbumId)).toBeUndefined();
		});

		it("rejects overlapping syncs", async () => {
			let release!: () => void;
			const gate = new Promise<void>((r) => { release = r; });
			const impl = get.getMockImplementation();
			get.mockImplementation(async (url: string, config: any) => {
				if (config.params.alt === "media") await gate;
				return impl(url, config);
			});

			const first = drive.sync();
			expect(drive.isSyncing()).toBe(true);
			await expect(drive.sync()).rejects.toThrow("already running");
			release();
			await first;
			expect(drive.isSyncing()).toBe(false);
		});
	});

	describe("playlists", () => {
		const playlists = () => (db.getPlaylists("admin", VisibilityProfile.ALL_ACCESS) as any[]).map((p) => ({
			name: p.name, isPublic: p.isPublic, tracks: db.getPlaylistTracks(p.id).map((t: any) => t.title),
		}));

		beforeEach(() => {
			tree["album-folder-1"] = [
				{ id: "file-10", name: "10 Ten.mp3", mimeType: "audio/mpeg" },
				{ id: "deep-folder-1", name: "Deep", mimeType: FOLDER_MIME },
				{ id: "file-2", name: "2 Two.mp3", mimeType: "audio/mpeg" },
			];
			tree["deep-folder-1"] = [{ id: "file-deep", name: "Below.mp3", mimeType: "audio/mpeg" }];
		});

		it("makes one private playlist per first-level subfolder, in name order", async () => {
			await drive.sync();
			await drive.sync();
			expect(playlists()).toEqual([{ name: "First Album", isPublic: 0, tracks: ["2 Two", "10 Ten", "Below"] }]);
		});

		it("follows files moved between subfolders and drops the playlist of an emptied one", async () => {
			await drive.sync();
			tree[FOLDER].push({ id: "album-folder-2", name: "Second", mimeType: FOLDER_MIME });
			tree["album-folder-2"] = tree["album-folder-1"];
			tree["album-folder-1"] = [];
			await drive.sync();
			expect(playlists()).toEqual([{ name: "Second", isPublic: 0, tracks: ["2 Two", "10 Ten", "Below"] }]);
		});

		it("follows a folder renamed on Drive, unless the owner renamed the playlist", async () => {
			await drive.sync();
			tree[FOLDER][0].name = "Renamed";
			await drive.sync();
			expect(playlists().map((p) => p.name)).toEqual(["Renamed"]);

			db.updatePlaylistDetails(db.getPlaylists("admin", VisibilityProfile.ALL_ACCESS)[0].id, "Mine");
			tree[FOLDER][0].name = "Renamed again";
			await drive.sync();
			await drive.sync();
			expect(playlists().map((p) => p.name)).toEqual(["Mine"]);
		});

		it("applies a folder rename made before folder names were stored", async () => {
			await drive.sync();
			const [{ id }] = db.getPlaylists("admin", VisibilityProfile.ALL_ACCESS);
			db.setSetting("gdrivePlaylists", JSON.stringify({ "album-folder-1": id }));
			tree[FOLDER][0].name = "Renamed";
			await drive.sync();
			expect(playlists().map((p) => p.name)).toEqual(["Renamed"]);
		});

		it("keeps the owner's changes: new name, added local track, deletion", async () => {
			await drive.sync();
			const [{ id }] = db.getPlaylists("admin", VisibilityProfile.ALL_ACCESS);
			const { id: _id, ...copy } = db.getTrack(tracks()[0].id);
			db.updatePlaylistDetails(id, "Mine");
			db.addTrackToPlaylist(id, db.createTrack({ ...copy, title: "Local", file_path: "Local.mp3", service: null, external_id: null }));
			await drive.sync();
			expect(playlists()).toEqual([{ name: "Mine", isPublic: 0, tracks: ["Local", "2 Two", "10 Ten", "Below"] }]);

			db.deletePlaylist(id);
			await drive.sync();
			expect(playlists()).toEqual([]);
		});

		it("removes them on disconnect", async () => {
			await drive.sync();
			expect(playlists()).toHaveLength(1);
			drive.disconnect();
			expect(playlists()).toEqual([]);
			expect(db.getSetting("gdrivePlaylists")).toBeFalsy();
		});
	});

	describe("several folders", () => {
		const playlistNames = () => (db.getPlaylists("admin", VisibilityProfile.ALL_ACCESS) as any[]).map((p) => p.name).sort();

		beforeEach(() => {
			tree["second-root-id"] = [{ id: "techno-folder", name: "Techno", mimeType: FOLDER_MIME }];
			tree["techno-folder"] = [{ id: "file-techno", name: "Techno track.mp3", mimeType: "audio/mpeg" }];
		});

		it("syncs them all, with their playlists, and drops only the one removed", async () => {
			await drive.connect("second-root-id");
			await drive.connect("second-root-id");
			expect(drive.getStatus().folders.map((f) => f.id)).toEqual([FOLDER, "second-root-id"]);
			expect(await drive.sync()).toEqual({ added: 3, updated: 0, removed: 0, failed: 0 });
			expect(playlistNames()).toEqual(["First Album", "Techno"]);

			drive.removeFolder("second-root-id");
			expect(await drive.sync()).toEqual({ added: 0, updated: 0, removed: 1, failed: 0 });
			expect(playlistNames()).toEqual(["First Album"]);
			expect(() => drive.removeFolder(FOLDER)).toThrow("only linked folder");
		});

		it("imports a file once when a linked folder is inside another", async () => {
			await drive.connect("album-folder-1");
			expect(drive.getStatus().folders).toHaveLength(2);
			expect(await drive.sync()).toEqual({ added: 2, updated: 0, removed: 0, failed: 0 });
			drive.removeFolder("album-folder-1");
			expect(await drive.sync()).toEqual({ added: 0, updated: 0, removed: 0, failed: 0 });
		});

		it("names the folder it cannot read, and removes nothing", async () => {
			await drive.connect("second-root-id");
			await drive.sync();
			delete tree["second-root-id"];
			await expect(drive.sync()).rejects.toThrow('"My Music": HTTP 404');
			expect(tracks()).toHaveLength(3);
		});

		it("keeps the folder linked before several were supported", async () => {
			db.setSetting("gdriveFolders", "");
			db.setSetting("gdriveFolderId", FOLDER);
			db.setSetting("gdriveFolderName", "Old");
			await drive.connect("second-root-id");
			expect(drive.getStatus().folders.map((f) => f.name)).toEqual(["Old", "My Music"]);
			drive.disconnect();
			expect(drive.getStatus()).toMatchObject({ connected: false, folders: [] });
		});
	});

	it("keeps the library when Drive cannot be read", async () => {
		await drive.sync();
		const working = get.getMockImplementation();
		get.mockImplementation(async (url: string, config: any) => {
			if (config.params.q?.includes("album-folder-1")) throw httpError(500);
			return working(url, config);
		});
		await expect(drive.sync()).rejects.toThrow("HTTP 500");
		expect(tracks()).toHaveLength(2);
	});

	it("streams through the media engine and forwards the Range header", async () => {
		await drive.sync();
		mediaRequests.length = 0;
		const engine = new MediaEngine(db, "/music", undefined, {}, drive);
		const result = await engine.getStream({ trackId: tracks()[1].id, range: "bytes=0-4" });
		expect(result).toMatchObject({ contentType: "audio/flac", contentLength: "file-nested".length, contentRange: "bytes 0-4/5", statusCode: 206 });
		expect(mediaRequests).toEqual([{ id: "file-nested", range: "bytes=0-4" }]);
	});

	it("ends the response instead of crashing when Drive drops the connection", () => {
		const stream = new PassThrough();
		const res: any = Object.assign(new PassThrough(), { setHeader: jest.fn(), status: jest.fn() });
		sendStreamResult(res, { stream, contentType: "audio/mpeg", statusCode: 200 });
		stream.destroy(new Error("ECONNRESET"));
		return new Promise<void>((resolve) => res.on("close", () => {
			expect(res.destroyed).toBe(true);
			resolve();
		}));
	});

	it("is left out of duplicate merging, which would delete the local copy", async () => {
		await drive.sync();
		const { id: _id, ...copy } = db.getTrack(tracks()[0].id);
		const localId = db.createTrack({ ...copy, file_path: "Loose.mp3", service: null, external_id: null });
		const merge = jest.spyOn(db, "mergeTracks");
		await (new Scanner(db, { pathExists: async () => false } as any, {} as any) as any).deduplicateLibraryTracks();
		expect(merge).not.toHaveBeenCalled();
		expect(db.getTrack(localId).file_path).toBe("Loose.mp3");
	});

	it("forgets the key and its tracks on disconnect", async () => {
		await drive.sync();
		drive.disconnect();
		expect(tracks()).toEqual([]);
		expect(drive.getStatus()).toMatchObject({ connected: false, clientEmail: null });
		expect(JSON.stringify(db.getAllSettings())).not.toContain("PRIVATE KEY");
	});
});
