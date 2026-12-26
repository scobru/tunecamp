import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import Artists from '../Artists';
import API from '../../services/api';

vi.mock('../../stores/useConfigStore', () => ({
  useConfigStore: vi.fn(() => ({ cacheBuster: 0 })),
}));

vi.mock('../../services/api', () => ({
  default: {
    getArtists: vi.fn(),
    getCurrentUser: vi.fn(),
    getArtistCoverUrl: vi.fn((id) => `/api/artists/${id}/cover`),
    deleteArtist: vi.fn(),
    starArtist: vi.fn(),
    unstarArtist: vi.fn(),
  },
}));

describe('Artists page (Explore)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(API.getCurrentUser).mockResolvedValue({ isAdmin: true, isRootAdmin: true } as any);
    vi.mocked(API.getArtists).mockResolvedValue([
      { id: 1, name: 'Sudo Artist', slug: 'sudo-artist', coverImage: '/api/artists/1/cover', isInstanceArtist: true } as any,
      { id: 2, name: 'No Photo Artist', slug: 'no-photo', coverImage: null, isInstanceArtist: true } as any,
    ]);
  });

  it('requests instance scope only, renders initial fallback for coverImage: null, and links admins to Archive', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Artists />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Sudo Artist')).toBeInTheDocument();
      expect(screen.getByText('No Photo Artist')).toBeInTheDocument();
    });

    expect(API.getArtists).toHaveBeenCalledWith({ scope: 'instance' });
    expect(screen.getByRole('link', { name: /Private Archive/i })).toHaveAttribute('href', '/archive?tab=artists');

    const images = screen.getAllByRole('img');
    expect(images).toHaveLength(1);
    expect(images[0]).toHaveAttribute('alt', 'Sudo Artist');
  });
});
