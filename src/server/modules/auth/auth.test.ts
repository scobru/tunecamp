import {
	createAuthService,
	encryptZenPrivHelper,
	decryptZenPrivHelper,
} from "./auth.service.js";
import sqlite3 from "better-sqlite3";
import { jest } from "@jest/globals";
jest.setTimeout(30000);
import jwt from "jsonwebtoken";
import { createDatabase } from "../../core/database.js";

const Database = sqlite3;

describe("AuthService", () => {
	let db: any;
	let authService: any;

	beforeEach(async () => {
		db = new Database(":memory:");
		db.exec(`
            CREATE TABLE IF NOT EXISTS zen_users (
                pub TEXT PRIMARY KEY,
                epub TEXT NOT NULL,
                alias TEXT UNIQUE NOT NULL
            );
            CREATE TABLE IF NOT EXISTS artists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                slug TEXT UNIQUE NOT NULL,
                visibility TEXT DEFAULT 'public'
            );
        `);
		authService = createAuthService(db, "secret", "admin", "tunecamp");
		await authService.init();
	});

	afterEach(() => {
		if (db) db.close();
	});

	test("init creates default admin if configured", async () => {
		const admin = db
			.prepare("SELECT * FROM admin WHERE username = ?")
			.get("admin");
		expect(admin).toBeDefined();
		expect(admin.username).toBe("admin");
		expect(admin.role).toBe("root_admin");
	});

	test("isDefaultPassword returns true for default password tunecamp", async () => {
		const isDefault = await authService.isDefaultPassword("admin");
		expect(isDefault).toBe(true);
	});

	test("isDefaultPassword returns false for changed non-root password", async () => {
		await authService.createUser("alice", "tunecamp", null);
		expect(await authService.isDefaultPassword("alice")).toBe(true);
		await authService.changePassword("alice", "newpassword");
		expect(await authService.isDefaultPassword("alice")).toBe(false);
	});

	test("isDefaultPassword returns false for non-existent user", async () => {
		const isDefault = await authService.isDefaultPassword("nouser");
		expect(isDefault).toBe(false);
	});

	test("isDefaultPassword returns true for built-in default password 'admin' and clears when env password is updated", async () => {
		const adminDb = new Database(":memory:");
		adminDb.exec(`
            CREATE TABLE IF NOT EXISTS zen_users (
                pub TEXT PRIMARY KEY,
                epub TEXT NOT NULL,
                alias TEXT UNIQUE NOT NULL
            );
            CREATE TABLE IF NOT EXISTS artists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                slug TEXT UNIQUE NOT NULL,
                visibility TEXT DEFAULT 'public'
            );
        `);
		const svc = createAuthService(adminDb, "secret", "admin", "admin");
		await svc.init();
		expect(await svc.isDefaultPassword("admin")).toBe(true);

		const updatedSvc = createAuthService(
			adminDb,
			"secret",
			"admin",
			"a-strong-passphrase",
		);
		await updatedSvc.init();
		expect(await updatedSvc.isDefaultPassword("admin")).toBe(false);
		expect(
			await updatedSvc.authenticateUser("admin", "a-strong-passphrase"),
		).toBeTruthy();
		expect(await updatedSvc.authenticateUser("admin", "admin")).toBe(false);
		adminDb.close();
	});

	test("changePassword refuses root admin", async () => {
		await expect(
			authService.changePassword("admin", "newpassword"),
		).rejects.toThrow(/TUNECAMP_ADMIN_PASS/i);
	});

	test("authenticateUser always prefers TUNECAMP_ADMIN_PASS env var for root admin", async () => {
		const prev = process.env.TUNECAMP_ADMIN_PASS;
		process.env.TUNECAMP_ADMIN_PASS = "EnvRootSecret123!";
		try {
			expect(
				await authService.authenticateUser("admin", "EnvRootSecret123!"),
			).toBeTruthy();
			expect(await authService.authenticateUser("admin", "tunecamp")).toBe(
				false,
			);
			expect(await authService.isDefaultPassword("admin")).toBe(false);
		} finally {
			if (prev === undefined) delete process.env.TUNECAMP_ADMIN_PASS;
			else process.env.TUNECAMP_ADMIN_PASS = prev;
		}
	});

	describe("Token Management", () => {
		const payload = {
			isAdmin: true,
			username: "admin",
			artistId: 1,
			role: "admin" as const,
			isActive: true,
			userId: 1,
			tokenVersion: 0,
		};
		const secret = "secret";

		test("generateToken and verifyToken (happy path)", async () => {
			const token = authService.generateToken(payload);
			expect(token).toBeDefined();

			const decoded = await authService.verifyToken(token);
			expect(decoded).toMatchObject(payload);
		});

		test("generateToken and verifyToken with null artistId", async () => {
			// Create user first to satisfy DB check in verifyToken
			await authService.createUser(
				"user",
				"password",
				null,
				0,
				undefined,
				"user",
			);
			const nullArtistPayload = {
				isAdmin: false,
				username: "user",
				artistId: null,
				role: "user" as const,
				isActive: true,
				userId: 2,
				tokenVersion: 0,
			};

			const token = authService.generateToken(nullArtistPayload);
			const decoded = await authService.verifyToken(token);
			expect(decoded).toMatchObject(nullArtistPayload);
		});

		test("verifyToken returns null for invalid token", async () => {
			const decoded = await authService.verifyToken("not-a-valid-jwt");
			expect(decoded).toBeNull();
		});

		test("verifyToken returns null for token signed with different secret", async () => {
			const differentSecretToken = jwt.sign(payload, "wrong-secret");
			const decoded = await authService.verifyToken(differentSecretToken);
			expect(decoded).toBeNull();
		});

		test("verifyToken returns null for expired token", async () => {
			// Create a token that expires in 0 seconds
			const expiredToken = jwt.sign(payload, secret, { expiresIn: -1 });
			const decoded = await authService.verifyToken(expiredToken);
			expect(decoded).toBeNull();
		});

		test("revokeTokens invalidates existing tokens", async () => {
			const token = authService.generateToken(payload);
			let decoded = await authService.verifyToken(token);
			expect(decoded).not.toBeNull();

			authService.revokeTokens(payload.userId);

			decoded = await authService.verifyToken(token);
			expect(decoded).toBeNull();
		});
	});

	describe("updateAdmin and outstanding tokens", () => {
		/**
		 * A token carries the role it was issued with. Without this, demoting an
		 * account leaves its existing token spending the old privilege until it
		 * expires — up to seven days.
		 */
		test("changing a role invalidates that account's existing tokens", async () => {
			const { id } = await authService.createUser("mover", "pw", null);
			const user = db.prepare("SELECT * FROM admin WHERE id = ?").get(id);
			const token = authService.generateToken({
				username: user.username,
				userId: id,
				role: user.role,
				tokenVersion: user.token_version,
			});
			expect(await authService.verifyToken(token)).not.toBeNull();

			authService.updateAdmin(id, null, "super_user");

			expect(await authService.verifyToken(token)).toBeNull();
		});

		test("editing the artist link or quota leaves tokens alone", async () => {
			const { id } = await authService.createUser("stayer", "pw", null);
			const user = db.prepare("SELECT * FROM admin WHERE id = ?").get(id);
			const token = authService.generateToken({
				username: user.username,
				userId: id,
				role: user.role,
				tokenVersion: user.token_version,
			});

			// Same role passed back in, plus an unrelated quota change: nobody
			// should be logged out for having their storage adjusted.
			authService.updateAdmin(id, null, user.role, 5_000_000);

			expect(await authService.verifyToken(token)).not.toBeNull();
		});
	});

	describe("the primary admin's role predates root_admin", () => {
		/**
		 * `is_root` means "row 1" everywhere in this codebase, but installations
		 * older than the `root_admin` role store that same account as `admin`.
		 * Login has always resolved the disagreement in the account's favour;
		 * the request path re-reads the row, so while the two spellings
		 * coexisted the owner of the instance was refused every MANAGE_SYSTEM
		 * route. Startup writes the role the row has always implied.
		 */
		test("init promotes a legacy id-1 'admin' row to root_admin", async () => {
			db.prepare("UPDATE admin SET role = 'admin' WHERE id = 1").run();

			await authService.init();

			expect(
				db.prepare("SELECT role FROM admin WHERE id = 1").get().role,
			).toBe("root_admin");
		});

		test("init leaves every other admin alone", async () => {
			const { id } = await authService.createAdmin("second", "pw", null, "admin");

			await authService.init();

			expect(
				db.prepare("SELECT role FROM admin WHERE id = ?").get(id).role,
			).toBe("admin");
		});

		/**
		 * The users form submits the role it rendered even when the admin only
		 * meant to link an artist, so `admin` arrives for row 1 from an
		 * ordinary edit. Storing it would drop the instance owner out of
		 * MANAGE_SYSTEM — and, because the role changed, log them out on the
		 * way.
		 */
		test("linking an artist cannot demote row 1 out of root_admin", async () => {
			const root = db.prepare("SELECT * FROM admin WHERE id = 1").get();
			const token = authService.generateToken({
				username: root.username,
				userId: 1,
				role: root.role,
				tokenVersion: root.token_version,
			});

			authService.updateAdmin(1, 7, "admin" as any);

			expect(
				db.prepare("SELECT role, artist_id FROM admin WHERE id = 1").get(),
			).toMatchObject({ role: "root_admin", artist_id: 7 });
			expect(await authService.verifyToken(token)).not.toBeNull();
		});

		test("a demotion below admin is still refused for row 1", () => {
			expect(() => authService.updateAdmin(1, null, "user" as any)).toThrow(
				/Cannot demote the primary admin/,
			);
		});
	});

	describe("encryptZenPrivHelper", () => {
		const TEST_SECRET = "super-secret-key-12345";
		const TEST_DATA = { user: "test", id: 42 };

		test("should return a string in the format IV:Data:AuthTag", () => {
			const encrypted = encryptZenPrivHelper(TEST_DATA, TEST_SECRET);
			expect(typeof encrypted).toBe("string");
			const parts = encrypted.split(":");
			expect(parts.length).toBe(3);
			// IV is 12 bytes -> 24 hex chars
			expect(parts[0].length).toBe(24);
			// AuthTag is 16 bytes -> 32 hex chars
			expect(parts[2].length).toBe(32);
			// Data length varies, just ensure it's not empty
			expect(parts[1].length).toBeGreaterThan(0);
		});

		test("should generate different IVs for the same data and secret", () => {
			const encrypted1 = encryptZenPrivHelper(TEST_DATA, TEST_SECRET);
			const encrypted2 = encryptZenPrivHelper(TEST_DATA, TEST_SECRET);
			expect(encrypted1).not.toBe(encrypted2);
			const iv1 = encrypted1.split(":")[0];
			const iv2 = encrypted2.split(":")[0];
			expect(iv1).not.toBe(iv2);
		});

		test("encrypted data should be decryptable by decryptZenPrivHelper", () => {
			const encrypted = encryptZenPrivHelper(TEST_DATA, TEST_SECRET);
			const decrypted = decryptZenPrivHelper(encrypted, TEST_SECRET);
			expect(decrypted).toEqual(TEST_DATA);
		});

		test("should handle string data correctly", () => {
			const stringData = "just a simple string";
			const encrypted = encryptZenPrivHelper(stringData, TEST_SECRET);
			const decrypted = decryptZenPrivHelper(encrypted, TEST_SECRET);
			expect(decrypted).toBe(stringData);
		});

		test("should handle arrays correctly", () => {
			const arrayData = [1, 2, 3, "four"];
			const encrypted = encryptZenPrivHelper(arrayData, TEST_SECRET);
			const decrypted = decryptZenPrivHelper(encrypted, TEST_SECRET);
			expect(decrypted).toEqual(arrayData);
		});

		test("should handle null data correctly", () => {
			const nullData = null;
			const encrypted = encryptZenPrivHelper(nullData, TEST_SECRET);
			const decrypted = decryptZenPrivHelper(encrypted, TEST_SECRET);
			expect(decrypted).toBeNull();
		});
	});
});

describe("AuthService - track quota", () => {
	let database: any;
	let authService: any;
	let userId: number;

	beforeEach(async () => {
		database = createDatabase(":memory:");
		authService = createAuthService(database.db, "secret", "admin", "tunecamp");
		await authService.init();
		const passHash = await authService.hashPassword("password");
		userId = Number(
			database.db
				.prepare("INSERT INTO admin (username, password_hash) VALUES (?, ?)")
				.run("quotauser", passHash).lastInsertRowid,
		);
	});

	afterEach(() => {
		if (database && database.db) database.db.close();
	});

	test("getTrackQuotaInfo returns null quota and zero floor by default", () => {
		const info = authService.getTrackQuotaInfo(userId);
		expect(info).toEqual({ track_quota: null, track_quota_floor: 0 });
	});

	test("getTrackQuotaInfo returns null for a non-existent user", () => {
		expect(authService.getTrackQuotaInfo(999999)).toBeUndefined();
	});

	test("updateTrackQuota sets the override when there is no floor", () => {
		authService.updateTrackQuota(userId, 20);
		expect(authService.getTrackQuotaInfo(userId)).toEqual({
			track_quota: 20,
			track_quota_floor: 0,
		});
	});

	test("updateTrackQuota allows setting quota to unlimited (0)", () => {
		authService.updateTrackQuota(userId, 20);
		authService.updateTrackQuota(userId, 0);
		expect(authService.getTrackQuotaInfo(userId)?.track_quota).toBe(0);
	});

	test("updateTrackQuota allows clearing the override back to null", () => {
		authService.updateTrackQuota(userId, 20);
		authService.updateTrackQuota(userId, null);
		expect(authService.getTrackQuotaInfo(userId)?.track_quota).toBeNull();
	});

	test("updateTrackQuota clamps a quota below the purchased floor up to the floor", () => {
		authService.addPurchasedTracks(userId, 10, 0); // floor becomes 10
		authService.updateTrackQuota(userId, 5); // attempt to lower below floor
		expect(authService.getTrackQuotaInfo(userId)).toEqual({
			track_quota: 10,
			track_quota_floor: 10,
		});
	});

	test("addPurchasedTracks raises both track_quota and track_quota_floor", () => {
		authService.addPurchasedTracks(userId, 10, 5);
		expect(authService.getTrackQuotaInfo(userId)).toEqual({
			track_quota: 15,
			track_quota_floor: 15,
		});
	});

	test("addPurchasedTracks accumulates across multiple purchases", () => {
		authService.addPurchasedTracks(userId, 10, 0);
		const afterFirst = authService.getTrackQuotaInfo(userId);
		authService.addPurchasedTracks(userId, 5, afterFirst.track_quota);
		expect(authService.getTrackQuotaInfo(userId)).toEqual({
			track_quota: 15,
			track_quota_floor: 15,
		});
	});
});

// FID sign-in is gone. Accounts it created have an empty password_hash and
// zen_auth_mode = 'zen'; they must not open with an empty password, and an
// administrator or the email reset must be able to give them one.
describe("AuthService - accounts without a password", () => {
	// Full schema: `email` and `password_reset_tokens` come from createDatabase.
	let database: any;
	let authService: any;

	beforeEach(async () => {
		database = createDatabase(":memory:").db;
		authService = createAuthService(database, "secret", "admin", "tunecamp");
		await authService.init();
	});

	afterEach(() => {
		if (database) database.close();
	});

	test("a former FID-only account cannot sign in until it gets a password", async () => {
		const { id } = await authService.createAdmin("eve", null, null, "admin");
		database
			.prepare("UPDATE admin SET zen_auth_mode = 'zen', email = ? WHERE id = ?")
			.run("eve@example.com", id);
		expect(await authService.authenticateUser("eve", "")).toBe(false);
		expect(await authService.authenticateUser("eve", "anything")).toBe(false);

		const issued = authService.createPasswordResetToken("eve@example.com");
		expect(issued).not.toBeNull();
		await expect(authService.resetPasswordWithToken(issued.token, "newpass456")).resolves.toBe(true);
		expect(await authService.authenticateUser("eve", "newpass456")).not.toBe(false);
	});

	test("changePassword succeeds for local account", async () => {
		const { id } = await authService.createAdmin(
			"frank",
			"password123",
			null,
			"admin",
		);
		await expect(
			authService.changePassword("frank", "newpass"),
		).resolves.toBeUndefined();
		const user = database
			.prepare("SELECT password_hash FROM admin WHERE id = ?")
			.get(id);
		expect(user.password_hash).not.toBe("password123");
	});

	test("a local account keeps working through every recovery path", async () => {
		const { id } = await authService.createAdmin(
			"laura",
			"password123",
			null,
			"admin",
		);
		database
			.prepare("UPDATE admin SET email = ? WHERE id = ?")
			.run("laura@example.com", id);

		await expect(
			authService.setSecurityQuestions(id, "q1", "a1", "q2", "a2"),
		).resolves.toBeUndefined();

		const issued = authService.createPasswordResetToken("laura@example.com");
		expect(issued).not.toBeNull();
		await expect(
			authService.resetPasswordWithToken(issued.token, "newpass456"),
		).resolves.toBe(true);
	});});

