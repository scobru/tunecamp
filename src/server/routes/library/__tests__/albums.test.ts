import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import type { DatabaseService } from '../../../core/database.js';
import type { CatalogService } from '../../../modules/catalog/catalog.service.js';
import type { DiscoveryService } from '../../../modules/catalog/discovery.service.js';

// Mock music-metadata
jest.unstable_mockModule('music-metadata', () => ({
  parseFile: jest.fn()
}), { virtual: true });

// metadataService is injected via container so no module mock needed

// Import module under test dynamically
let createAlbumsRoutes: any;
beforeAll(async () => {
    const mod = await import('../albums.js');
    createAlbumsRoutes = mod.createAlbumsRoutes;
});

// Mock dependencies
const mockDatabase = {
    getAlbum: jest.fn(),
    getAlbumBySlug: jest.fn(),
    getTracksByReleaseId: jest.fn(),
    getTracks: jest.fn(),
    getTracksByAlbum: jest.fn(),
    isStarred: jest.fn(),
    getItemRating: jest.fn(),
    updateAlbumCover: jest.fn(),
    getRelease: jest.fn(),
    updateAlbum: jest.fn(),
    updateAlbumArtist: jest.fn(),
    getArtistByName: jest.fn(),
    createArtist: jest.fn(),
    getArtist: jest.fn(),
} as unknown as DatabaseService;

const mockCatalogService = {
    promoteToRelease: jest.fn(),
    setVisibility: jest.fn(),
    deleteAlbum: jest.fn(),
    starAlbum: jest.fn(),
    unstarAlbum: jest.fn(),
    setAlbumRating: jest.fn(),
    getAlbumForUser: jest.fn(),
    updateAlbum: jest.fn(),
} as unknown as CatalogService;

const mockDiscoveryService = {
    getAlbumForUser: jest.fn(),
} as unknown as DiscoveryService;

describe('Albums Routes - Cache Optimization', () => {
    let app: express.Express;
    let tempMusicDir: string;
    let coverPath: string;

    beforeEach(async () => {
        jest.clearAllMocks();

        // Create a temporary music directory
        tempMusicDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tunecamp-test-albums-'));
        coverPath = path.join(tempMusicDir, 'cover.jpg');
        await fs.ensureDir(tempMusicDir);
        await fs.writeFile(coverPath, 'fake image content');

        app = express();
        app.use(express.json());

        // Mock auth middleware (mirrors the real middleware: always sets
        // req.role and req.context, which the route guards rely on).
        app.use((req: any, res, next) => {
            req.isAdmin = (app as any).testAuth?.isAdmin ?? true;
            req.userId = (app as any).testAuth?.userId ?? 1;
            req.artistId = (app as any).testAuth?.artistId ?? null;
            req.role = (app as any).testAuth?.role ?? (req.isAdmin ? 'admin' : 'user');
            req.context = { userId: req.userId ?? null, artistId: req.artistId ?? null, role: req.role };
            next();
        });

        const router = createAlbumsRoutes({
            database: mockDatabase,
            library: mockDatabase.library || mockDatabase,
            social: mockDatabase.social || mockDatabase,
            catalogService: mockCatalogService,
            discoveryService: mockDiscoveryService,
            metadataService: {
                searchRelease: jest.fn().mockResolvedValue([{ title: 'Matched Album', artist: 'Matched Artist' }] as any)
            },
            musicDir: tempMusicDir
        } as any);
        app.use('/albums', router);

        // Simple error handler
        app.use((err: any, req: any, res: any, next: any) => {
            const statusCode = err.statusCode || 500;
            res.status(statusCode).json({ error: err.message });
        });
    });

    afterEach(async () => {
        // Clean up temp directory
        if (tempMusicDir) {
            await fs.remove(tempMusicDir);
        }
    });

    test('GET /albums/:id/cover returns correct cache headers (max-age=86400)', async () => {
        // Setup
        (mockDatabase.getAlbum as jest.Mock).mockReturnValue({
            id: 1,
            title: 'Test Album',
            slug: 'test-album',
            cover_path: 'cover.jpg',
            visibility: 'public'
        });

        // Act
        const response = await request(app).get('/albums/1/cover');

        // Assert
        expect(response.status).toBe(200);
        expect(response.headers['cache-control']).toContain('max-age=86400');
        expect(response.headers['content-type']).toContain('image/jpeg');
    });

    test('GET /albums/:slug/cover with digit-prefixed slug resolves by slug, not truncated numeric ID', async () => {
        // "6avant" must NOT be parseInt'd to album ID 6 (a different library
        // album) — the network feed requests covers by release slug.
        (mockDatabase.getAlbum as jest.Mock).mockReturnValue({
            id: 6,
            title: 'Some Library Album',
            slug: 'some-library-album',
            cover_path: 'wrong-cover.jpg',
            visibility: 'private'
        });
        (mockDatabase.getAlbumBySlug as jest.Mock).mockReturnValue({
            id: 42,
            title: '6avant',
            slug: '6avant',
            cover_path: 'cover.jpg',
            visibility: 'public'
        });

        const response = await request(app).get('/albums/6avant/cover');

        expect(response.status).toBe(200);
        expect(response.headers['content-type']).toContain('image/jpeg');
        expect(mockDatabase.getAlbum).not.toHaveBeenCalled();
        expect(mockDatabase.getAlbumBySlug).toHaveBeenCalledWith('6avant');
    });

    describe('GET /albums/:idOrSlug/download', () => {
        test('returns 404 when album has no tracks', async () => {
            // Setup
            (mockDatabase.getAlbum as jest.Mock).mockReturnValue({
                id: 1,
                title: 'Empty Album',
                slug: 'empty-album',
                download: 'free',
                visibility: 'public'
            });
            (mockDatabase.getTracksByAlbum as jest.Mock).mockReturnValue([]);

            // Act
            const response = await request(app).get('/albums/1/download');

            // Assert
            expect(response.status).toBe(404);
            expect(response.body).toEqual({ error: "No tracks found" });
        });

        // Before the download gate this ZIP handed out paid releases to anyone
        // who could see them, bypassing the store entirely.
        test('402s a listener on a release that is on sale', async () => {
            (app as any).testAuth = { isAdmin: false, isSuperUser: false, userId: 42, role: 'user' };
            (mockDatabase.getAlbum as jest.Mock).mockReturnValue({
                id: 1, title: 'Paid', slug: 'paid', download: 'codes', price: 5,
                visibility: 'public', is_release: 1, owner_id: 9
            });

            const response = await request(app).get('/albums/1/download');

            expect(response.status).toBe(402);
            expect(mockDatabase.getTracksByAlbum).not.toHaveBeenCalled();
        });

        test('403s a listener on a streaming-only release', async () => {
            (app as any).testAuth = { isAdmin: false, isSuperUser: false, userId: 42, role: 'user' };
            (mockDatabase.getAlbum as jest.Mock).mockReturnValue({
                id: 1, title: 'Stream', slug: 'stream', download: 'none', price: 0,
                visibility: 'public', is_release: 1, owner_id: 9
            });

            const response = await request(app).get('/albums/1/download');

            expect(response.status).toBe(403);
        });

        test('a curator downloads a release that is on sale', async () => {
            (app as any).testAuth = { isAdmin: false, isSuperUser: true, userId: 7, role: 'super_user' };
            (mockDatabase.getAlbum as jest.Mock).mockReturnValue({
                id: 1, title: 'Paid', slug: 'paid', download: 'codes', price: 5,
                visibility: 'public', is_release: 1, owner_id: 9
            });
            (mockDatabase.getTracksByAlbum as jest.Mock).mockReturnValue([]);

            const response = await request(app).get('/albums/1/download');

            // Past the gate: it fails later, on the empty track list.
            expect(response.status).toBe(404);
            expect(mockDatabase.getTracksByAlbum).toHaveBeenCalled();
        });
    });

    describe('GET /albums/:id/download?for=freetunes', () => {
        const free = { id: 1, title: 'Free', slug: 'free', download: 'free', price: 0, visibility: 'public', is_release: 1, owner_id: 9 };

        test('403s anyone but the owner', async () => {
            (app as any).testAuth = { isAdmin: false, isSuperUser: false, userId: 42, role: 'user' };
            (mockDatabase.getAlbum as jest.Mock).mockReturnValue(free);

            const response = await request(app).get('/albums/1/download?for=freetunes');

            expect(response.status).toBe(403);
            expect(mockDatabase.getTracksByAlbum).not.toHaveBeenCalled();
        });

        test('the owner gets numbered tracks and the cover', async () => {
            (app as any).testAuth = { isAdmin: false, isSuperUser: false, userId: 9, role: 'user' };
            await fs.writeFile(path.join(tempMusicDir, 'song.mp3'), 'mp3');
            (mockDatabase.getAlbum as jest.Mock).mockReturnValue({ ...free, cover_path: 'cover.jpg' });
            (mockDatabase.getTracksByAlbum as jest.Mock).mockReturnValue([{ id: 1, title: 'Song', track_num: 3, file_path: 'song.mp3' }]);

            const response = await request(app).get('/albums/1/download?for=freetunes').buffer(true)
                .parse((res, cb) => { const b: Buffer[] = []; res.on('data', (c: Buffer) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });

            expect(response.status).toBe(200);
            const names = (response.body as Buffer).toString('latin1');
            expect(names).toContain('03 - song.mp3');
            expect(names).toContain('cover.jpg');
        });
    });

    describe('Metadata Search & Matching', () => {
        test('GET /albums/search-metadata calls metadataService.searchRelease', async () => {
            const response = await request(app)
                .get('/albums/search-metadata')
                .query({ q: 'Test Query' });

            expect(response.status).toBe(200);
            expect(response.body).toEqual([{ title: 'Matched Album', artist: 'Matched Artist' }]);
        });

        test('POST /albums/:id/match-metadata updates metadata and matches artist', async () => {
            // Setup database mocks
            (mockDatabase.getAlbum as jest.Mock).mockReturnValue({
                id: 1,
                title: 'Old Title',
                owner_id: 1
            });
            (mockCatalogService.updateAlbum as jest.Mock<any>).mockResolvedValue(undefined);

            // Act
            const response = await request(app)
                .post('/albums/1/match-metadata')
                .send({
                    title: 'New Title',
                    artist: 'Matched Artist',
                    genre: 'Rock',
                    year: 2026,
                    description: 'New Description'
                });

            // Assert
            expect(response.status).toBe(200);
            expect(mockCatalogService.updateAlbum).toHaveBeenCalledWith(1, {
                title: 'New Title',
                artist: 'Matched Artist',
                cover_path: undefined,
                genre: 'Rock',
                year: 2026,
                description: 'New Description'
            });
        });
    });
});

