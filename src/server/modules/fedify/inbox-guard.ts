import type { Request, Response, NextFunction } from "express";

function normalizeHostname(raw: string): string | null {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return null;
	// If it looks like a URL with scheme, parse it directly.
	if (trimmed.includes("://")) {
		try {
			const h = new URL(trimmed).hostname.toLowerCase();
			return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
		} catch {
			return null;
		}
	}
	// Otherwise treat as a Host header value (host or host:port or [ipv6]:port).
	try {
		const h = new URL(`https://${trimmed}`).hostname.toLowerCase();
		return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
	} catch {
		return null;
	}
}

/**
 * True when `uri` points to the same hostname as any entry in `localOrigins`.
 * Used to reject inbound ActivityPub requests/activities that claim a local
 * actor or local object id — genuine local-actor activities are emitted
 * outbound, never received from the public inbox.
 */
export function isLocalOrigin(
	uri: string | null | undefined,
	localOrigins: string | Iterable<string> | null | undefined,
): boolean {
	if (!uri || !localOrigins) return false;
	const targetHost = normalizeHostname(uri);
	if (!targetHost) return false;

	const origins = typeof localOrigins === "string" ? [localOrigins] : localOrigins;
	for (const origin of origins) {
		if (!origin) continue;
		const localHost = normalizeHostname(origin);
		if (localHost && localHost === targetHost) {
			return true;
		}
	}
	return false;
}

/**
 * Extract all `keyId` / `keyid` values from draft-cavage `Signature` and
 * RFC 9421 `Signature-Input` HTTP headers.
 */
export function extractSignatureKeyIds(headers: Record<string, string | string[] | undefined>): string[] {
	const keyIds: string[] = [];
	const collect = (val: string | string[] | undefined, regex: RegExp) => {
		if (!val) return;
		const entries = Array.isArray(val) ? val : [val];
		for (const entry of entries) {
			let match: RegExpExecArray | null;
			regex.lastIndex = 0;
			while ((match = regex.exec(entry)) !== null) {
				const captured = (match[1] ?? match[2] ?? "").trim();
				if (captured) keyIds.push(captured);
			}
		}
	};

	// draft-cavage: Signature: keyId="https://...",algorithm="rsa-sha256",...
	collect(headers["signature"], /(?:^|[,\s])keyId\s*=\s*(?:"([^"]+)"|([^,\s]+))/gi);
	// RFC 9421: Signature-Input: sig1=(...);keyid="https://..."
	collect(headers["signature-input"], /(?:^|[;,\s])keyid\s*=\s*(?:"([^"]+)"|([^;,\s]+))/gi);

	return keyIds;
}

/**
 * Express middleware mounted ahead of Fedify on `POST /inbox` and
 * `POST /users/:handle/inbox`. Rejects any signed inbound ActivityPub request
 * whose signing `keyId` belongs to this instance's own host before Fedify
 * verifies or dispatches the activity.
 */
export function createInboxLocalActorGuard(getConfiguredPublicUrl: () => string | undefined) {
	return (req: Request, res: Response, next: NextFunction): void => {
		const keyIds = extractSignatureKeyIds(req.headers as Record<string, string | string[] | undefined>);
		if (keyIds.length === 0) {
			return next();
		}

		const localOrigins: string[] = [];
		const configured = getConfiguredPublicUrl();
		if (configured) localOrigins.push(configured);

		const hostHeader = req.get("host");
		if (hostHeader) localOrigins.push(hostHeader);

		const forwardedHost = req.get("x-forwarded-host");
		if (forwardedHost) {
			for (const part of forwardedHost.split(",")) {
				if (part.trim()) localOrigins.push(part.trim());
			}
		}

		for (const keyId of keyIds) {
			if (isLocalOrigin(keyId, localOrigins)) {
				console.warn(`⛔ [ActivityPub] Rejected inbound inbox request signed with local keyId: ${keyId}`);
				res.status(403).json({
					error: "Inbound ActivityPub requests signed by a local actor are not allowed",
				});
				return;
			}
		}

		next();
	};
}
