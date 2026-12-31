import { useState } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { GenreMixesField } from './GenreMixesField'

vi.mock('../../services/api', () => ({
  default: { getPublicGenres: vi.fn().mockResolvedValue([{ name: 'House', trackCount: 5 }, { name: 'Noise', trackCount: 1 }]) },
}))

const Harness = ({ initial, onValue }: { initial?: string; onValue: (v: string) => void }) => {
  const [value, setValue] = useState(initial)
  return <GenreMixesField value={value} onChange={(v) => { setValue(v); onValue(v) }} />
}

describe('GenreMixesField', () => {
  it('starts from the automatic genres, then lets the admin pick', async () => {
    const onValue = vi.fn()
    render(<Harness onValue={onValue} />)
    const toggle = screen.getByRole('checkbox', { name: /Choose Genre Playlists/ })
    await vi.waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    expect(onValue).toHaveBeenLastCalledWith('["House"]')
    fireEvent.click(screen.getByRole('checkbox', { name: /Noise/ }))
    expect(onValue).toHaveBeenLastCalledWith('["House","Noise"]')
    fireEvent.click(toggle)
    expect(onValue).toHaveBeenLastCalledWith('')
  })

  it('lets a chosen genre that left the catalog be unchecked', async () => {
    const onValue = vi.fn()
    render(<Harness initial='["Gone"]' onValue={onValue} />)
    fireEvent.click(await screen.findByRole('checkbox', { name: /Gone/ }))
    expect(onValue).toHaveBeenLastCalledWith('[]')
  })
})
