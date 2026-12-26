import dns from "dns";
import os from "os";
import { isIP } from "net";
import { Agent } from "undici";
import {
	FetchError,
	getDocumentLoader,
	getUserAgent,
	kvCache,
	signRequest,
	type AuthenticatedDocumentLoaderFactory,
	type DocumentLoader,
	type DocumentLoaderFactory,
	type KvStore,
	type RemoteDocument,
} from "@fedify/fedify";
import { allowPrivateTargets, isPrivateIP } from "../../../utils/networkUtils.js";

/**
 * Context URLs Fedify resolves from memory without touching the network.
 * Passing them through keeps JSON-LD expansion working (notably `http://schema.org/`)
 * while every network fetch stays strictly HTTPS:443.
 */
const PRELOADED_CONTEXTS = new Set([
	"https://www.w3.org/ns/activitystreams",
	"https://w3id.org/security/v1",
	"https://w3id.org/security/data-integrity/v1",
	"https://w3id.org/security/data-integrity/v2",
	"https://www.w3.org/ns/did/v1",
	"https://w3id.org/security/multikey/v1",
	"https://w3id.org/identity/v1",
	"https://purl.archive.org/socialweb/webfinger",
	"http://schema.org/",
	"https://gotosocial.org/ns",
	"https://w3id.org/fep/5711",
]);

const ACTIVITY_ACCEPT =
	'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams", application/json';
const FETCH_TIMEOUT_MS = 4000;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const NEGATIVE_CACHE_TTL_MS = 60_000;
const NEGATIVE_CACHE_MAX_SIZE = 2000;
const OWN_IP_CACHE_TTL_MS = 5 * 60_000;

export class SsrfBlockedError extends Error {
	readonly code = "ESSRF";
	constructor(message: string) {
		super(message);
		this.name = "SsrfBlockedError";
	}
}

export function isSsrfBlockedError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const e = error as { name?: string; code?: string };
	return (
		e instanceof SsrfBlockedError ||
		e.code === "ESSRF" ||
		e.name === "UrlError" ||
		e.name === "TimeoutError" ||
		e.name === "AbortError"
	);
}

function dnsLookupAll(hostname: string): Promise<dns.LookupAddress[]> {
	return new Promise((resolve, reject) => {
		dns.lookup(hostname, { all: true }, (err, addrs) => {
			if (err) reject(err);
			else resolve(addrs);
		});
	});
}

function normalizeIp(ip: string): string {
	const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
	const lower = bare.toLowerCase();
	if (lower.startsWith("::ffff:")) {
		const rest = lower.slice(7);
		if (isIP(rest) === 4) return rest;
		const hex = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
		if (hex) {
			const hi = parseInt(hex[1], 16);
			const lo = parseInt(hex[2], 16);
			return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
		}
	}
	return lower;
}

/**
 * Resolves the IPs that belong to this host (local interfaces, `TUNECAMP_BLOCKED_IPS`,
 * and DNS records of this instance's own `publicUrl`). Blocking them prevents an
 * unauthenticated inbox caller from using `keyId` or an object IRI to probe co-hosted
 * services sharing the server's public IP (e.g. orchestrator / admin ports).
 */
export function createHostIpResolver(getOwnPublicUrl?: () => string | undefined) {
	let cachedHost: string | null = null;
	let cachedIps = new Set<string>();
	let cachedAt = 0;

	return async (): Promise<Set<string>> => {
		const ownUrl = getOwnPublicUrl?.();
		let ownHost: string | null = null;
		if (ownUrl) {
			try {
				ownHost = new URL(ownUrl).hostname.toLowerCase();
			} catch {
				ownHost = null;
			}
		}

		const now = Date.now();
		if (cachedAt > 0 && cachedHost === ownHost && now - cachedAt < OWN_IP_CACHE_TTL_MS) {
			return cachedIps;
		}

		const ips = new Set<string>();

		// Local network interfaces (non-internal, plus internal already caught by isPrivateIP)
		for (const entries of Object.values(os.networkInterfaces())) {
			if (!entries) continue;
			for (const entry of entries) {
				if (entry.address) ips.add(normalizeIp(entry.address));
			}
		}

		// Operator-configured extra blocked IPs (useful behind Docker NAT)
		const envBlocked = process.env.TUNECAMP_BLOCKED_IPS || "";
		for (const raw of envBlocked.split(",")) {
			const trimmed = raw.trim();
			if (trimmed && isIP(trimmed)) ips.add(normalizeIp(trimmed));
		}

		// Resolve our own publicUrl hostname so co-hosted public IPs are blocked
		// automatically even inside a container whose interface only sees 172.17.x.x.
		if (ownHost) {
			const bare = ownHost.startsWith("[") && ownHost.endsWith("]") ? ownHost.slice(1, -1) : ownHost;
			if (isIP(bare)) {
				ips.add(normalizeIp(bare));
			} else if (bare !== "localhost") {
				try {
					const resolved = await dnsLookupAll(bare);
					for (const { address } of resolved) ips.add(normalizeIp(address));
				} catch {
					// Unresolvable host (e.g. unit test placeholder like site.test)
				}
			}
		}

		cachedHost = ownHost;
		cachedIps = ips;
		cachedAt = now;
		return ips;
	};
}

/**
 * Strict SSRF guard for outbound ActivityPub document/key/object fetches:
 * - HTTPS only (preloaded static JSON-LD contexts bypass the network altogether)
 * - Standard port 443 only (no :22, :80, :3000, :3001-3006, :9999)
 * - No bare IP literals (Fediverse actors use domain names)
 * - No private, loopback, link-local, CGNAT, benchmark, TEST-NET, or special-use IPs
 * - No IPs belonging to this instance's own host (blocks co-hosted service probing)
 */
export async function assertSafeFederationUrl(
	urlStr: string,
	getBlockedIps?: () => Promise<Set<string>>,
	getOwnPublicUrl?: () => string | undefined,
): Promise<URL> {
	let parsed: URL;
	try {
		parsed = new URL(urlStr);
	} catch {
		throw new SsrfBlockedError(`Invalid federation URL: ${urlStr}`);
	}

	if (PRELOADED_CONTEXTS.has(parsed.href)) return parsed;

	if (allowPrivateTargets()) {
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new SsrfBlockedError(`Unsupported federation protocol: ${parsed.protocol}`);
		}
		return parsed;
	}

	if (parsed.protocol !== "https:") {
		throw new SsrfBlockedError(`Federation fetches require HTTPS: ${parsed.protocol}`);
	}

	if (parsed.port !== "" && parsed.port !== "443") {
		throw new SsrfBlockedError(`Disallowed federation port: ${parsed.port}`);
	}

	const rawHost = parsed.hostname.toLowerCase();
	const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
	if (!host) {
		throw new SsrfBlockedError("Empty federation hostname");
	}
	if (isIP(host) !== 0) {
		throw new SsrfBlockedError(`Raw IP literals are not allowed for federation fetches: ${host}`);
	}
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	) {
		throw new SsrfBlockedError(`Disallowed local hostname: ${host}`);
	}

	const ownUrl = getOwnPublicUrl?.();
	if (ownUrl) {
		try {
			const ownRaw = new URL(ownUrl).hostname.toLowerCase();
			const ownHost = ownRaw.startsWith("[") && ownRaw.endsWith("]") ? ownRaw.slice(1, -1) : ownRaw;
			if (ownHost && host === ownHost) {
				throw new SsrfBlockedError(`Disallowed local instance hostname: ${host}`);
			}
		} catch (err) {
			if (err instanceof SsrfBlockedError) throw err;
		}
	}

	let addrs: dns.LookupAddress[];
	try {
		addrs = await dnsLookupAll(host);
	} catch {
		throw new SsrfBlockedError(`Could not resolve federation hostname: ${host}`);
	}
	if (addrs.length === 0) {
		throw new SsrfBlockedError(`No DNS records for federation hostname: ${host}`);
	}

	const blockedHostIps = getBlockedIps ? await getBlockedIps() : new Set<string>();
	for (const { address } of addrs) {
		const norm = normalizeIp(address);
		if (isPrivateIP(norm)) {
			throw new SsrfBlockedError(`Disallowed private or special-use IP: ${address}`);
		}
		if (blockedHostIps.has(norm)) {
			throw new SsrfBlockedError(`Disallowed co-hosted IP: ${address}`);
		}
	}

	return parsed;
}

function makeConnectLookup(getBlockedIps: () => Promise<Set<string>>): typeof dns.lookup {
	return ((hostname: string, options: any, callback: any) => {
		if (typeof options === "function") {
			callback = options;
			options = {};
		}
		dns.lookup(hostname, { ...options, all: true }, async (err, addrs: dns.LookupAddress[]) => {
			if (err) return callback(err);
			if (!allowPrivateTargets()) {
				const blockedHostIps = await getBlockedIps();
				const bad = addrs.find((a) => {
					const norm = normalizeIp(a.address);
					return isPrivateIP(norm) || blockedHostIps.has(norm);
				});
				if (bad) {
					return callback(new SsrfBlockedError(`SSRF Blocked at connect: ${hostname} -> ${bad.address}`));
				}
			}
			if (options.all) return callback(null, addrs);
			callback(null, addrs[0].address, addrs[0].family);
		});
	}) as typeof dns.lookup;
}

function extractContextLink(linkHeader: string | null, baseUrl: string): string | null {
	if (!linkHeader) return null;
	for (const part of linkHeader.split(",")) {
		const match = part.match(/<([^>]+)>[^]*?rel=["']?http:\/\/www\.w3\.org\/ns\/json-ld#context["']?/i);
		if (match) {
			try {
				return new URL(match[1], baseUrl).href;
			} catch {
				return null;
			}
		}
	}
	return null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
	const declaredLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
		await response.body?.cancel().catch(() => {});
		throw new FetchError(response.url || "unknown", `Response exceeds ${maxBytes} bytes`);
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new FetchError(response.url || "unknown", `Response exceeds ${maxBytes} bytes`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks).toString("utf8");
}

function combineSignal(callerSignal?: AbortSignal): AbortSignal {
	const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	if (!callerSignal) return timeoutSignal;
	return typeof AbortSignal.any === "function"
		? AbortSignal.any([callerSignal, timeoutSignal])
		: timeoutSignal;
}

/**
 * Builds hardened Fedify document/context/authenticated loader factories sharing
 * a connect-time SSRF dispatcher, own-host IP blocklist, short timeout, response
 * size cap, and negative failure cache.
 */
export function createSafeFederationLoaders(
	kv: KvStore,
	getOwnPublicUrl?: () => string | undefined,
): {
	documentLoaderFactory: DocumentLoaderFactory;
	contextLoaderFactory: DocumentLoaderFactory;
	authenticatedDocumentLoaderFactory: AuthenticatedDocumentLoaderFactory;
} {
	const getBlockedIps = createHostIpResolver(getOwnPublicUrl);
	const dispatcher = new Agent({
		connectTimeout: FETCH_TIMEOUT_MS,
		connect: { lookup: makeConnectLookup(getBlockedIps) },
	});
	const preloadedLoader = getDocumentLoader();
	const failedCache = new Map<string, number>();

	const isNegativelyCached = (url: string): boolean => {
		const expiresAt = failedCache.get(url);
		if (expiresAt === undefined) return false;
		if (Date.now() < expiresAt) return true;
		failedCache.delete(url);
		return false;
	};

	const markFailed = (url: string): void => {
		if (failedCache.size >= NEGATIVE_CACHE_MAX_SIZE) {
			const now = Date.now();
			for (const [k, exp] of failedCache) {
				if (now >= exp) failedCache.delete(k);
			}
			if (failedCache.size >= NEGATIVE_CACHE_MAX_SIZE) {
				const oldest = failedCache.keys().next().value;
				if (oldest !== undefined) failedCache.delete(oldest);
			}
		}
		failedCache.set(url, Date.now() + NEGATIVE_CACHE_TTL_MS);
	};

	const fetchDocument = async (
		url: string,
		options: Parameters<DocumentLoader>[1],
		userAgent: string,
		sign?: (req: Request) => Promise<Request>,
	): Promise<RemoteDocument> => {
		options?.signal?.throwIfAborted();
		const initial = await assertSafeFederationUrl(url, getBlockedIps, getOwnPublicUrl);
		if (PRELOADED_CONTEXTS.has(initial.href)) {
			return preloadedLoader(initial.href, options);
		}
		if (isNegativelyCached(initial.href)) {
			throw new FetchError(initial.href, "Recently failed federation lookup (cached)");
		}

		let currentUrl = initial.href;
		const visited = new Set<string>();
		const signal = combineSignal(options?.signal);

		try {
			for (let hop = 0; ; hop++) {
				if (hop > 0) {
					const hopUrl = await assertSafeFederationUrl(currentUrl, getBlockedIps, getOwnPublicUrl);
					currentUrl = hopUrl.href;
				}
				if (visited.has(currentUrl)) {
					throw new FetchError(currentUrl, "Redirect loop detected");
				}
				visited.add(currentUrl);

				let req = new Request(currentUrl, {
					method: "GET",
					headers: {
						Accept: ACTIVITY_ACCEPT,
						"User-Agent": userAgent,
					},
				});
				if (sign) req = await sign(req);

				const res = await fetch(req, {
					redirect: "manual",
					signal,
					dispatcher,
				} as unknown as RequestInit);

				if (res.status >= 300 && res.status < 400) {
					const location = res.headers.get("location");
					await res.body?.cancel().catch(() => {});
					if (!location) throw new FetchError(currentUrl, `HTTP ${res.status} without Location`);
					if (hop >= MAX_REDIRECTS) throw new FetchError(currentUrl, "Too many redirects");
					currentUrl = new URL(location, currentUrl).href;
					continue;
				}

				if (!res.ok) {
					await res.body?.cancel().catch(() => {});
					throw new FetchError(currentUrl, `HTTP ${res.status}`);
				}

				const text = await readBoundedText(res, MAX_RESPONSE_BYTES);
				let document: unknown;
				try {
					document = JSON.parse(text);
				} catch {
					throw new FetchError(currentUrl, "Response is not valid JSON");
				}

				const contentType = (res.headers.get("content-type") || "").toLowerCase();
				const contextUrl =
					contentType.includes("application/ld+json") || contentType.includes("application/activity+json")
						? null
						: extractContextLink(res.headers.get("link"), currentUrl);

				return { contextUrl, document, documentUrl: currentUrl };
			}
		} catch (error) {
			if (!(error instanceof SsrfBlockedError)) {
				markFailed(initial.href);
			}
			throw error;
		}
	};

	const documentLoaderFactory: DocumentLoaderFactory = (factoryOpts) => {
		const ua =
			typeof factoryOpts?.userAgent === "string"
				? factoryOpts.userAgent
				: getUserAgent(factoryOpts?.userAgent);
		const rawLoader: DocumentLoader = (url, opts) => fetchDocument(url, opts, ua);
		return kvCache({ loader: rawLoader, kv });
	};

	const authenticatedDocumentLoaderFactory: AuthenticatedDocumentLoaderFactory = (identity, factoryOpts) => {
		const ua =
			typeof factoryOpts?.userAgent === "string"
				? factoryOpts.userAgent
				: getUserAgent(factoryOpts?.userAgent);
		return (url, opts) =>
			fetchDocument(url, opts, ua, (req) =>
				signRequest(req, identity.privateKey, identity.keyId, {
					spec: "draft-cavage-http-signatures-12",
				}),
			);
	};

	return {
		documentLoaderFactory,
		contextLoaderFactory: documentLoaderFactory,
		authenticatedDocumentLoaderFactory,
	};
}
