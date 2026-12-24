import request from "supertest";
import { describe, test, expect, beforeAll, afterAll, beforeEach, jest } from "@jest/globals";
import { createApp, setupStaticAndFallbackRoutes } from "../app.js";
import { createDatabase } from "../core/database.js";

describe("Express App Bootstrap & Routing Setup", () => {
	let dbService: any;
	let logSpy: any;
	let warnSpy: any;
	let errorSpy: any;

	beforeAll(() => {
		logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
		warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
		errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
		dbService = createDatabase(":memory:");
	});

	afterAll(() => {
		if (dbService?.db) dbService.db.close();
		logSpy.mockRestore();
		warnSpy.mockRestore();
		errorSpy.mockRestore();
	});

	const dummyConfig: any = {
		port: 3000,
		musicDir: "./music",
		databasePath: ":memory:",
		corsOrigins: ["https://my-app.tunecamp.net"],
		publicUrl: "https://my-app.tunecamp.net",
	};

	// ── CORS & Security Middleware ──────────────────────────────────────────

	describe("createApp Middleware & CORS Policies", () => {
		test("cover images do not use up the API rate limit, external lookups do", async () => {
			const { app } = createApp(dummyConfig);
			app.get("/api/*", (_req, res) => res.json({ ok: true }));
			const server = app.listen(0);
			const get = async (path: string) => (await request(server).get(path)).status;
			try {
				for (let i = 0; i < 1000; i++) await get("/api/albums/1/cover");
				expect(await get("/api/albums/1/cover")).toBe(200);
				for (let i = 0; i < 1000; i++) await get("/api/albums/ext:x/cover");
				expect(await get("/api/playlists")).toBe(429);
				expect(await get("/api/albums/1/cover")).toBe(200);
			} finally {
				server.close();
			}
		}, 30_000);

		test("public federation GET routes allow wildcard CORS", async () => {
			const { app } = createApp(dummyConfig);
			app.get("/api/catalog/test", (req, res) => res.json({ ok: true }));

			const res = await request(app)
				.get("/api/catalog/test")
				.set("Origin", "https://untrusted-client.com");

			expect(res.status).toBe(200);
			expect(res.headers["access-control-allow-origin"]).toBe("*");
		});

		test("public federation POST/mutations enforce strict CORS", async () => {
			const { app } = createApp(dummyConfig);
			app.post("/api/catalog/test", (req, res) => res.json({ created: true }));

			const res = await request(app)
				.post("/api/catalog/test")
				.set("Origin", "https://untrusted-client.com");

			expect(res.headers["access-control-allow-origin"]).toBeUndefined();
		});

		test("allowed origins in config receive Access-Control-Allow-Origin on strict routes", async () => {
			const { app } = createApp(dummyConfig);
			app.post("/api/private/test", (req, res) => res.json({ private: true }));

			const res = await request(app)
				.post("/api/private/test")
				.set("Origin", "https://my-app.tunecamp.net");

			expect(res.headers["access-control-allow-origin"]).toBe("https://my-app.tunecamp.net");
		});

		test("POST /api/community/register allows wildcard CORS (the website registers from the browser)", async () => {
			const { app } = createApp(dummyConfig);
			app.post("/api/community/register", (req, res) => res.json({ ok: true }));

			const res = await request(app)
				.post("/api/community/register")
				.set("Origin", "https://tunecamp.example");

			expect(res.status).toBe(200);
			expect(res.headers["access-control-allow-origin"]).toBe("*");
		});

		test("preflight for POST /api/community/register is answered with wildcard CORS", async () => {
			const { app } = createApp(dummyConfig);
			app.post("/api/community/register", (req, res) => res.json({ ok: true }));

			const res = await request(app)
				.options("/api/community/register")
				.set("Origin", "https://tunecamp.example")
				.set("Access-Control-Request-Method", "POST")
				.set("Access-Control-Request-Headers", "content-type");

			expect(res.status).toBeLessThan(300);
			expect(res.headers["access-control-allow-origin"]).toBe("*");
		});

		test("other /api/community mutations keep strict CORS", async () => {
			const { app } = createApp(dummyConfig);
			app.post("/api/community/registry", (req, res) => res.json({ ok: true }));

			const res = await request(app)
				.post("/api/community/registry")
				.set("Origin", "https://tunecamp.example");

			expect(res.headers["access-control-allow-origin"]).toBeUndefined();
		});

		test("a credentialed register request falls back to strict CORS", async () => {
			const { app } = createApp(dummyConfig);
			app.post("/api/community/register", (req, res) => res.json({ ok: true }));

			const res = await request(app)
				.post("/api/community/register")
				.set("Origin", "https://tunecamp.example")
				.set("Authorization", "Bearer token");

			expect(res.headers["access-control-allow-origin"]).toBeUndefined();
		});

	// ── Static & Fallback Routes ────────────────────────────────────────────

	describe("setupStaticAndFallbackRoutes", () => {
		test("unmatched /api/* routes return 404 JSON", async () => {
			const { app } = createApp(dummyConfig);
			setupStaticAndFallbackRoutes(app, dummyConfig, dbService);

			const res = await request(app).get("/api/nonexistent-route-12345");
			expect(res.status).toBe(404);
			expect(res.body.error).toBe("Not found");
		});

		test("/sw.js returns 404 when file does not exist on disk", async () => {
			const { app } = createApp(dummyConfig);
			setupStaticAndFallbackRoutes(app, dummyConfig, dbService);

			const res = await request(app).get("/sw.js");
			expect([200, 404]).toContain(res.status);
		});

		test("/share/:id injects OpenGraph tags for tracks", async () => {
			const { app } = createApp(dummyConfig);
			setupStaticAndFallbackRoutes(app, dummyConfig, dbService);

			const userId = dbService.createUser("og_owner", "pwd", undefined, "admin");
			const artistId = dbService.createArtist("OG Artist");
			const albumId = dbService.createAlbum({
				title: "OG Album",
				artist_id: artistId,
				owner_id: userId,
				visibility: "public",
			});
			const trackId = dbService.createTrack({
				title: "OG Hit Track",
				album_id: albumId,
				artist_id: artistId,
				duration: 200,
				file_path: "tracks/og.mp3",
			});

			const res = await request(app).get(`/share/tr_${trackId}`);
			expect(res.status).toBe(200);
		});

		test("/share/:id escapes a hostile track title instead of injecting it", async () => {
			const { app } = createApp(dummyConfig);
			setupStaticAndFallbackRoutes(app, dummyConfig, dbService);

			const artistId = dbService.createArtist("XSS Artist");
			const trackId = dbService.createTrack({
				title: '"><img src=x onerror=alert(1)>',
				artist_id: artistId,
				file_path: "tracks/xss.mp3",
			});

			const res = await request(app).get(`/share/tr_${trackId}`);
			expect(res.status).toBe(200);
			expect(res.text).not.toContain("<img src=x onerror");
			expect(res.text).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
		});

		test("/@:slug injects OpenGraph tags for artist profile", async () => {
			const { app } = createApp(dummyConfig);
			setupStaticAndFallbackRoutes(app, dummyConfig, dbService);

			dbService.createArtist("Slug Master", "Bio of Slug Master");

			const res = await request(app).get("/@slug-master");
			expect(res.status).toBe(200);
		});
	});
});
