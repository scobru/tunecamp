import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import Archive from '../Archive';
import API from '../../services/api';
import { useAuthStore } from '../../stores/useAuthStore';

vi.mock('../../stores/useAuthStore', () => ({
  useAuthStore: vi.fn(),
}));

const playTrackMock = vi.fn();
vi.mock('../../stores/usePlayerStore', () => ({
  usePlayerStore: vi.fn(() => ({ playTrack: playTrackMock })),
}));

vi.mock('../../stores/useConfigStore', () => ({
  useConfigStore: vi.fn(() => ({ cacheBuster: 0 })),
}));

vi.mock('../../services/api', () => ({
  default: {
    getTracks: vi.fn(),
    getAlbums: vi.fn(),
    getArtists: vi.fn(),
    getPlaylists: vi.fn(),
    getAlbumCoverUrl: vi.fn((id) => `/api/albums/${id}/cover`),
    getReleaseCoverUrl: vi.fn((id) => `/api/releases/${id}/cover`),
    getTrackDownloadUrl: vi.fn((id) => `/api/tracks/${id}/download`),
  },
}));

function renderArchive(initialUrl = '/archive') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialUrl]}>
        <Archive />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Archive page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useAuthStore).mockReturnValue({
      isAuthenticated: true,
      role: 'admin',
      user: { username: 'admin', isRootAdmin: true },
    } as any);
    vi.mocked(API.getTracks).mockResolvedValue([
      {
        id: 1,
        title: 'Local Demo',
        artistId: 10,
        artistName: 'Local Tag Artist',
        albumId: 100,
        albumName: 'Local Tape',
        file_path: 'local/demo.flac',
        format: 'flac',
        duration: 210,
      } as any,
      {
        id: 2,
        title: 'Ada - Eve (DJ Koze Remix)',
        artistId: 11,
        artistName: 'Anth Matt',
        albumId: null,
        service: 'google-drive',
        file_path: null,
        format: 'mp3',
        duration: 594,
      } as any,
    ]);
    vi.mocked(API.getAlbums).mockResolvedValue([
      { id: 100, title: 'Local Tape', slug: 'local-tape', artistName: 'Local Tag Artist', is_release: false, visibility: 'private', coverImage: 'cover.jpg' } as any,
      { id: 101, title: 'Drive Tag Album', slug: 'gdrive-tag-11-album', artistName: 'Anth Matt', is_release: false, visibility: 'private', coverImage: null } as any,
      { id: 102, title: 'Public Release', slug: 'pub', artistName: 'Real Artist', is_release: true, visibility: 'public', coverImage: 'pub.jpg' } as any,
    ]);
    vi.mocked(API.getArtists).mockResolvedValue([
      { id: 10, name: 'Local Tag Artist', slug: 'local-tag-artist', isLibraryArtist: true, coverImage: null } as any,
      { id: 11, name: 'Anth Matt', slug: 'anth-matt', isLibraryArtist: true, coverImage: null } as any,
    ]);
    vi.mocked(API.getPlaylists).mockResolvedValue([
      { id: 5, name: 'ACID HOUSE', description: 'From Google Drive', isPublic: false, trackCount: 12 } as any,
      { id: 6, name: 'My Mix', description: 'Custom', isPublic: true, trackCount: 3 } as any,
    ]);
  });

  it('renders private tracks and filters between Local Server and Google Drive', async () => {
    renderArchive();

    expect(await screen.findByText('Local Demo')).toBeInTheDocument();
    expect(screen.getByText('Ada - Eve (DJ Koze Remix)')).toBeInTheDocument();
    expect(API.getTracks).toHaveBeenCalledWith({ mine: false, scope: 'private' });
    expect(API.getArtists).toHaveBeenCalledWith({ scope: 'library' });

    fireEvent.click(screen.getByRole('button', { name: /Google Drive \(1\)/i }));
    expect(screen.queryByText('Local Demo')).not.toBeInTheDocument();
    expect(screen.getByText('Ada - Eve (DJ Koze Remix)')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Download Ada - Eve/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Local Server \(1\)/i }));
    expect(screen.getByText('Local Demo')).toBeInTheDocument();
    expect(screen.getByLabelText('Download Local Demo')).toBeInTheDocument();
  });

  it('shows private albums, inline library artist filtering, and Drive folder playlists', async () => {
    renderArchive('/archive?tab=albums');

    expect(await screen.findByText('Local Tape')).toBeInTheDocument();
    expect(screen.getByText('Drive Tag Album')).toBeInTheDocument();
    expect(screen.queryByText('Public Release')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Artists/i }));
    fireEvent.click(await screen.findByText('Anth Matt'));

    await waitFor(() => {
      expect(screen.getByText('Ada - Eve (DJ Koze Remix)')).toBeInTheDocument();
      expect(screen.queryByText('Local Demo')).not.toBeInTheDocument();
      expect(screen.getByText('Filtered by artist:')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: /Drive Folders/i }));
    expect(await screen.findByText('ACID HOUSE')).toBeInTheDocument();
    expect(screen.queryByText('My Mix')).not.toBeInTheDocument();
  });
});
