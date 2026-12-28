import { useState } from "react";
import API from "../services/api";
import { useConfigStore } from "../stores/useConfigStore";
import { fixRelativeUrl } from "../utils/url";
import type { Track } from "../types";

const COVER_ENDPOINT = /\/api\/(albums|releases|tracks)\/[^?]+\/cover(\?|$)/;

/**
 * Cover of a track for the player, or "" when it has none. The cover endpoints answer with
 * generated artwork by default, so ask for a 404 instead and let `onCoverError` drop the image.
 */
export function useTrackCover(track: Track | null) {
	const { cacheBuster } = useConfigStore();
	const [failedUrl, setFailedUrl] = useState("");

	let url = "";
	if (track) {
		const isCoverlessDriveTrack =
			track.service === "google-drive" && !track.file_path && !track.path;
		url =
			track.coverImage ||
			track.coverUrl ||
			(isCoverlessDriveTrack
				? ""
				: (track.albumId
						? API.getAlbumCoverUrl(track.albumId, cacheBuster)
						: "") ||
					(track.id ? API.getTrackCoverUrl(track.id, cacheBuster) : ""));
		url = fixRelativeUrl(url);
		if (COVER_ENDPOINT.test(url))
			url += `${url.includes("?") ? "&" : "?"}fallback=none`;
	}

	return {
		coverUrl: url === failedUrl ? "" : url,
		onCoverError: () => setFailedUrl(url),
	};
}
