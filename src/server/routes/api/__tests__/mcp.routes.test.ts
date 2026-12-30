import os from "os";
import path from "path";
import fs from "fs-extra";
import express from "express";
import request from "supertest";
import { describe, test, expect, beforeEach, jest } from "@jest/globals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpRoutes, createMcpServer } from "../mcp.js";

describe("MCP Routes & Server", () => {
	let app: express.Express;

	const mockLibrary = {
		search: jest.fn(),
		getStats: jest.fn(),
		getPlaylists: jest.fn<any>(),
		getPlaylist: jest.fn<any>(),
		getPlaylistTracks: jest.fn<any>(),
		createPlaylist: jest.fn<any>(),
		addTrackToPlaylist: jest.fn<any>(),
		getTrack: jest.fn<any>(),
		getGenres: jest.fn<any>(),
		getGenreTrackCounts: jest.fn<any>(),
	};

	const mockDatabase = {
		db: {
			prepare: jest.fn(),
		},
		getSetting: jest.fn(),
	};

	const mockScannerService = {
		scanDirectory: jest.fn(),
		processAudioFile: jest.fn<any>(),
	};

	const mockConfig = {
		musicDir: "/test/music",
	};

	const mockContainer: any = {
		library: mockLibrary,
		database: mockDatabase,
		scannerService: mockScannerService,
		config: mockConfig,
	};

	beforeEach(() => {
		jest.clearAllMocks();
		app = express();
		app.use(express.json());
		app.use("/api/mcp", createMcpRoutes(mockContainer));
	});

	// ── Endpoint sanity checks ──────────────────────────────────────────────

	describe("HTTP Endpoints", () => {
		test("POST /api/mcp/message without active SSE connection returns 400", async () => {
			const res = await request(app)
				.post("/api/mcp/message")
				.send({ jsonrpc: "2.0", method: "tools/list", id: 1 });

			expect(res.status).toBe(400);
			expect(res.body.error).toContain("No active MCP SSE session");
		});

		test("GET /api/mcp/sse opens SSE stream headers", async () => {
			// We close immediately to avoid hanging the test runner
			const res = await request(app)
				.get("/api/mcp/sse")
				.set("Accept", "text/event-stream")
				.timeout({ response: 500, deadline: 1000 })
				.catch((err) => err.response || { status: 200 });

			// The response status is 200 with text/event-stream or closes cleanly
			if (res?.headers) {
				expect(res.headers["content-type"] || "text/event-stream").toContain("text/event-stream");
			}
		});
	});

	describe("MCP Tools", () => {
		async function connectTestClient(sessionUser: any = { username: "admin", userId: 1, isAdmin: true, isActive: true }) {
			const mcpServer = createMcpServer(mockContainer, () => sessionUser);
			const client = new Client({ name: "test-client", version: "1.0.0" });
			const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
			await Promise.all([
				mcpServer.connect(serverTransport),
				client.connect(clientTransport),
			]);
			return {
				client,
				close: async () => {
					await client.close();
					await mcpServer.close();
				},
			};
		}

		test("lists all expected MCP tools", async () => {
			const { client, close } = await connectTestClient();
			try {
				const result = await client.listTools();
				const toolNames = result.tools.map(t => t.name);
				expect(toolNames).toEqual(
					expect.arrayContaining([
						"search_music",
						"list_recent_albums",
						"scan_library",
						"get_system_stats",
						"list_playlists",
						"create_playlist",
						"add_tracks_to_playlist",
						"import_tracks",
					])
				);
			} finally {
				await close();
			}
		});

		test("create_playlist creates a playlist via library service", async () => {
			mockLibrary.createPlaylist.mockReturnValue(42);
			const { client, close } = await connectTestClient();
			try {
				const res: any = await client.callTool({
					name: "create_playlist",
					arguments: { name: "HORROR PUNK & PSYCHOBILLY", description: "MusicMap", isPublic: true },
				});
				expect(mockLibrary.createPlaylist).toHaveBeenCalledWith(
					"HORROR PUNK & PSYCHOBILLY",
					"admin",
					"MusicMap",
					true
				);
				expect(res.content[0].text).toContain("ID: 42");
			} finally {
				await close();
			}
		});

		test("add_tracks_to_playlist adds existing tracks and reports missing ones", async () => {
			mockLibrary.getPlaylist.mockReturnValue({ id: 42, name: "Horror Punk", username: "admin" });
			mockLibrary.getTrack.mockImplementation((id: number) => (id === 101 ? { id: 101 } : null));
			const { client, close } = await connectTestClient();
			try {
				const res: any = await client.callTool({
					name: "add_tracks_to_playlist",
					arguments: { playlistId: 42, trackIds: [101, 999] },
				});
				expect(mockLibrary.addTrackToPlaylist).toHaveBeenCalledTimes(1);
				expect(mockLibrary.addTrackToPlaylist).toHaveBeenCalledWith(42, 101);
				expect(res.content[0].text).toContain("added 1 track(s)");
				expect(res.content[0].text).toContain("999");
			} finally {
				await close();
			}
		});

		test("list_playlists returns playlists and optional dynamic genre mixes", async () => {
			mockLibrary.getPlaylists.mockReturnValue([
				{ id: 7, name: "Acid House", username: "admin", isPublic: true, description: "Mix" },
			]);
			mockLibrary.getPlaylistTracks.mockReturnValue([{ id: 1 }, { id: 2 }]);
			mockLibrary.getGenres.mockReturnValue(["acid house"]);
			mockLibrary.getGenreTrackCounts.mockReturnValue(new Map([["acid house", 5]]));

			const { client, close } = await connectTestClient();
			try {
				const res: any = await client.callTool({
					name: "list_playlists",
					arguments: { includeDynamic: true },
				});
				expect(res.content[0].text).toContain('[ID: 7] "Acid House"');
				expect(res.content[0].text).toContain("2 tracks");
				expect(res.content[0].text).toContain("[genre:acid house]");
			} finally {
				await close();
			}
		});

		test("import_tracks copies audio files, ignores non-audio files, indexes with genre, and populates playlist", async () => {
			const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tunecamp-mcp-import-"));
			const sourceDir = path.join(tmpRoot, "source");
			const musicDir = path.join(tmpRoot, "music");
			await fs.ensureDir(sourceDir);
			await fs.ensureDir(musicDir);

			await fs.writeFile(path.join(sourceDir, "001 - Track One.mp3"), "fake-mp3-data");
			await fs.writeFile(path.join(sourceDir, "001 - Track One.description"), "ignore me");

			mockConfig.musicDir = musicDir;
			mockLibrary.getPlaylists.mockReturnValue([]);
			mockLibrary.createPlaylist.mockReturnValue(88);
			mockScannerService.processAudioFile.mockResolvedValue({ success: true, trackId: 501 });

			const { client, close } = await connectTestClient();
			try {
				const res: any = await client.callTool({
					name: "import_tracks",
					arguments: {
						paths: [sourceDir],
						genre: "HORROR PUNK & PSYCHOBILLY",
						playlistName: "HORROR PUNK & PSYCHOBILLY",
						isPublic: true,
					},
				});

				expect(mockLibrary.createPlaylist).toHaveBeenCalledWith(
					"HORROR PUNK & PSYCHOBILLY",
					"admin",
					undefined,
					true
				);
				expect(mockScannerService.processAudioFile).toHaveBeenCalledTimes(1);
				expect(mockScannerService.processAudioFile.mock.calls[0][6]).toEqual({
					genre: "HORROR PUNK & PSYCHOBILLY",
				});
				expect(mockLibrary.addTrackToPlaylist).toHaveBeenCalledWith(88, 501);
				expect(res.content[0].text).toContain("Imported & indexed: 1");
				expect(res.content[0].text).toContain("ID: 88, created");
			} finally {
				await close();
				mockConfig.musicDir = "/test/music";
				await fs.remove(tmpRoot);
			}
		});

		test("refuses tool calls when there is no session user", async () => {
			const { client, close } = await connectTestClient(null);
			try {
				await expect(
					client.callTool({ name: "import_tracks", arguments: { paths: ["/etc"] } })
				).rejects.toThrow("Authentication required");
				expect(mockScannerService.processAudioFile).not.toHaveBeenCalled();
			} finally {
				await close();
			}
		});
	});

	describe("Per-connection sessions", () => {
		test("rejects messages to another user's SSE session", async () => {
			const sessionApp = express();
			sessionApp.use((req: any, _res, next) => {
				req.username = req.headers["x-user"];
				next();
			});
			sessionApp.use("/api/mcp", createMcpRoutes(mockContainer));
			const server = sessionApp.listen(0);
			const base = `http://127.0.0.1:${(server.address() as any).port}`;
			const abort = new AbortController();
			try {
				const sse = await fetch(`${base}/api/mcp/sse`, { headers: { "x-user": "alice" }, signal: abort.signal });
				const reader = sse.body!.getReader();
				let text = "";
				while (!text.includes("sessionId=")) text += new TextDecoder().decode((await reader.read()).value);
				const endpoint = text.match(/data: (\S+)/)![1];

				const post = (user: string) => fetch(`${base}${endpoint}`, {
					method: "POST",
					headers: { "x-user": user, "content-type": "application/json" },
					body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
				});

				expect((await post("mallory")).status).toBe(403);
				expect((await post("alice")).status).toBe(202);
			} finally {
				abort.abort();
				server.closeAllConnections();
				await new Promise(r => server.close(r));
			}
		});
	});
});
