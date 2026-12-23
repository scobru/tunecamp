import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { DriveFolderCard } from './DriveFolderCard'

const api = vi.hoisted(() => ({
  getDriveFolder: vi.fn(),
  connectDriveFolder: vi.fn(),
  syncDriveFolder: vi.fn(),
  disconnectDriveFolder: vi.fn(),
}))
vi.mock('../../services/api', () => ({ default: api }))
vi.mock('../../utils/notify', () => ({ notify: { error: vi.fn() } }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/utils/confirm', () => ({ confirm: confirmMock }))

const disconnected = { connected: false, folderName: null, lastSync: null, trackCount: 0, sync: null }
const connected = { ...disconnected, connected: true, folderName: 'My Music', trackCount: 2 }

describe('DriveFolderCard', () => {
  beforeEach(() => vi.clearAllMocks())

  it('connects a folder and shows it', async () => {
    api.getDriveFolder.mockResolvedValue(disconnected)
    api.connectDriveFolder.mockResolvedValue(connected)
    render(<DriveFolderCard />)
    fireEvent.change(await screen.findByLabelText('Folder link'), { target: { value: 'folder-link' } })
    fireEvent.change(screen.getByLabelText(/Service account key/), { target: { value: '{}' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByText('My Music')).toBeInTheDocument()
    expect(api.connectDriveFolder).toHaveBeenCalledWith('folder-link', '{}')
  })

  it('disconnects only after confirmation', async () => {
    api.getDriveFolder.mockResolvedValue(connected)
    api.disconnectDriveFolder.mockResolvedValue(disconnected)
    confirmMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    render(<DriveFolderCard />)
    const button = await screen.findByRole('button', { name: 'Disconnect' })
    fireEvent.click(button)
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1))
    expect(api.disconnectDriveFolder).not.toHaveBeenCalled()
    fireEvent.click(button)
    expect(await screen.findByLabelText('Folder link')).toBeInTheDocument()
  })
})
