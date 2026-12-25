import dns from "dns";
import crypto from "crypto";
import express from "express";
import request from "supertest";
import { integrateFederation } from "@fedify/express";
import { MemoryKvStore } from "@fedify/fedify";
import { jest, describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import {
	assertSafeFederationUrl,
	createHostIpResolver,
	createSafeFederationLoaders,
	SsrfBlockedError,
} from "../safe-loader.js";
import { createFedify } from "../fedify.js";
import { createDatabase } from "../../../core/database.js";

const COHOSTED_PUBLIC_IP = "164.132.57.192";
const REMOTE_PUBLIC_IP = "93.184.216.34";

describe("ActivityPub federation SSRF protection (safe-loader)", () => {
	let lookupSpy: jest.SpiedFunction<any>;
	let originalFetch: typeof globalThis.fetch;
	let mockFetch: jest.Mock<any>;
	let savedAllowPrivate: string | undefined;
	let savedNodeEnv: string | undefined;

	beforeEach(() => {
		savedAllowPrivate = process.env.TUNECAMP_ALLOW_PRIVATE_IP;
		savedNodeEnv = process.env.NODE_ENV;
		delete process.env.TUNECAMP_ALLOW_PRIVATE_IP;
		process.env.NODE_ENV = "production";

		lookupSpy = jest.spyOn(dns, "lookup").mockImplementation(((hostname: string, options: any, cb?: any) => {
			const callback = typeof options === "function" ? options : cb;
			const map: Record<string, { address: string; family: number }[]> = {
				"sudorecords.scobrudot.dev": [{ address: COHOSTED_PUBLIC_IP, family: 4 }],
				"evil-cohost.example": [{ address: COHOSTED_PUBLIC_IP, family: 4 }],
				"remote.example": [{ address: REMOTE_PUBLIC_IP, family: 4 }],
				"cgnat.example": [{ address: "100.64.0.1", family: 4 }],
				"bench.example": [{ address: "198.18.0.1", family: 4 }],
				"meta.example": [{ address: "::ffff:169.254.169.254", family: 6 }],
			};
			const found = map[hostname];
			if (!found) return callback(Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }));
			if (typeof options === "object" && options?.all) return callback(null, found);
			return callback(null, found[0].address, found[0].family);
		}) as any);

		originalFetch = globalThis.fetch;
		mockFetch = jest.fn();
		(globalThis as any).fetch = mockFetch;
	});

	afterEach(() => {
		lookupSpy.mockRestore();
		(globalThis as any).fetch = originalFetch;
		if (savedAllowPrivate === undefined) delete process.env.TUNECAMP_ALLOW_PRIVATE_IP;
		else process.env.TUNECAMP_ALLOW_PRIVATE_IP = savedAllowPrivate;
		if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = savedNodeEnv;
	});

	describe("assertSafeFederationUrl", () => {
		const getBlockedIps = () => createHostIpResolver(() => "https://sudorecords.scobrudot.dev")();

		test("allows standard HTTPS:443 remote domains resolving to unrelated public IPs", async () => {
			const parsed = await assertSafeFederationUrl("https://remote.example/users/alice#main-key", getBlockedIps);
			expect(parsed.hostname).toBe("remote.example");
			await expect(assertSafeFederationUrl("https://remote.example:443/users/alice", getBlockedIps)).resolves.toBeDefined();
		});

		test("passes preloaded static JSON-LD contexts through without DNS", async () => {
			await expect(assertSafeFederationUrl("http://schema.org/", getBlockedIps)).resolves.toBeDefined();
			await expect(assertSafeFederationUrl("https://www.w3.org/ns/activitystreams", getBlockedIps)).resolves.toBeDefined();
			expect(lookupSpy).not.toHaveBeenCalled();
		});

		test("blocks plaintext HTTP, non-443 ports, and bare IP literals (including co-hosted ports)", async () => {
			for (const url of [
				"http://remote.example/users/alice",
				"https://remote.example:3000/api",
				"https://remote.example:22/",
				"https://remote.example:80/",
				"https://remote.example:9999/",
				`http://${COHOSTED_PUBLIC_IP}:3000/api/v2/theme/current`,
				`http://${COHOSTED_PUBLIC_IP}:9999/?t=probe`,
				`http://${COHOSTED_PUBLIC_IP}:3001/`,
				`https://${COHOSTED_PUBLIC_IP}/users/alice`,
				`https://${REMOTE_PUBLIC_IP}/users/alice`,
				"http://127.0.0.1:1/",
				"http://169.254.169.254/latest/meta-data/",
				"http://[::ffff:169.254.169.254]/latest/meta-data/",
				"https://localhost/users/admin",
				"https://internal.local/key",
			]) {
				await expect(assertSafeFederationUrl(url, getBlockedIps)).rejects.toThrow(SsrfBlockedError);
			}
		});

		test("blocks domains resolving to the instance's own co-hosted public IP or special-use ranges", async () => {
			await expect(assertSafeFederationUrl("https://evil-cohost.example/key", getBlockedIps)).rejects.toThrow(SsrfBlockedError);
			await expect(assertSafeFederationUrl("https://cgnat.example/key", getBlockedIps)).rejects.toThrow(SsrfBlockedError);
			await expect(assertSafeFederationUrl("https://bench.example/key", getBlockedIps)).rejects.toThrow(SsrfBlockedError);
			await expect(assertSafeFederationUrl("https://meta.example/key", getBlockedIps)).rejects.toThrow(SsrfBlockedError);
		});

		test("blocks the instance's own publicUrl hostname even if DNS resolves to an unrelated proxy/CDN IP", async () => {
			await expect(
				assertSafeFederationUrl(
					"https://remote.example/users/sudo-records#main-key",
					async () => new Set<string>(),
					() => "https://remote.example",
				),
			).rejects.toThrow(SsrfBlockedError);
		});
	});

	describe("createSafeFederationLoaders", () => {
		test("blocks redirect hops from a public domain to a co-hosted IP/port", async () => {
			const kv = new MemoryKvStore();
			const { documentLoaderFactory } = createSafeFederationLoaders(kv, () => "https://sudorecords.scobrudot.dev");
			const loader = documentLoaderFactory();

			mockFetch.mockResolvedValueOnce(
				new Response(null, { status: 302, headers: { location: `http://${COHOSTED_PUBLIC_IP}:3000/manifest.json` } }),
			);

			await expect(loader("https://remote.example/redirect-me")).rejects.toThrow(SsrfBlockedError);
			expect(mockFetch).toHaveBeenCalledTimes(1);
		});

		test("negative-caches failed remote fetches so repeated probes do not hit the network again", async () => {
			const kv = new MemoryKvStore();
			const { documentLoaderFactory } = createSafeFederationLoaders(kv, () => "https://sudorecords.scobrudot.dev");
			const loader = documentLoaderFactory();

			mockFetch.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));

			await expect(loader("https://remote.example/missing-key")).rejects.toThrow(/HTTP 404/);
			await expect(loader("https://remote.example/missing-key")).rejects.toThrow(/Recently failed/);
			expect(mockFetch).toHaveBeenCalledTimes(1);
		});
	});

	describe("POST /inbox unauthenticated keyId SSRF regression", () => {
		test("never issues outbound fetches for keyId pointing to co-hosted IP/ports or domains resolving to own IP", async () => {
			jest.spyOn(console, "log").mockImplementation(() => {});
			jest.spyOn(console, "warn").mockImplementation(() => {});
			jest.spyOn(console, "error").mockImplementation(() => {});

			const db = createDatabase(":memory:");
			try {
				const federation = createFedify(db, {
					siteName: "Sudo Records",
					publicUrl: "https://sudorecords.scobrudot.dev",
				} as any);
				const app = express();
				app.use(integrateFederation(federation, () => undefined));

				const body = JSON.stringify({
					"@context": "https://www.w3.org/ns/activitystreams",
					id: "https://remote.example/activities/probe",
					type: "Create",
					actor: "https://remote.example/users/attacker",
					object: {},
				});
				const digest = "SHA-256=" + crypto.createHash("sha256").update(body).digest("base64");
				const fakeSig = crypto.randomBytes(256).toString("base64");

				for (const keyId of [
					`http://${COHOSTED_PUBLIC_IP}:9999/?t=1`,
					`http://${COHOSTED_PUBLIC_IP}:3000/api/v2/theme/current`,
					`http://${COHOSTED_PUBLIC_IP}:3001/?t=2`,
					"https://evil-cohost.example/users/a#main-key",
					"https://cgnat.example/users/a#main-key",
					"https://bench.example/users/a#main-key",
				]) {
					const res = await request(app)
						.post("/inbox")
						.set("Date", new Date().toUTCString())
						.set("Digest", digest)
						.set("Content-Type", "application/activity+json")
						.set(
							"Signature",
							`keyId="${keyId}",algorithm="rsa-sha256",headers="(request-target) date digest content-type",signature="${fakeSig}"`,
						)
						.send(body);

					expect(res.status).toBe(401);
				}

				expect(mockFetch).not.toHaveBeenCalled();
			} finally {
				db.db.close();
			}
		});
	});
});
