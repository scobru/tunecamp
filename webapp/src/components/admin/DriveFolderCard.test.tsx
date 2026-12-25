import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { DriveFolderCard } from './DriveFolderCard'

const api = vi.hoisted(() => ({
  getDriveFolder: vi.fn(),
  connectDriveFolder: vi.fn(),
  removeDriveFolder: vi.fn(),
  syncDriveFolder: vi.fn(),
  disconnectDriveFolder: vi.fn(),
}))
vi.mock('../../services/api', () => ({ default: api }))
vi.mock('../../utils/notify', () => ({ notify: { error: vi.fn() } }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/utils/confirm', () => ({ confirm: confirmMock }))

const disconnected = { connected: false, folders: [], clientEmail: null, lastSync: null, trackCount: 0, sync: null }
const connected = { ...disconnected, connected: true, folders: [{ id: 'one', name: 'My Music' }], clientEmail: 'reader@example.com', trackCount: 2 }
const two = { ...connected, folders: [...connected.folders, { id: 'two', name: 'More' }] }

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

  it('adds a second folder with the stored key, then removes it', async () => {
    api.getDriveFolder.mockResolvedValue(connected)
    api.connectDriveFolder.mockResolvedValue(two)
    api.removeDriveFolder.mockResolvedValue(connected)
    confirmMock.mockResolvedValue(true)
    render(<DriveFolderCard />)
    fireEvent.change(await screen.findByLabelText('Folder link'), { target: { value: 'second-link' } })
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add folder' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove More' }))
    expect(api.connectDriveFolder).toHaveBeenCalledWith('second-link', undefined)
    await waitFor(() => expect(screen.queryByText('More')).toBeNull())
    expect(api.removeDriveFolder).toHaveBeenCalledWith('two')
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
    expect(await screen.findByLabelText(/Service account key/)).toBeInTheDocument()
  })
})
