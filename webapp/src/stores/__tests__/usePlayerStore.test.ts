import { vi, describe, test, expect, beforeEach } from 'vitest';
import { usePlayerStore } from '../usePlayerStore';
import API from '../../services/api';

vi.mock('../../services/api', () => ({
    default: {
        recordPlay: vi.fn(() => Promise.resolve({ success: true })),
        getRandomTracks: vi.fn(),
    }
}));

describe('usePlayerStore', () => {
    const track1 = { id: 1, title: 'Track 1', artist: 'Artist A' } as any;
    const track2 = { id: 2, title: 'Track 2', artist: 'Artist B' } as any;
    const track3 = { id: 3, title: 'Track 3', artist: 'Artist C' } as any;

    beforeEach(() => {
        vi.clearAllMocks();
        localStorage.clear();
        usePlayerStore.setState({
            currentTrack: null,
            isPlaying: false,
            queue: [],
            originalQueue: [],
            queueIndex: -1,
            volume: 1,
            progress: 0,
            duration: 0,
            currentTime: 0,
            isShuffled: false,
            repeatMode: 'none',
            isRadioMode: false,
            isQueueOpen: false,
            isLyricsOpen: false,
            isCanvasOpen: false,
            dominantColor: null,
        });
    });

    test('has correct initial default state', () => {
        const state = usePlayerStore.getState();
        expect(state.currentTrack).toBeNull();
        expect(state.isPlaying).toBe(false);
        expect(state.queue).toEqual([]);
        expect(state.queueIndex).toBe(-1);
    });

    test('playTrack sets queue, index, currentTrack, and starts playing', () => {
        const store = usePlayerStore.getState();
        store.playTrack(track2, [track1, track2, track3]);

        const state = usePlayerStore.getState();
        expect(state.queue).toEqual([track1, track2, track3]);
        expect(state.originalQueue).toEqual([track1, track2, track3]);
        expect(state.queueIndex).toBe(1);
        expect(state.currentTrack).toEqual(track2);
        expect(state.isPlaying).toBe(true);
        expect(API.recordPlay).toHaveBeenCalledWith(2);
    });

    test('playQueue starts playing first item by default', () => {
        const store = usePlayerStore.getState();
        store.playQueue([track1, track2]);

        const state = usePlayerStore.getState();
        expect(state.queue).toEqual([track1, track2]);
        expect(state.queueIndex).toBe(0);
        expect(state.currentTrack).toEqual(track1);
        expect(state.isPlaying).toBe(true);
        expect(API.recordPlay).toHaveBeenCalledWith(1);
    });

    test('togglePlay switches isPlaying state', () => {
        const store = usePlayerStore.getState();
        expect(store.isPlaying).toBe(false);

        store.togglePlay();
        expect(usePlayerStore.getState().isPlaying).toBe(true);

        store.togglePlay();
        expect(usePlayerStore.getState().isPlaying).toBe(false);
    });

    test('setIsPlaying sets isPlaying strictly', () => {
        const store = usePlayerStore.getState();
        store.setIsPlaying(true);
        expect(usePlayerStore.getState().isPlaying).toBe(true);
    });

    test('next advances queue index', () => {
        usePlayerStore.setState({
            queue: [track1, track2, track3],
            queueIndex: 0,
            currentTrack: track1,
            isPlaying: true,
        });

        const store = usePlayerStore.getState();
        store.next();

        const state = usePlayerStore.getState();
        expect(state.queueIndex).toBe(1);
        expect(state.currentTrack).toEqual(track2);
        expect(state.isPlaying).toBe(true);
        expect(API.recordPlay).toHaveBeenCalledWith(2);
    });

    test('next loops back to beginning if repeatMode is all', () => {
        usePlayerStore.setState({
            queue: [track1, track2, track3],
            queueIndex: 2,
            currentTrack: track3,
            isPlaying: true,
            repeatMode: 'all',
        });

        const store = usePlayerStore.getState();
        store.next();

        const state = usePlayerStore.getState();
        expect(state.queueIndex).toBe(0);
        expect(state.currentTrack).toEqual(track1);
        expect(state.isPlaying).toBe(true);
        expect(API.recordPlay).toHaveBeenCalledWith(1);
    });

    test('next stops playing at end of queue when repeatMode is none', () => {
        usePlayerStore.setState({
            queue: [track1, track2],
            queueIndex: 1,
            currentTrack: track2,
            isPlaying: true,
            repeatMode: 'none',
        });

        const store = usePlayerStore.getState();
        store.next();

        const state = usePlayerStore.getState();
        expect(state.isPlaying).toBe(false);
        expect(state.progress).toBe(0);
        expect(state.currentTime).toBe(0);
    });

    test('next fetches and plays random track in radio mode at end of queue', async () => {
        usePlayerStore.setState({
            queue: [track1],
            queueIndex: 0,
            currentTrack: track1,
            isPlaying: true,
            isRadioMode: true,
        });

        vi.mocked(API.getRandomTracks).mockResolvedValue([track2]);

        const store = usePlayerStore.getState();
        store.next();

        // Wait for radio API call to resolve
        await new Promise((resolve) => setTimeout(resolve, 0));

        const state = usePlayerStore.getState();
        expect(state.queue).toEqual([track1, track2]);
        expect(state.queueIndex).toBe(1);
        expect(state.currentTrack).toEqual(track2);
        expect(state.isPlaying).toBe(true);
        expect(API.recordPlay).toHaveBeenCalledWith(2);
    });

    test('prev resets currentTime if track has been playing for >3s', () => {
        usePlayerStore.setState({
            queue: [track1, track2],
            queueIndex: 1,
            currentTrack: track2,
            currentTime: 5,
        });

        const store = usePlayerStore.getState();
        store.prev();

        const state = usePlayerStore.getState();
        expect(state.queueIndex).toBe(1); // remains on track2
        expect(state.currentTime).toBe(0); // resets progress
    });

    test('prev goes to previous track in queue if playing <3s', () => {
        usePlayerStore.setState({
            queue: [track1, track2],
            queueIndex: 1,
            currentTrack: track2,
            currentTime: 2,
        });

        const store = usePlayerStore.getState();
        store.prev();

        const state = usePlayerStore.getState();
        expect(state.queueIndex).toBe(0);
        expect(state.currentTrack).toEqual(track1);
        expect(state.isPlaying).toBe(true);
        expect(API.recordPlay).toHaveBeenCalledWith(1);
    });

    test('setVolume updates volume and writes to localStorage', () => {
        const store = usePlayerStore.getState();
        store.setVolume(0.75);

        expect(usePlayerStore.getState().volume).toBe(0.75);
        expect(localStorage.getItem('tunecamp_volume')).toBe('0.75');
    });

    test('setProgress sets currentTime, duration, and computes progress percentage', () => {
        const store = usePlayerStore.getState();
        store.setProgress(40, 100);

        const state = usePlayerStore.getState();
        expect(state.currentTime).toBe(40);
        expect(state.duration).toBe(100);
        expect(state.progress).toBe(40);
    });

    test('addToQueue adds track to queue', () => {
        usePlayerStore.setState({
            queue: [track1],
            originalQueue: [track1],
        });

        const store = usePlayerStore.getState();
        store.addToQueue(track2);

        const state = usePlayerStore.getState();
        expect(state.queue).toEqual([track1, track2]);
    });

    test('removeFromQueue correctly updates queue and index', () => {
        usePlayerStore.setState({
            queue: [track1, track2, track3],
            originalQueue: [track1, track2, track3],
            queueIndex: 2,
            currentTrack: track3,
        });

        const store = usePlayerStore.getState();
        store.removeFromQueue(0); // remove track1

        const state = usePlayerStore.getState();
        expect(state.queue).toEqual([track2, track3]);
        expect(state.queueIndex).toBe(1); // shifted left
    });

    test('toggleShuffle shuffles queue while keeping current track as first', () => {
        usePlayerStore.setState({
            queue: [track1, track2, track3],
            originalQueue: [track1, track2, track3],
            queueIndex: 1,
            currentTrack: track2,
        });

        const store = usePlayerStore.getState();
        store.toggleShuffle();

        const state = usePlayerStore.getState();
        expect(state.isShuffled).toBe(true);
        expect(state.queueIndex).toBe(0);
        expect(state.queue[0]).toEqual(track2); // current track remains first
        expect(state.queue).toHaveLength(3);
    });

    test('toggleShuffle restores original queue on second toggle', () => {
        usePlayerStore.setState({
            queue: [track2, track3, track1],
            originalQueue: [track1, track2, track3],
            queueIndex: 0,
            currentTrack: track2,
            isShuffled: true,
        });

        const store = usePlayerStore.getState();
        store.toggleShuffle();

        const state = usePlayerStore.getState();
        expect(state.isShuffled).toBe(false);
        expect(state.queue).toEqual([track1, track2, track3]);
        expect(state.queueIndex).toBe(1); // restored to original index
    });

    test('toggleRepeat cycles through repeat modes', () => {
        const store = usePlayerStore.getState();
        expect(store.repeatMode).toBe('none');

        store.toggleRepeat();
        expect(usePlayerStore.getState().repeatMode).toBe('all');

        store.toggleRepeat();
        expect(usePlayerStore.getState().repeatMode).toBe('one');

        store.toggleRepeat();
        expect(usePlayerStore.getState().repeatMode).toBe('none');
    });

    test('toggleRadio fetches random track if radio enabled and queue is empty', async () => {
        vi.mocked(API.getRandomTracks).mockResolvedValue([track1]);

        const store = usePlayerStore.getState();
        await store.toggleRadio();

        expect(usePlayerStore.getState().isRadioMode).toBe(true);
        // Wait for radio API call to resolve
        await new Promise((resolve) => setTimeout(resolve, 0));

        const state = usePlayerStore.getState();
        expect(state.queue).toEqual([track1]);
        expect(state.queueIndex).toBe(0);
        expect(state.currentTrack).toEqual(track1);
        expect(state.isPlaying).toBe(true);
    });

    test('toggles other UI states properly', () => {
        const store = usePlayerStore.getState();
        expect(store.isQueueOpen).toBe(false);

        store.toggleQueue();
        expect(usePlayerStore.getState().isQueueOpen).toBe(true);
        expect(usePlayerStore.getState().isLyricsOpen).toBe(false);

        store.toggleLyrics();
        expect(usePlayerStore.getState().isQueueOpen).toBe(false);
        expect(usePlayerStore.getState().isLyricsOpen).toBe(true);

        store.setDominantColor('#aabbcc');
        expect(usePlayerStore.getState().dominantColor).toBe('#aabbcc');
    });

    test('persists at most 100 compact tracks around queueIndex and omits ephemeral fields', () => {
        const bigQueue = Array.from({ length: 250 }, (_, i) => ({
            id: i + 1,
            title: `Track ${i + 1}`,
            artistName: `Artist ${i + 1}`,
            waveform: [0.1, 0.2, 0.3],
            lyrics: 'very long lyrics',
            description: 'long description',
        })) as any[];

        const store = usePlayerStore.getState();
        store.playTrack(bigQueue[120], bigQueue);

        expect(usePlayerStore.getState().queue).toHaveLength(250);
        expect(usePlayerStore.getState().queueIndex).toBe(120);

        const raw = localStorage.getItem('tunecamp-player-store');
        expect(raw).not.toBeNull();
        const persisted = JSON.parse(raw!).state;

        expect(persisted.queue).toHaveLength(100);
        expect(persisted.queue[0].id).toBe(101);
        expect(persisted.queueIndex).toBe(20);
        expect(persisted.queue[persisted.queueIndex].id).toBe(121);
        expect(persisted.currentTrack.id).toBe(121);
        expect(persisted.currentTrack).not.toHaveProperty('waveform');
        expect(persisted.currentTrack).not.toHaveProperty('lyrics');
        expect(persisted.currentTrack).not.toHaveProperty('description');
        expect(persisted.queue[0]).not.toHaveProperty('waveform');
        expect(persisted.queue[0]).not.toHaveProperty('lyrics');
        expect(persisted.queue[0]).not.toHaveProperty('description');
        expect(persisted).not.toHaveProperty('originalQueue');
        expect(persisted).not.toHaveProperty('progress');
        expect(persisted).not.toHaveProperty('duration');
        expect(persisted).not.toHaveProperty('currentTime');
        expect(persisted).not.toHaveProperty('isPlaying');
    });

    test('skips redundant storage writes when setProgress or setIsPlaying changes ephemeral state', () => {
        const setItemMock = vi.mocked(localStorage.setItem);
        const store = usePlayerStore.getState();

        setItemMock.mockClear();
        store.playTrack(track1, [track1, track2]);
        expect(setItemMock).toHaveBeenCalled();

        setItemMock.mockClear();
        store.setProgress(12, 180);
        store.setProgress(24, 180);
        store.setIsPlaying(false);
        store.setIsPlaying(true);

        expect(setItemMock).not.toHaveBeenCalled();
    });

    test('handles QuotaExceededError gracefully with minimal fallback and without breaking playback', () => {
        const setItemMock = vi.mocked(localStorage.setItem);
        const origImpl = setItemMock.getMockImplementation()!;

        setItemMock.mockImplementation((key: string, value: string) => {
            if (key === 'tunecamp-player-store') {
                const parsed = JSON.parse(value);
                if (Array.isArray(parsed?.state?.queue) && parsed.state.queue.length > 1) {
                    throw new DOMException('Quota exceeded', 'QuotaExceededError');
                }
            }
            return origImpl(key, value);
        });

        try {
            const store = usePlayerStore.getState();
            expect(() => store.playTrack(track2, [track1, track2, track3])).not.toThrow();

            expect(usePlayerStore.getState().currentTrack).toEqual(track2);
            expect(usePlayerStore.getState().queue).toEqual([track1, track2, track3]);
            expect(API.recordPlay).toHaveBeenCalledWith(2);

            const persisted = JSON.parse(localStorage.getItem('tunecamp-player-store')!).state;
            expect(persisted.currentTrack.id).toBe(2);
            expect(persisted.queue).toHaveLength(1);
            expect(persisted.queue[0].id).toBe(2);
            expect(persisted.queueIndex).toBe(0);
        } finally {
            setItemMock.mockImplementation(origImpl);
        }

        setItemMock.mockImplementation(() => {
            throw new DOMException('Quota exceeded', 'QuotaExceededError');
        });
        try {
            const store = usePlayerStore.getState();
            expect(() => store.playTrack(track3, [track1, track2, track3])).not.toThrow();
            expect(() => store.setProgress(30, 180)).not.toThrow();
            expect(() => store.setVolume(0.5)).not.toThrow();
            expect(() => store.setCrossfade(4)).not.toThrow();

            expect(usePlayerStore.getState().currentTrack).toEqual(track3);
            expect(usePlayerStore.getState().volume).toBe(0.5);
            expect(usePlayerStore.getState().crossfadeSec).toBe(4);
            expect(API.recordPlay).toHaveBeenCalledWith(3);
        } finally {
            setItemMock.mockImplementation(origImpl);
        }
    });
});
