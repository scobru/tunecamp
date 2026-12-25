import { expect, jest, test } from "@jest/globals";
import { createDatabase } from "../../core/database.js";
import { VisibilityProfile } from "../../common/visibility.js";

// The webapp's quick selection feeds bulk deletion and relies on this flag to skip draft releases.
test("tracks tell a draft release from a private library album", () => {
	jest.spyOn(console, "log").mockImplementation(() => {});
	const db: any = createDatabase(":memory:");
	for (const [title, isRelease] of [["draft", true], ["library", false]] as const) {
		const albumId = db.createAlbum({
			title, slug: title, artist_id: null, owner_id: null, visibility: "private", is_public: false, is_release: isRelease, status: "draft",
		});
		db.createTrack({ title, album_id: albumId, artist_id: null, owner_id: null, file_path: `${title}.mp3`, service: null, price: 0, currency: "ETH" });
	}
	const flags = db.getTracks(undefined, VisibilityProfile.ALL_ACCESS).map((t: any) => [t.title, !!t.album_is_release, t.album_visibility]);
	expect(flags.sort()).toEqual([["draft", true, "private"], ["library", false, "private"]]);
	db.db.close();
});
