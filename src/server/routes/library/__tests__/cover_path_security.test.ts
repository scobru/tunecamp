import express from 'express';
import request from 'supertest';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import { createReleaseRouter } from '../releases.js';
import { createAlbumsRoutes } from '../albums.js';
import { createArtistsRoutes } from '../artists.js';

// cover_path and photo_path are editable by the owner, so they must never reach files outside musicDir.
describe('cover routes stay inside musicDir', () => {
    let root: string;
    let app: express.Express;
    let imagePath: string;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'tunecamp-cover-sec-'));
        const musicDir = path.join(root, 'music');
        await fs.outputFile(path.join(root, 'private.txt'), 'PRIVATE');
        await fs.outputFile(path.join(musicDir, 'cover.txt'), 'COVER');

        const item = () => ({ id: 1, title: 'R', slug: 'r', cover_path: imagePath, photo_path: imagePath });
        const library = {
            getRelease: item, getReleaseBySlug: item, getAlbum: item, getAlbumBySlug: item,
            getArtist: item, getArtistBySlug: item,
            getTracksByAlbum: () => [], getReleaseTracks: () => [],
        };
        const container = { database: library, library, musicDir, social: {}, identity: {}, config: { musicDir } } as any;
        app = express();
        app.use('/releases', createReleaseRouter(container));
        app.use('/albums', createAlbumsRoutes(container));
        app.use('/artists', createArtistsRoutes(container));
    });

    afterEach(() => fs.remove(root));

    test.each(['releases', 'albums', 'artists'])('GET /%s/1/cover', async (route) => {
        const read = async () => {
            const res = await request(app).get(`/${route}/1/cover`);
            return res.text ?? String(res.body);
        };
        imagePath = 'cover.txt';
        expect(await read()).toBe('COVER');
        imagePath = '../private.txt';
        expect(await read()).not.toContain('PRIVATE');
    });

    test.each(['releases', 'albums'])('GET /%s/1/cover without an image', async (route) => {
        imagePath = '';
        const placeholder = await request(app).get(`/${route}/1/cover`);
        expect(placeholder.status).toBe(200);
        expect(placeholder.headers['content-type']).toContain('image/svg+xml');
        expect((await request(app).get(`/${route}/1/cover?fallback=none`)).status).toBe(404);
    });
});
