import express from "express";
import request from "supertest";
import { describe, test, expect, jest } from "@jest/globals";
import {
	createInboxLocalActorGuard,
	extractSignatureKeyIds,
	isLocalOrigin,
} from "../inbox-guard.js";

describe("ActivityPub inbox-guard", () => {
	describe("extractSignatureKeyIds", () => {
		test("extracts keyId from draft-cavage Signature header", () => {
			const ids = extractSignatureKeyIds({
				signature:
					'keyId="https://sudorecords.scobrudot.dev/users/sudo-records#main-key",algorithm="rsa-sha256",headers="(request-target) date digest content-type",signature="abc=="',
			});
			expect(ids).toEqual(["https://sudorecords.scobrudot.dev/users/sudo-records#main-key"]);
		});

		test("extracts keyid from RFC 9421 Signature-Input header", () => {
			const ids = extractSignatureKeyIds({
				"signature-input":
					'sig1=("@method" "@target-uri" "content-digest");created=1700000000;keyid="https://sudorecords.scobrudot.dev/users/sudo-records#main-key"',
			});
			expect(ids).toEqual(["https://sudorecords.scobrudot.dev/users/sudo-records#main-key"]);
		});

		test("returns empty array when no signature headers are present", () => {
			expect(extractSignatureKeyIds({})).toEqual([]);
		});
	});

	describe("isLocalOrigin", () => {
		test("matches same host across scheme, port, and case", () => {
			expect(isLocalOrigin("https://sudorecords.scobrudot.dev/users/sudo-records#main-key", "https://sudorecords.scobrudot.dev")).toBe(true);
			expect(isLocalOrigin("http://SUDORECORDS.scobrudot.dev:443/api/ap/note/reply/poc203a", "https://sudorecords.scobrudot.dev")).toBe(true);
		});

		test("does not match different hosts or lookalike suffixes", () => {
			expect(isLocalOrigin("https://mastodon.social/users/alice#main-key", "https://sudorecords.scobrudot.dev")).toBe(false);
			expect(isLocalOrigin("https://evil-sudorecords.scobrudot.dev/users/x", "https://sudorecords.scobrudot.dev")).toBe(false);
		});
	});

	describe("createInboxLocalActorGuard middleware", () => {
		function makeApp(publicUrl?: string) {
			const downstream = jest.fn((_req: any, res: any) => res.status(202).end());
			const app = express();
			const guard = createInboxLocalActorGuard(() => publicUrl);
			app.post("/inbox", guard, downstream);
			app.post("/users/:handle/inbox", guard, downstream);
			return { app, downstream };
		}

		test("blocks POST /inbox signed with a local actor keyId (403) before reaching Fedify", async () => {
			const { app, downstream } = makeApp("https://sudorecords.scobrudot.dev");
			const res = await request(app)
				.post("/inbox")
				.set("Content-Type", "application/activity+json")
				.set(
					"Signature",
					'keyId="https://sudorecords.scobrudot.dev/users/sudo-records#main-key",algorithm="rsa-sha256",headers="(request-target) date digest content-type",signature="deadbeef"',
				)
				.send({});

			expect(res.status).toBe(403);
			expect(downstream).not.toHaveBeenCalled();
		});

		test("blocks POST /users/:handle/inbox signed with a local actor keyId (403)", async () => {
			const { app, downstream } = makeApp("https://sudorecords.scobrudot.dev");
			const res = await request(app)
				.post("/users/sudo-records/inbox")
				.set("Content-Type", "application/activity+json")
				.set(
					"Signature-Input",
					'sig1=("@method");keyid="https://sudorecords.scobrudot.dev/users/sudo-records#main-key"',
				)
				.send({});

			expect(res.status).toBe(403);
			expect(downstream).not.toHaveBeenCalled();
		});

		test("blocks local keyId matching X-Forwarded-Host even when publicUrl is unset", async () => {
			const { app, downstream } = makeApp(undefined);
			const res = await request(app)
				.post("/inbox")
				.set("X-Forwarded-Host", "sudorecords.scobrudot.dev")
				.set(
					"Signature",
					'keyId="https://sudorecords.scobrudot.dev/users/sudo-records#main-key",algorithm="rsa-sha256",headers="(request-target)",signature="abc"',
				)
				.send({});

			expect(res.status).toBe(403);
			expect(downstream).not.toHaveBeenCalled();
		});

		test("allows remote actor signatures and unsigned requests to proceed to Fedify verification", async () => {
			const { app, downstream } = makeApp("https://sudorecords.scobrudot.dev");

			const remoteRes = await request(app)
				.post("/inbox")
				.set(
					"Signature",
					'keyId="https://mastodon.social/users/alice#main-key",algorithm="rsa-sha256",headers="(request-target)",signature="abc"',
				)
				.send({});
			expect(remoteRes.status).toBe(202);

			const unsignedRes = await request(app).post("/inbox").send({});
			expect(unsignedRes.status).toBe(202);
			expect(downstream).toHaveBeenCalledTimes(2);
		});
	});
});
