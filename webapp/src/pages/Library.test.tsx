import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import Library from './Library';
import API from '../services/api';
import { useAuthStore } from '../stores/useAuthStore';

vi.mock('../stores/useAuthStore', () => ({
  useAuthStore: vi.fn(),
}));

vi.mock('../stores/usePlayerStore', () => ({
  usePlayerStore: vi.fn(() => ({
    playTrack: vi.fn(),
  })),
}));

vi.mock('../components/modals/CreateUserPlaylistModal', () => ({
  CreateUserPlaylistModal: () => null,
}));

vi.mock('../services/api', () => ({
  default: {
    getTracks: vi.fn(),
    getAlbums: vi.fn(),
    getReleases: vi.fn(),
    getArtists: vi.fn(),
    getPlaylists: vi.fn(),
    unstarTrack: vi.fn(),
    unstarAlbum: vi.fn(),
    unstarArtist: vi.fn(),
    getReleaseCoverUrl: vi.fn((id) => `/api/releases/${id}/cover`),
    getAlbumCoverUrl: vi.fn((id) => `/api/albums/${id}/cover`),
    getArtistCoverUrl: vi.fn((id) => `/api/artists/${id}/cover`),
  },
}));

function renderLibrary(
  initialUrl = '/library?tab=albums',
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialUrl]}>
        <Library />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

describe('Library page — Albums tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useAuthStore).mockReturnValue({
      isAuthenticated: true,
      isInitializing: false,
      user: { username: 'fid_user' },
    } as any);
    vi.mocked(API.getTracks).mockResolvedValue([]);
    vi.mocked(API.getArtists).mockResolvedValue([]);
    vi.mocked(API.getPlaylists).mockResolvedValue([]);
    vi.mocked(API.unstarAlbum).mockResolvedValue({ success: true, starred: false });
  });

  it('keeps starred formal releases even when releases payload lacks starred flag, and links to /releases/...', async () => {
    vi.mocked(API.getAlbums).mockResolvedValue([
      {
        id: 7,
        title: 'Playground',
        slug: 'playground',
        artistName: 'Homologo',
        year: 2026,
        type: 'album',
        is_release: true,
        starred: true,
      } as any,
      {
        id: 12,
        title: 'Tape Vault',
        slug: 'tape-vault',
        artistName: 'Homologo',
        year: 2025,
        type: 'album',
        is_release: false,
        starred: true,
      } as any,
    ]);
    vi.mocked(API.getReleases).mockResolvedValue([
      {
        id: 7,
        title: 'Playground',
        slug: 'playground',
        artistName: 'Homologo',
        year: 2026,
        type: 'album',
        is_formal_release: true,
        // intentionally omit `starred` to verify merge preserves starred: true
      } as any,
    ]);

    renderLibrary('/library?tab=albums');

    expect(await screen.findByText('Playground')).toBeInTheDocument();
    expect(screen.getByText('Tape Vault')).toBeInTheDocument();

    const albumsTab = screen.getByRole('button', { name: /Albums/i });
    expect(albumsTab).toHaveTextContent('2');

    const playgroundLink = screen.getByText('Playground').closest('a');
    expect(playgroundLink).toHaveAttribute('href', '/releases/playground');

    const tapeVaultLink = screen.getByText('Tape Vault').closest('a');
    expect(tapeVaultLink).toHaveAttribute('href', '/albums/tape-vault');
  });

  it('unstars an album and removes it from the list and tab count', async () => {
    vi.mocked(API.getAlbums).mockResolvedValue([]);
    vi.mocked(API.getReleases).mockResolvedValue([
      {
        id: 9,
        title: 'Waterflow',
        slug: 'waterflow',
        artistName: 'Homologo',
        year: 2026,
        type: 'album',
        is_formal_release: true,
        starred: true,
      } as any,
    ]);

    renderLibrary('/library?tab=albums');

    expect(await screen.findByText('Waterflow')).toBeInTheDocument();
    const removeBtn = screen.getByTitle('Remove from favorites');
    fireEvent.click(removeBtn);

    await waitFor(() => {
      expect(API.unstarAlbum).toHaveBeenCalledWith(9);
      expect(screen.queryByText('Waterflow')).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /Albums/i })).toHaveTextContent('0');
  });
});

describe('Library page — Playlists tab', () => {
  it('shows the cached list at once when coming back, while refreshing it', async () => {
    vi.mocked(useAuthStore).mockReturnValue({
      isAuthenticated: true,
      isInitializing: false,
      user: { username: 'me' },
    } as any);
    for (const list of [API.getTracks, API.getAlbums, API.getReleases, API.getArtists]) vi.mocked(list).mockResolvedValue([]);
    vi.mocked(API.getPlaylists).mockResolvedValueOnce([
      { id: 1, name: 'Acid House', username: 'me', isPublic: false, trackCount: 3, trackCovers: ['/api/albums/5/cover'] } as any,
    ]);

    const { unmount, client } = renderLibrary('/library');
    expect(await screen.findByText('Acid House')).toBeInTheDocument();
    unmount();

    vi.mocked(API.getPlaylists).mockResolvedValueOnce([
      { id: 2, name: 'Dub Techno', username: 'me', isPublic: false, trackCount: 1 } as any,
    ]);
    renderLibrary('/library', client);
    expect(screen.getByText('Acid House')).toBeInTheDocument();
    expect(await screen.findByText('Dub Techno')).toBeInTheDocument();
    expect(screen.queryByText('Acid House')).not.toBeInTheDocument();
  });

  it('excludes dynamic genre mixes from the Playlists count and Public tab, placing them in Genre Mixes', async () => {
    vi.mocked(useAuthStore).mockReturnValue({
      isAuthenticated: true,
      isInitializing: false,
      user: { username: 'me' },
    } as any);
    for (const list of [API.getTracks, API.getAlbums, API.getReleases, API.getArtists]) vi.mocked(list).mockResolvedValue([]);
    vi.mocked(API.getPlaylists).mockResolvedValue([
      { id: 1, name: 'My Private Set', username: 'me', isPublic: false, trackCount: 4 } as any,
      { id: 2, name: 'This is Homologo', username: 'homologo', isPublic: true, trackCount: 30 } as any,
      { id: 'genre:techno', name: 'Techno Mix', username: 'system', isPublic: true, trackCount: 12 } as any,
    ]);

    renderLibrary('/library?tab=playlists');

    expect(await screen.findByText('My Private Set')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Playlists/i })).toHaveTextContent('2');

    fireEvent.click(screen.getByRole('tab', { name: /^Public$/i }));
    expect(screen.getByText('This is Homologo')).toBeInTheDocument();
    expect(screen.queryByText('Techno Mix')).not.toBeInTheDocument();

    const genreTab = screen.getByRole('tab', { name: /Genre Mixes/i });
    expect(genreTab).toHaveTextContent('1');
    fireEvent.click(genreTab);
    expect(screen.getByText('Techno Mix')).toBeInTheDocument();
    expect(screen.queryByText('This is Homologo')).not.toBeInTheDocument();
  });

  it('hides the Genre Mixes tab when no dynamic genre mixes are returned', async () => {
    vi.mocked(useAuthStore).mockReturnValue({
      isAuthenticated: true,
      isInitializing: false,
      user: { username: 'me' },
    } as any);
    for (const list of [API.getTracks, API.getAlbums, API.getReleases, API.getArtists]) vi.mocked(list).mockResolvedValue([]);
    vi.mocked(API.getPlaylists).mockResolvedValue([
      { id: 2, name: 'This is Homologo', username: 'homologo', isPublic: true, trackCount: 30 } as any,
    ]);

    renderLibrary('/library?tab=playlists');

    expect(await screen.findByRole('tab', { name: /^Public$/i })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Genre Mixes/i })).not.toBeInTheDocument();
  });
});
