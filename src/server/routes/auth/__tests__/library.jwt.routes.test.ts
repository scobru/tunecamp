import express from "express";
import request from "supertest";
import { jest } from "@jest/globals";
import { createDatabase } from "../../../core/database.js";
import { createLibraryRoutes } from "../library.js";

describe("library routes (password login)", () => {
	let app: express.Express;
	let defaultPassword: boolean;

	beforeEach(() => {
		defaultPassword = false;
		const database = createDatabase(":memory:");
		database.db.prepare("INSERT INTO admin (id, username, password_hash, is_active) VALUES (7, 'alice', 'x', 1)").run();
		const tokens: Record<string, any> = {
			lib: { userId: 7, scope: "library" },
			session: { userId: 7 },
			url: { userId: 7, scope: "url" },
		};
		const container: any = {
			database,
			authService: {
				authenticateUser: jest.fn(async (u: string, p: string) =>
					u === "alice" && p === "secret" ? { success: true, id: 7, isActive: true, role: "user", tokenVersion: 0 } : false,
				),
				getAdminById: jest.fn(() => ({ id: 7, username: "alice" })),
				isDefaultPassword: jest.fn(async () => defaultPassword),
				generateLibraryToken: jest.fn(() => "lib"),
				verifyToken: jest.fn(async (t: string) => tokens[t] || null),
			},
		};
		app = express();
		app.use("/api/library", createLibraryRoutes(container));
	});

	const rec = (id: string, at: number, extra: object = {}) => ({ bucket: "favorites", id, d: "data", at, del: 0, ...extra });
	const put = (records: unknown[], token = "lib") =>
		request(app).put("/api/library/me").set("Authorization", `Bearer ${token}`).send({ records });
	const get = (since = 0, token = "lib") =>
		request(app).get(`/api/library/me?since=${since}`).set("Authorization", `Bearer ${token}`);

	test("login returns a library token, rejects bad or default passwords", async () => {
		const ok = await request(app).post("/api/library/login").send({ username: "alice", password: "secret" });
		expect(ok.status).toBe(200);
		expect(ok.body).toEqual({ token: "lib", username: "alice" });
		expect((await request(app).post("/api/library/login").send({ username: "alice", password: "nope" })).status).toBe(401);
		defaultPassword = true;
		expect((await request(app).post("/api/library/login").send({ username: "alice", password: "secret" })).status).toBe(403);
	});

	test("round-trips records, newest write wins", async () => {
		expect((await put([rec("a", 100), rec("b", 200)])).status).toBe(200);
		await put([rec("a", 50, { d: "older" })]);
		const all = await get(0);
		expect(all.body.records.map((r: any) => [r.id, r.d])).toEqual([["a", "data"], ["b", "data"]]);
		expect((await get(100)).body.records.map((r: any) => r.id)).toEqual(["b"]);
	});

	test("refuses missing, unknown and url-scoped tokens", async () => {
		expect((await request(app).get("/api/library/me")).status).toBe(401);
		expect((await get(0, "bogus")).status).toBe(401);
		expect((await get(0, "url")).status).toBe(401);
		expect((await get(0, "session")).status).toBe(200);
	});

	test("rejects invalid records", async () => {
		expect((await put([{ bucket: "nope", id: "a", d: "", at: 1, del: 0 }])).status).toBe(400);
	});

	test("shared playlists are public by username, others stay private", async () => {
		await put([rec("p1", 10, { bucket: "shared", d: JSON.stringify({ name: "Mix", items: [] }) }), rec("f1", 10)]);
		const res = await request(app).get("/api/library/shared/ALICE/p1");
		expect(res.status).toBe(200);
		expect(res.body.name).toBe("Mix");
		expect((await request(app).get("/api/library/shared/alice/f1")).status).toBe(404);
		expect((await request(app).get("/api/library/shared/bob/p1")).status).toBe(404);
	});
});
