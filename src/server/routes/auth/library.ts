import { Router, json, text } from "express";
import crypto from "node:crypto";
import { verifySignature } from "fid";
import type { ServiceContainer } from "../../core/container.js";
import { rateLimit } from "../../middleware/rateLimit.js";

/**
 * Cross-device sync of a listener's library (favorites, albums, artists, playlists) and the
 * public "shared" playlists of the TuneCamp website player.
 *
 * The server stores opaque records and never interprets them: the private buckets
 * arrive already encrypted in the browser, so all this instance can see is how many
 * records an identity has and when they changed. `shared` is the deliberate exception,
 * a playlist its owner chose to publish, stored in the clear so a link opens for anyone.
 *
 * Auth is a signature, not a session (the caller is the website, another origin):
 * `X-Fid-Auth: <ts>.<sig>`, where `sig` is the identity key's signature over
 * `fid-library:<METHOD>:<path>:<ts>:<sha256 of the body>`. The key must belong to an
 * active account on this instance, so the instance is never free storage for strangers.
 */

const BUCKETS = new Set(["favorites", "albums", "artists", "playlists", "shared"]);
const MAX_BODY = 1024 * 1024;
const MAX_RECORDS_PER_PUT = 200;
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_ROWS_PER_PUB = 5000;
const MAX_BYTES_PER_PUB = 8 * 1024 * 1024;
const MAX_SKEW_MS = 5 * 60 * 1000;
const PUB_RE = /^[A-Za-z0-9_-]{20,100}$/;

interface SyncRecord {
	bucket: string;
	id: string;
	d: string;
	at: number;
	del: 0 | 1;
}

function isRecord(r: any): r is SyncRecord {
	return (
		r &&
		BUCKETS.has(r.bucket) &&
		typeof r.id === "string" && r.id.length > 0 && r.id.length <= 200 &&
		typeof r.d === "string" && Buffer.byteLength(r.d) <= MAX_RECORD_BYTES &&
		Number.isSafeInteger(r.at) && r.at >= 0 &&
		(r.del === 0 || r.del === 1)
	);
}

export function createLibrarySyncRoutes(container: ServiceContainer): Router {
	const authService = container.authService;
	const db = ((container.database as any).db || container.database) as import("better-sqlite3").Database;
	const router = Router();
	// Raw text, not json(): the signature covers the exact bytes the client sent.
	router.use(text({ type: "*/*", limit: MAX_BODY }));
	router.use(rateLimit({ windowMs: 60 * 1000, max: 120 }));

	/** Returns the pub key if the request is signed by an active account here, else answers 401/403. */
	async function authenticate(req: any, res: any): Promise<string | null> {
		const pub = String(req.params.pub || "");
		const [ts, sig] = String(req.headers["x-fid-auth"] || "").split(".");
		const issuedAt = Number(ts);
		if (!PUB_RE.test(pub) || !sig || !Number.isSafeInteger(issuedAt) || Math.abs(Date.now() - issuedAt) > MAX_SKEW_MS) {
			res.status(401).json({ error: "Missing or stale signature" });
			return null;
		}
		const body = typeof req.body === "string" ? req.body : "";
		const bodyHash = crypto.createHash("sha256").update(body).digest("hex");
		const payload = `fid-library:${req.method}:${req.baseUrl}${req.path}:${ts}:${bodyHash}`;
		if (!(await verifySignature(payload, sig, pub))) {
			res.status(401).json({ error: "Invalid signature" });
			return null;
		}
		const user = authService.getUserByZenPubKey(pub);
		if (!user || !user.is_active) {
			res.status(403).json({ error: "This identity is not linked to an account on this instance" });
			return null;
		}
		return pub;
	}

	// GET /:pub/account — does this instance hold an active account for this identity key?
	// Lets a new device find where its library lives without a relay. It reveals only the
	// link between a public key and a username, which the passport endpoints already publish.
	router.get("/:pub/account", (req, res) => {
		const pub = req.params.pub;
		const user = PUB_RE.test(pub) ? authService.getUserByZenPubKey(pub) : undefined;
		if (!user || !user.is_active) return res.status(404).json({ error: "Not found" });
		res.json({ username: user.username });
	});

	// GET /:pub/shared/:id — the one public read: a playlist its owner chose to publish.
	router.get("/:pub/shared/:id", (req, res) => {
		if (!PUB_RE.test(req.params.pub)) return res.status(404).json({ error: "Not found" });
		sendShared(db, req.params.pub, req.params.id, res);
	});

	// GET /:pub?since=<ms> — every record changed after `since`, tombstones included.
	router.get("/:pub", async (req, res) => {
		const pub = await authenticate(req, res);
		if (!pub) return;
		res.json({ records: pullRecords(db, pub, req.query.since) });
	});

	// PUT /:pub — upserts a batch; a record only lands if it is newer than the one stored.
	router.put("/:pub", async (req, res) => {
		const pub = await authenticate(req, res);
		if (!pub) return;
		let records: unknown;
		try {
			records = JSON.parse(req.body).records;
		} catch {
			return res.status(400).json({ error: "Invalid JSON" });
		}
		pushRecords(db, pub, records, res);
	});

	return router;
}

type Db = import("better-sqlite3").Database;

/** Storage key for an account that syncs with a password login; `:` keeps it apart from FID pub keys. */
const userKey = (userId: number) => `u:${userId}`;

function sendShared(db: Db, key: string, id: string, res: any) {
	const row = db
		.prepare("SELECT d, at FROM library_sync WHERE pub = ? AND bucket = 'shared' AND id = ? AND del = 0")
		.get(key, id) as { d: string; at: number } | undefined;
	if (!row) return res.status(404).json({ error: "Not found" });
	try {
		res.json({ ...JSON.parse(row.d), at: row.at });
	} catch {
		res.status(404).json({ error: "Not found" });
	}
}

function pullRecords(db: Db, key: string, sinceParam: unknown) {
	const since = Math.max(0, Number(sinceParam) || 0);
	return db
		.prepare("SELECT bucket, id, d, at, del FROM library_sync WHERE pub = ? AND at > ? ORDER BY at LIMIT ?")
		.all(key, since, MAX_ROWS_PER_PUB);
}

function pushRecords(db: Db, key: string, records: unknown, res: any) {
	if (!Array.isArray(records) || records.length > MAX_RECORDS_PER_PUT || !records.every(isRecord)) {
		return res.status(400).json({ error: "Invalid records" });
	}
	const usage = db
		.prepare("SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(d)), 0) AS bytes FROM library_sync WHERE pub = ?")
		.get(key) as { rows: number; bytes: number };
	const incoming = (records as SyncRecord[]).reduce((n, r) => n + r.d.length, 0);
	if (usage.rows + records.length > MAX_ROWS_PER_PUB || usage.bytes + incoming > MAX_BYTES_PER_PUB) {
		return res.status(413).json({ error: "Library storage limit reached" });
	}
	const upsert = db.prepare(
		`INSERT INTO library_sync (pub, bucket, id, d, at, del) VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(pub, bucket, id) DO UPDATE SET d = excluded.d, at = excluded.at, del = excluded.del
		 WHERE excluded.at > library_sync.at`,
	);
	db.transaction((rows: SyncRecord[]) => {
		for (const r of rows) upsert.run(key, r.bucket, r.id, r.del ? "" : r.d, r.at, r.del);
	})(records as SyncRecord[]);
	res.json({ ok: true, stored: records.length });
}

/**
 * The same library sync for a plain username + password account, mounted at /api/library.
 *
 * The website (another origin) logs in with POST /login and gets a `scope: "library"` token:
 * it opens only these routes, never a session, so a leak on the website cannot take over the
 * account. Records are stored under `u:<userId>`; shared playlists are read by username.
 */
export function createLibraryRoutes(container: ServiceContainer): Router {
	const authService = container.authService;
	const db = ((container.database as any).db || container.database) as Db;
	const router = Router();
	router.use(json({ limit: MAX_BODY }));

	// POST /login — { username, password } → { token, username }
	router.post("/login", rateLimit({ windowMs: 15 * 60 * 1000, max: 20 }), async (req, res) => {
		const { username, password } = req.body || {};
		if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
			return res.status(400).json({ error: "Username and password required" });
		}
		const result = await authService.authenticateUser(username, password);
		if (!result || !result.success || !result.isActive) return res.status(401).json({ error: "Invalid credentials" });
		const user = authService.getAdminById(result.id) as any;
		// A default password must be changed on the instance before it can be used anywhere else.
		if (await authService.isDefaultPassword(user.username)) {
			return res.status(403).json({ error: "Change your default password on the instance first" });
		}
		const token = authService.generateLibraryToken({
			isAdmin: false,
			username: user.username,
			artistId: null,
			role: result.role,
			isActive: true,
			userId: result.id,
			tokenVersion: result.tokenVersion || 0,
		});
		res.json({ token, username: user.username });
	});

	// GET /shared/:username/:id — public read of a playlist its owner chose to publish.
	router.get("/shared/:username/:id", (req, res) => {
		const owner = db
			.prepare("SELECT id FROM admin WHERE username = ? COLLATE NOCASE AND is_active = 1")
			.get(req.params.username) as { id: number } | undefined;
		if (!owner) return res.status(404).json({ error: "Not found" });
		sendShared(db, userKey(owner.id), req.params.id, res);
	});

	async function authenticate(req: any, res: any): Promise<string | null> {
		const header = String(req.headers.authorization || "");
		const payload = header.startsWith("Bearer ") ? await authService.verifyToken(header.slice(7)) : null;
		// A url-scoped token belongs in a query string, not here.
		if (!payload || payload.scope === "url") {
			res.status(401).json({ error: "Not signed in" });
			return null;
		}
		return userKey(payload.userId);
	}

	// GET /me?since=<ms> — every record changed after `since`, tombstones included.
	router.get("/me", async (req, res) => {
		const key = await authenticate(req, res);
		if (key) res.json({ records: pullRecords(db, key, req.query.since) });
	});

	// PUT /me — { records } upserts a batch; a record only lands if it is newer than the one stored.
	router.put("/me", async (req, res) => {
		const key = await authenticate(req, res);
		if (key) pushRecords(db, key, req.body?.records, res);
	});

	return router;
}
