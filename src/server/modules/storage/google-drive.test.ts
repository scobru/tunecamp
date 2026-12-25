import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import crypto from "crypto";
import { PassThrough, Readable } from "stream";
import axios from "axios";
import { createDatabase } from "../../core/database.js";
import { Scanner } from "../catalog/scanner.js";
import { MediaEngine, sendStreamResult } from "../media/media-engine.js";
import { GoogleDriveFolder, parseFolderId } from "./google-drive.js";
import { VisibilityProfile } from "../../common/visibility.js";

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
	let drive: GoogleDriveFolder;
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
					data: Readable.from([Buffer.from("audio")]),
					status: config.headers.Range ? 206 : 200,
					headers: { "content-length": "5", "content-range": config.headers.Range && "bytes 0-4/5" },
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

	it("imports audio from subfolders into private albums, once", async () => {
		expect(await drive.sync()).toEqual({ added: 2, removed: 0, failed: 0 });
		expect(await drive.sync()).toEqual({ added: 0, removed: 0, failed: 0 });

		expect(tracks().map((t) => [t.title, t.format, t.file_path])).toEqual([["Loose", "mp3", null], ["Nested", "flac", null]]);
		const albums = db.db.prepare("SELECT title, visibility FROM albums WHERE slug LIKE 'gdrive-%' ORDER BY title").all();
		expect(albums).toEqual([
			{ title: "First Album", visibility: "private" },
			{ title: "My Music", visibility: "private" },
		]);
	});

	it("drops tracks removed from the folder, with their empty album", async () => {
		await drive.sync();
		tree["album-folder-1"] = [];
		expect(await drive.sync()).toEqual({ added: 0, removed: 1, failed: 0 });
		expect(tracks().map((t) => t.title)).toEqual(["Loose"]);
		expect(db.db.prepare("SELECT COUNT(*) AS n FROM albums WHERE title = 'First Album'").get().n).toBe(0);
	});

	it("does not bring back a track the owner deleted, until its folder is linked again", async () => {
		await drive.sync();
		db.deleteTracksBatch(tracks().map((t) => t.id));
		expect(await drive.sync()).toEqual({ added: 0, removed: 0, failed: 0 });
		tree[FOLDER].push({ id: "file-new", name: "New.mp3", mimeType: "audio/mpeg", size: "10" });
		await drive.sync();
		expect(tracks().map((t) => t.title)).toEqual(["New"]);
		expect(db.db.prepare("SELECT COUNT(*) AS n FROM albums WHERE title = 'First Album'").get().n).toBe(0);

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
		expect(await drive.sync()).toEqual({ added: 0, removed: 0, failed: 2 });
		get.mockImplementation(impl);
		expect((await drive.sync()).added).toBe(2);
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
			expect(await drive.sync()).toEqual({ added: 3, removed: 0, failed: 0 });
			expect(playlistNames()).toEqual(["First Album", "Techno"]);

			drive.removeFolder("second-root-id");
			expect(await drive.sync()).toEqual({ added: 0, removed: 1, failed: 0 });
			expect(playlistNames()).toEqual(["First Album"]);
			expect(() => drive.removeFolder(FOLDER)).toThrow("only linked folder");
		});

		it("imports a file once when a linked folder is inside another", async () => {
			await drive.connect("album-folder-1");
			expect(drive.getStatus().folders).toHaveLength(2);
			expect(await drive.sync()).toEqual({ added: 2, removed: 0, failed: 0 });
			drive.removeFolder("album-folder-1");
			expect(await drive.sync()).toEqual({ added: 0, removed: 0, failed: 0 });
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
		expect(result).toMatchObject({ contentType: "audio/flac", contentLength: 5, contentRange: "bytes 0-4/5", statusCode: 206 });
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
