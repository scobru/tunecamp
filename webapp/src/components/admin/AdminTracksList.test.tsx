import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AdminTracksList } from './AdminTracksList'

const api = vi.hoisted(() => ({
  getTracks: vi.fn(),
  deleteTracksBatch: vi.fn(),
  aiStatus: vi.fn(),
  getTrackDownloadUrl: () => '#',
}))
vi.mock('../../services/api', () => ({ default: api }))
const notifyError = vi.hoisted(() => vi.fn())
vi.mock('../../utils/notify', () => ({ notify: { error: notifyError } }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/utils/confirm', () => ({ confirm: confirmMock }))

const library = { album_id: 1, album_visibility: 'private', album_is_release: 0 }
const drive = { ...library, service: 'google-drive', file_path: null }
const tracks = [
  { ...library, id: 1, title: 'Local', file_path: 'a.mp3' },
  { id: 2, title: 'No album', album_id: null, file_path: 'b.mp3' },
  { ...library, id: 3, title: 'Draft release', file_path: 'c.mp3', album_is_release: 1 },
  { ...library, id: 4, title: 'Published', file_path: 'd.mp3', album_visibility: 'public' },
  { ...library, id: 5, title: 'Board link', file_path: null, service: 'link' },
  { ...drive, id: 6, title: 'Drive one' },
  { ...drive, id: 7, title: 'Drive two' },
]

describe('AdminTracksList quick selection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.getTracks.mockResolvedValue(tracks)
    api.aiStatus.mockResolvedValue({ configured: false })
    api.deleteTracksBatch.mockResolvedValue({ success: 2, failed: 0 })
    confirmMock.mockResolvedValue(true)
  })

  it('selects private server tracks only, never releases or links', async () => {
    render(<AdminTracksList mine />)
    fireEvent.click(await screen.findByRole('button', { name: 'Server (2)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Batch Delete' }))
    await waitFor(() => expect(api.deleteTracksBatch).toHaveBeenCalledWith([1, 2], true))
    expect(confirmMock.mock.calls[0][0]).not.toContain('Drive')
  })

  it('selects Drive tracks within the search and adds to the current selection', async () => {
    render(<AdminTracksList mine />)
    fireEvent.click(await screen.findByRole('button', { name: 'Server (2)' }))
    fireEvent.change(screen.getByPlaceholderText('Search tracks...'), { target: { value: 'two' } })
    fireEvent.click(screen.getByRole('button', { name: 'Google Drive (1)' }))
    expect(screen.getByText('3 tracks selected')).toBeInTheDocument()
  })

  it('deletes large selections in chunks and reports failures', async () => {
    api.getTracks.mockResolvedValue(Array.from({ length: 501 }, (_, i) => ({ ...drive, id: i + 1, title: `T${i}` })))
    api.deleteTracksBatch.mockResolvedValue({ success: 499, failed: 1 })
    render(<AdminTracksList mine />)
    fireEvent.click(await screen.findByText('Google Drive (501)'))
    fireEvent.click(screen.getByText('Batch Delete'))
    await waitFor(() => expect(notifyError).toHaveBeenCalledWith(null, '2 of 501 tracks could not be deleted'))
    expect(api.deleteTracksBatch.mock.calls.map(([ids]) => ids.length)).toEqual([500, 1])
    expect(confirmMock.mock.calls[0][0]).toContain('Your files on Drive are not touched')
  })
})
