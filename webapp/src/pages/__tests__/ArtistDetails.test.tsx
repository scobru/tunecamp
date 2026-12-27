import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import ArtistDetails from '../ArtistDetails';
import API from '../../services/api';
import { useAuthStore } from '../../stores/useAuthStore';

vi.mock('../../stores/useAuthStore', () => ({
  useAuthStore: vi.fn(),
}));

vi.mock('../../stores/usePlayerStore', () => ({
  usePlayerStore: vi.fn(() => ({ playTrack: vi.fn() })),
}));

vi.mock('../../stores/useConfigStore', () => ({
  useConfigStore: vi.fn(() => ({ cacheBuster: 0 })),
}));

vi.mock('../../components/modals/SubscriptionModal', () => ({
  SubscriptionModal: () => null,
}));

vi.mock('../Store', () => ({
  AssetCard: () => null,
  AssetViewerModal: () => null,
}));

vi.mock('../../services/api', () => ({
  default: {
    getArtist: vi.fn(),
    getArtistPosts: vi.fn().mockResolvedValue([]),
    getPublicAssets: vi.fn().mockResolvedValue([]),
    getArtistEvents: vi.fn().mockResolvedValue([]),
    getArtistCoverUrl: vi.fn((id) => `/api/artists/${id}/cover`),
    getArtistBannerUrl: vi.fn((id) => `/api/artists/${id}/banner`),
    getAlbumCoverUrl: vi.fn((id) => `/api/albums/${id}/cover`),
    getReleaseCoverUrl: vi.fn((id) => `/api/releases/${id}/cover`),
  },
}));

function renderDetail(idOrSlug = 'anth-matt') {
  return render(
    <MemoryRouter initialEntries={[`/artists/${idOrSlug}`]}>
      <Routes>
        <Route path="/artists/:idOrSlug" element={<ArtistDetails />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ArtistDetails page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useAuthStore).mockReturnValue({
      isAdminAuthenticated: true,
      user: { username: 'admin' },
    } as any);
  });

  it('renders a compact minimal header without RSS Feed or orphaned label for library-only artists', async () => {
    vi.mocked(API.getArtist).mockResolvedValue({
      id: 9,
      name: 'Anth Matt',
      slug: 'anth-matt',
      isLibraryArtist: true,
      coverImage: null,
      releases: [],
      albums: [],
      tracks: [
        { id: 77, title: 'Ada - Eve (DJ Koze Remix)', artistName: 'Anth Matt', service: 'google-drive', file_path: null, format: 'mp3', duration: 594 },
      ],
    } as any);

    renderDetail('anth-matt');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Anth Matt' })).toBeInTheDocument();
    });

    expect(screen.getByText('Private Archive')).toBeInTheDocument();
    expect(screen.getByText('Google Drive')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tracks' })).toBeInTheDocument();
    expect(screen.queryByText('RSS Feed')).not.toBeInTheDocument();
    expect(screen.queryByText(/Orphaned Tracks/i)).not.toBeInTheDocument();
    expect(screen.queryAllByRole('img')).toHaveLength(0);
  });

  it('keeps the full showcase header including RSS Feed for instance artists', async () => {
    vi.mocked(API.getArtist).mockResolvedValue({
      id: 1,
      name: 'Real Label Artist',
      slug: 'real-artist',
      isLibraryArtist: false,
      coverImage: '/api/artists/1/cover',
      releases: [{ id: 10, title: 'Debut LP', slug: 'debut-lp', year: 2026, type: 'album' }],
      albums: [],
      tracks: [],
    } as any);

    renderDetail('real-artist');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Real Label Artist' })).toBeInTheDocument();
    });

    expect(screen.getByText('RSS Feed')).toBeInTheDocument();
    expect(screen.getByText('Discography')).toBeInTheDocument();
  });
});
