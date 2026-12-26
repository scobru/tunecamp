import { createArtistsRoutes } from '../artists.js';
import express from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';
import { createDatabase, type DatabaseService } from '../../../core/database.js';
import { createLibraryStatsRoutes } from '../../admin/library-stats.js';
import { DiscoveryService } from '../../../modules/catalog/discovery.service.js';

describe('Artists Routes', () => {
    let app: express.Express;
    let mockDatabase: any;
    let mockApService: any;
    const musicDir = '/tmp/music';

    beforeEach(() => {
        mockDatabase = {
            getArtists: jest.fn().mockReturnValue([
                { id: 1, name: 'Artist with Release', slug: 'artist-1', visibility: 'public' },
                { id: 2, name: 'Artist with Album', slug: 'artist-2', visibility: 'public' },
                { id: 3, name: 'Artist with Track', slug: 'artist-3', visibility: 'public' },
                { id: 4, name: 'Private Artist', slug: 'artist-4', visibility: 'private' }
            ]),
            getReleases: jest.fn().mockImplementation((publicOnly) => {
                return publicOnly ? [{ id: 101, artist_id: 1, title: 'Release 1' }] : [];
            }),
            getAlbums: jest.fn().mockImplementation((publicOnly) => {
                return publicOnly ? [{ id: 201, artist_id: 2, title: 'Album 1' }] : [];
            }),
            getTracks: jest.fn().mockImplementation((albumId, publicOnly) => {
                return publicOnly ? [{ id: 301, artist_id: 3, title: 'Track 1' }] : [];
            }),
            isStarred: jest.fn().mockReturnValue(false),
            getItemRating: jest.fn().mockReturnValue(0),
            getArtist: jest.fn(),
            getArtistBySlug: jest.fn(),
            getReleasesByArtist: jest.fn().mockReturnValue([]),
            getAlbumsByArtist: jest.fn().mockReturnValue([]),
            getTracksByArtist: jest.fn().mockReturnValue([]),
            getStarredItems: jest.fn().mockReturnValue([]),
            createArtist: jest.fn().mockReturnValue(4),
            getArtistByName: jest.fn().mockReturnValue(null),
            updateArtist: jest.fn(),
            deleteArtist: jest.fn()
        };

        app = express();
        app.use(express.json());

        // Auth middleware mock
        app.use((req: any, res, next) => {
            req.username = req.headers['x-username'] || 'testuser';
            req.isAdmin = req.headers['x-is-admin'] === 'true';
            req.isSuperUser = req.headers['x-is-superuser'] === 'true';
            req.artistId = req.headers['x-artist-id'] ? parseInt(req.headers['x-artist-id'] as string) : null;
            next();
        });

        const mockMetadataService = {
            searchArtist: jest.fn().mockReturnValue([])
        };
        mockApService = { broadcastActorUpdate: jest.fn<any>().mockResolvedValue({ inboxes: 1 }) };
        app.use('/api/artists', createArtistsRoutes({
            database: mockDatabase,
            library: mockDatabase.library || mockDatabase,
            social: mockDatabase.social || mockDatabase,
            musicDir: musicDir,
            metadataService: mockMetadataService,
            discoveryService: {} as any,
            catalogService: {} as any,
            apService: mockApService as any
        } as any));
    });

    describe('GET /api/artists', () => {
        test('returns all artists for admin', async () => {
            const response = await request(app)
                .get('/api/artists')
                .set('x-is-admin', 'true');

            expect(response.status).toBe(200);
            expect(response.body).toHaveLength(4);
        });

        test('only returns artists with public formal releases, albums, or tracks for non-admin', async () => {
            const response = await request(app)
                .get('/api/artists')
                .set('x-is-admin', 'false');

            expect(response.status).toBe(200);
            // Artist 1 has a release. Artist 2 has a public album. Artist 3 has a public track. Artist 4 is private.
            expect(response.body).toHaveLength(3);
            const ids = response.body.map((a: any) => a.id);
            expect(ids).toContain(1);
            expect(ids).toContain(2);
            expect(ids).toContain(3);
        });

        test('returns own artist profile even if no formal release', async () => {
            const response = await request(app)
                .get('/api/artists')
                .set('x-is-admin', 'false')
                .set('x-artist-id', '4'); // Artist 4 is requesting

            expect(response.status).toBe(200);
            // Artist 1 (public release), Artist 2 (public album), Artist 3 (public track), and Artist 4 (self)
            expect(response.body).toHaveLength(4);
            const ids = response.body.map((a: any) => a.id);
            expect(ids).toContain(1);
            expect(ids).toContain(2);
            expect(ids).toContain(3);
            expect(ids).toContain(4);
        });

        test('scope=instance excludes private library-only artists even for admins', async () => {
            const response = await request(app)
                .get('/api/artists?scope=instance')
                .set('x-is-admin', 'true');

            expect(response.status).toBe(200);
            const ids = response.body.map((a: any) => a.id);
            expect(ids).toEqual([1, 2, 3]);
            expect(response.body.every((a: any) => a.isInstanceArtist === true && a.isLibraryArtist === false)).toBe(true);
        });

        test('scope=library returns only library-only artists for admins', async () => {
            const response = await request(app)
                .get('/api/artists?scope=library')
                .set('x-is-admin', 'true');

            expect(response.status).toBe(200);
            expect(response.body).toHaveLength(1);
            expect(response.body[0].id).toBe(4);
            expect(response.body[0].isLibraryArtist).toBe(true);
            expect(response.body[0].isInstanceArtist).toBe(false);
        });

        test('returns coverImage: null and hasCover: false when artist has no real artwork', async () => {
            mockDatabase.getArtistIdsWithCover = jest.fn().mockReturnValue(new Set([1]));
            const response = await request(app)
                .get('/api/artists')
                .set('x-username', 'cover-check')
                .set('x-is-admin', 'true');

            expect(response.status).toBe(200);
            const a1 = response.body.find((a: any) => a.id === 1);
            const a4 = response.body.find((a: any) => a.id === 4);
            expect(a1.hasCover).toBe(true);
            expect(a1.coverImage).toBe('/api/artists/1/cover');
            expect(a4.hasCover).toBe(false);
            expect(a4.coverImage).toBeNull();
        });

        test('hides virtual site actor (-1) and unpublished linked artists from scope=instance, non-admin list, and scope=library', async () => {
            mockDatabase.getArtists.mockReturnValue([
                { id: -1, name: 'Sudo Records', slug: 'sudo-records', visibility: 'public', isLibraryArtist: false },
                { id: 1, name: 'Artist with Release', slug: 'artist-1', visibility: 'public', isLibraryArtist: false },
                { id: 4, name: 'Private Library Artist', slug: 'artist-4', visibility: 'private', isLibraryArtist: true },
                { id: 5, name: 'Unpublished Linked User', slug: 'unpublished-user', visibility: 'public', isLibraryArtist: false },
            ]);

            const adminInstance = await request(app)
                .get('/api/artists?scope=instance')
                .set('x-username', 'unpub-admin-instance')
                .set('x-is-admin', 'true');
            expect(adminInstance.status).toBe(200);
            expect(adminInstance.body.map((a: any) => a.id)).toEqual([1]);

            const userInstance = await request(app)
                .get('/api/artists?scope=instance')
                .set('x-username', 'unpub-user-instance')
                .set('x-is-admin', 'false');
            expect(userInstance.status).toBe(200);
            expect(userInstance.body.map((a: any) => a.id)).toEqual([1]);

            const userAll = await request(app)
                .get('/api/artists')
                .set('x-username', 'unpub-user-all')
                .set('x-is-admin', 'false');
            expect(userAll.status).toBe(200);
            expect(userAll.body.map((a: any) => a.id)).toEqual([1]);

            const adminLibrary = await request(app)
                .get('/api/artists?scope=library')
                .set('x-username', 'unpub-admin-library')
                .set('x-is-admin', 'true');
            expect(adminLibrary.status).toBe(200);
            expect(adminLibrary.body.map((a: any) => a.id)).toEqual([4]);
        });

        test('keeps site actor and unpublished linked artists visible in scope=all for admins and self', async () => {
            mockDatabase.getArtists.mockReturnValue([
                { id: -1, name: 'Sudo Records', slug: 'sudo-records', visibility: 'public', isLibraryArtist: false },
                { id: 1, name: 'Artist with Release', slug: 'artist-1', visibility: 'public', isLibraryArtist: false },
                { id: 5, name: 'Unpublished Linked User', slug: 'unpublished-user', visibility: 'public', isLibraryArtist: false },
            ]);

            const adminAll = await request(app)
                .get('/api/artists')
                .set('x-username', 'unpub-admin-all')
                .set('x-is-admin', 'true');
            expect(adminAll.status).toBe(200);
            expect(adminAll.body.map((a: any) => a.id)).toEqual([-1, 1, 5]);

            const selfAll = await request(app)
                .get('/api/artists')
                .set('x-username', 'unpub-self-all')
                .set('x-is-admin', 'false')
                .set('x-artist-id', '5');
            expect(selfAll.status).toBe(200);
            expect(selfAll.body.map((a: any) => a.id)).toEqual([1, 5]);
        });

        test('shows previously unpublished artist in scope=instance and non-admin list once they publish content', async () => {
            mockDatabase.getArtists.mockReturnValue([
                { id: 1, name: 'Artist with Release', slug: 'artist-1', visibility: 'public', isLibraryArtist: false },
                { id: 5, name: 'Newly Published Artist', slug: 'new-pub', visibility: 'public', isLibraryArtist: false },
            ]);
            mockDatabase.getReleases.mockImplementation((publicOnly: any) => {
                return publicOnly
                    ? [
                        { id: 101, artist_id: 1, title: 'Release 1' },
                        { id: 102, artist_id: 5, title: 'Debut Release' },
                    ]
                    : [];
            });

            const instanceRes = await request(app)
                .get('/api/artists?scope=instance')
                .set('x-username', 'newly-pub-instance')
                .set('x-is-admin', 'false');
            expect(instanceRes.status).toBe(200);
            expect(instanceRes.body.map((a: any) => a.id)).toEqual([1, 5]);

            const publicRes = await request(app)
                .get('/api/artists')
                .set('x-username', 'newly-pub-all')
                .set('x-is-admin', 'false');
            expect(publicRes.status).toBe(200);
            expect(publicRes.body.map((a: any) => a.id)).toEqual([1, 5]);
        });
    });

    describe('POST /api/artists', () => {
        test('allows admin to create artist', async () => {
            const response = await request(app)
                .post('/api/artists')
                .set('x-is-admin', 'true')
                .send({ name: 'New Artist', bio: 'Bio' });

            expect(response.status).toBe(201);
            expect(mockDatabase.createArtist).toHaveBeenCalledWith('New Artist', 'Bio', undefined, undefined, undefined, undefined);
        });

        test('denies non-admin from creating artist', async () => {
            const response = await request(app)
                .post('/api/artists')
                .set('x-is-admin', 'false')
                .send({ name: 'New Artist' });

            expect(response.status).toBe(401);
        });
    });

    describe('GET /api/artists/:id', () => {
        test('returns 404 if artist not found', async () => {
            mockDatabase.getArtist.mockReturnValue(null);
            const response = await request(app).get('/api/artists/999');
            expect(response.status).toBe(404);
        });

        test('returns artist details for admin', async () => {
            const artist = { id: 1, name: 'Artist 1', slug: 'artist-1' };
            mockDatabase.getArtist.mockReturnValue(artist);
            
            const response = await request(app)
                .get('/api/artists/1')
                .set('x-is-admin', 'true');

            expect(response.status).toBe(200);
            expect(response.body.name).toBe('Artist 1');
        });

        test('lists Google Drive tracks with no album to admins only', async () => {
            mockDatabase.getArtist.mockReturnValue({ id: 1, name: 'Artist 1', slug: 'artist-1' });
            mockDatabase.getTracksByArtist.mockReturnValue([
                { id: 1, album_id: null, title: 'Drive', service: 'google-drive', file_path: null },
                { id: 2, album_id: null, title: 'Link', service: 'link', file_path: null }
            ]);
            const titles = async (isAdmin: string) =>
                (await request(app).get('/api/artists/1').set('x-is-admin', isAdmin)).body.tracks.map((t: any) => t.title);
            expect(await titles('false')).toEqual(['Link']);
            expect(await titles('true')).toEqual(['Drive', 'Link']);
        });

        test('returns hasCover: false, isLibraryArtist: true, and normalized tracks for cover-less library artists', async () => {
            mockDatabase.getArtist.mockReturnValue({ id: 9, name: 'Anth Matt', slug: 'anth-matt', visibility: 'private', isLibraryArtist: true });
            mockDatabase.getTracksByArtist.mockReturnValue([
                { id: 77, artist_id: 9, album_id: null, title: 'Ada - Eve', service: 'google-drive', file_path: null, format: 'mp3' }
            ]);
            const response = await request(app).get('/api/artists/9').set('x-is-admin', 'true');
            expect(response.status).toBe(200);
            expect(response.body.hasCover).toBe(false);
            expect(response.body.coverImage).toBeNull();
            expect(response.body.isLibraryArtist).toBe(true);
            expect(response.body.isInstanceArtist).toBe(false);
            expect(response.body.tracks[0]).toMatchObject({ artistId: 9, artistName: 'Anth Matt', service: 'google-drive', format: 'mp3' });
        });

        test('returns artist with private album if user has starred a track in it', async () => {
            const artist = { id: 1, name: 'Artist 1', slug: 'artist-1', visibility: 'public' };
            mockDatabase.getArtist.mockReturnValue(artist);
            
            // Mock empty public content
            mockDatabase.getReleasesByArtist.mockReturnValue([]);
            mockDatabase.getAlbumsByArtist.mockImplementation((id: any, profile: any) => {
                if (profile === 'ALL_ACCESS') return [{ id: 501, title: 'Private Album', visibility: 'private' }];
                return [];
            });
            mockDatabase.getTracksByArtist.mockImplementation((id: any, profile: any) => {
                if (profile === 'ALL_ACCESS') return [{ id: 901, title: 'Starred Track', album_id: 501 }];
                return [];
            });
            
            // User has starred the track
            mockDatabase.getStarredItems.mockImplementation((user: any, type: any) => {
                if (type === 'track') return [{ item_id: '901' }];
                return [];
            });

            const response = await request(app)
                .get('/api/artists/1')
                .set('x-username', 'testuser')
                .set('x-is-admin', 'false');

            expect(response.status).toBe(200);
            // The private album should be visible now
            expect(response.body.albums).toHaveLength(1);
            expect(response.body.albums[0].id).toBe(501);
        });

        test('returns artist with starred private album', async () => {
            const artist = { id: 1, name: 'Artist 1', slug: 'artist-1', visibility: 'public' };
            mockDatabase.getArtist.mockReturnValue(artist);
            
            mockDatabase.getReleasesByArtist.mockReturnValue([]);
            mockDatabase.getAlbumsByArtist.mockImplementation((id: any, profile: any) => {
                if (profile === 'ALL_ACCESS') return [{ id: 502, title: 'Starred Private Album', visibility: 'private' }];
                return [];
            });
            mockDatabase.getTracksByArtist.mockReturnValue([]);
            
            mockDatabase.getStarredItems.mockImplementation((user: any, type: any) => {
                if (type === 'album') return [{ item_id: '502' }];
                return [];
            });

            const response = await request(app)
                .get('/api/artists/1')
                .set('x-username', 'testuser')
                .set('x-is-admin', 'false');

            expect(response.status).toBe(200);
            expect(response.body.albums).toHaveLength(1);
            expect(response.body.albums[0].id).toBe(502);
        });
    });

    describe('POST /api/artists/:id/star (listener)', () => {
        const star = () => {
            const listener = express();
            listener.use((req: any, _res, next) => { req.username = 'listener'; req.context = { role: 'user' }; next(); });
            listener.use('/api/artists', createArtistsRoutes({ library: mockDatabase, social: mockDatabase } as any));
            return request(listener).post('/api/artists/4/star');
        };

        beforeEach(() => {
            mockDatabase.starItem = jest.fn();
            mockDatabase.getArtist.mockReturnValue({ id: 4, visibility: 'private' });
        });

        test('allows an artist listed only because of public tracks', async () => {
            mockDatabase.getTracksByArtist.mockReturnValue([{ id: 301 }]);
            expect((await star()).status).toBe(200);
        });

        test('denies an artist with no public content', async () => {
            expect((await star()).status).toBe(403);
        });
    });

    describe('PUT /api/artists/:id', () => {
        test('allows admin to update artist', async () => {
            const artist = { id: 1, name: 'Artist 1', slug: 'artist-1' };
            mockDatabase.getArtist.mockReturnValue(artist);

            const response = await request(app)
                .put('/api/artists/1')
                .set('x-is-admin', 'true')
                .send({ name: 'Updated Artist', bio: 'Updated Bio' });

            expect(response.status).toBe(200);
            expect(mockDatabase.updateArtist).toHaveBeenCalledWith(1, 'Updated Artist', 'Updated Bio', undefined, undefined, undefined, undefined, undefined, undefined);
        });

        test('allows self (artist editing own profile) to update artist', async () => {
            const artist = { id: 2, name: 'Artist 2', slug: 'artist-2' };
            mockDatabase.getArtist.mockReturnValue(artist);

            const response = await request(app)
                .put('/api/artists/2')
                .set('x-is-admin', 'false')
                .set('x-artist-id', '2')
                .send({ name: 'Updated Artist 2', bio: 'Updated Bio 2' });

            expect(response.status).toBe(200);
            expect(mockDatabase.updateArtist).toHaveBeenCalledWith(2, 'Updated Artist 2', 'Updated Bio 2', undefined, undefined, undefined, undefined, undefined, undefined);
        });

        /**
         * Name, bio, links and avatar are the ActivityPub actor's name, summary,
         * attachment and icon. Remote servers cache all of it and refresh only on
         * an actor Update — without this the edit is local-only, exactly as the
         * avatar upload was.
         */
        test('announces an actor Update so the Fediverse sees the change', async () => {
            const artist = { id: 1, name: 'Artist 1', slug: 'artist-1' };
            mockDatabase.getArtist.mockReturnValue(artist);

            const response = await request(app)
                .put('/api/artists/1')
                .set('x-is-admin', 'true')
                .send({ name: 'Renamed', bio: 'New bio' });

            expect(response.status).toBe(200);
            expect(mockApService.broadcastActorUpdate).toHaveBeenCalledWith(1);
        });

        test('a refused edit announces nothing', async () => {
            const artist = { id: 1, name: 'Artist 1', slug: 'artist-1' };
            mockDatabase.getArtist.mockReturnValue(artist);

            await request(app)
                .put('/api/artists/1')
                .set('x-is-admin', 'false')
                .set('x-artist-id', '2')
                .send({ name: 'Hack Artist' });

            expect(mockApService.broadcastActorUpdate).not.toHaveBeenCalled();
        });

        test('denies non-admin, non-self from updating artist', async () => {
            const artist = { id: 1, name: 'Artist 1', slug: 'artist-1' };
            mockDatabase.getArtist.mockReturnValue(artist);

            const response = await request(app)
                .put('/api/artists/1')
                .set('x-is-admin', 'false')
                .set('x-artist-id', '2')
                .send({ name: 'Hack Artist' });

            expect(response.status).toBe(403);
        });
    });
});

describe('Artist secrets', () => {
    let db: DatabaseService;
    let app: express.Express;
    let artistId: number;

    beforeEach(() => {
        db = createDatabase(':memory:');
        artistId = db.createArtist('Leaky');
        db.updateArtist(artistId, undefined, undefined, undefined, undefined, undefined, undefined, 'public');
        db.updateArtistKeys(artistId, 'PUB', 'SECRET-KEY');
        db.setArtistStripeAccountId(artistId, 'acct_secret');
        const trackId = db.createTrack({ title: 'T', artist_id: artistId, file_path: 't.mp3' } as any);
        db.recordPlay(trackId);

        app = express();
        app.use((req: any, _res, next) => {
            req.username = 'root';
            req.isAdmin = true;
            next();
        });
        const container = { database: db, library: db, social: db, musicDir: '/tmp/music' } as any;
        app.use('/api/artists', createArtistsRoutes(container));
        app.use('/api/stats', createLibraryStatsRoutes(container));
    });

    afterEach(() => db.db.close());

    test('never reach a response, but stay readable on the server', async () => {
        const responses = [
            await request(app).get('/api/artists'),
            await request(app).get(`/api/artists/${artistId}`),
            await request(app).get('/api/artists/leaky'),
            await request(app).put(`/api/artists/${artistId}`).send({ bio: 'new' }),
            await request(app).get('/api/stats/top-artists'),
        ];
        const search = await new DiscoveryService(db, {} as any, {} as any).search('leaky', true);

        for (const body of [...responses.map(r => r.text), JSON.stringify(search), JSON.stringify(db.search('leaky'))]) {
            expect(body).toContain('Leaky');
            expect(body).not.toMatch(/SECRET-KEY|private_key|acct_secret|stripe_account_id/);
        }
        expect(db.getArtist(artistId)).toHaveProperty('private_key', 'SECRET-KEY');
        expect(db.getArtist(artistId)).toHaveProperty('stripe_account_id', 'acct_secret');
    });

    test('getArtistIdsWithCover detects artist photo, album cover, and track artwork only', () => {
        const bareId = db.createArtist('Bare Artist');
        const albumArtId = db.createArtist('Album Art Artist');
        const trackArtId = db.createArtist('Track Art Artist');
        const photoId = db.createArtist('Photo Artist', undefined, 'photo.jpg');

        db.createAlbum({
            title: 'With Cover', slug: 'with-cover', artist_id: albumArtId, cover_path: 'cover.jpg',
            visibility: 'private', is_release: false, status: 'draft',
        } as any);
        db.createTrack({ title: 'Art Track', artist_id: trackArtId, external_artwork: 'https://example.com/a.jpg' } as any);
        db.createTrack({ title: 'Bare Track', artist_id: bareId, file_path: null, service: 'google-drive' } as any);

        const withCover = db.getArtistIdsWithCover();
        expect(withCover.has(bareId)).toBe(false);
        expect(withCover.has(albumArtId)).toBe(true);
        expect(withCover.has(trackArtId)).toBe(true);
        expect(withCover.has(photoId)).toBe(true);

        const trackRows = db.getTracks(undefined, 'ALL_ACCESS' as any);
        const bareRow = trackRows.find(t => t.title === 'Bare Track');
        expect(bareRow).toHaveProperty('album_cover_path', null);
    });
});
