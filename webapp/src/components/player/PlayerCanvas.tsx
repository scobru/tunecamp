import { usePlayerStore } from "../../stores/usePlayerStore";
import { 
  X, 
  Play, 
  Pause, 
  SkipBack, 
  SkipForward,
  Shuffle,
  Repeat,
  ListMusic
} from "lucide-react";
import { Waveform } from "./Waveform";
import clsx from "clsx";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useTrackCover } from "../../hooks/useTrackCover";
import { formatDuration } from "../../utils/format";

export const PlayerCanvas = () => {
    const { 
        currentTrack, 
        isPlaying, 
        progress, 
        togglePlay, 
        next, 
        prev, 
        isCanvasOpen, 
        toggleCanvas,
        dominantColor,
        currentTime,
        duration,
        isShuffled,
        repeatMode,
        toggleShuffle,
        toggleRepeat,
        toggleQueue
    } = usePlayerStore();

    const [isMounted, setIsMounted] = useState(false);

    useEffect(() => {
        if (isCanvasOpen) {
            setIsMounted(true);
            document.body.style.overflow = 'hidden';
        } else {
            const timer = setTimeout(() => setIsMounted(false), 500);
            document.body.style.overflow = '';
            return () => clearTimeout(timer);
        }
    }, [isCanvasOpen]);

    const { coverUrl, onCoverError } = useTrackCover(currentTrack);

    const seek = (percent: number) =>
        window.dispatchEvent(new CustomEvent("player:seek", { detail: { percent } }));

    if (!isMounted || !currentTrack) return null;

    const albumTarget = currentTrack.albumId
        ? `/albums/${currentTrack.albumId}?track=${currentTrack.id}`
        : null;

    return (
        <div className={clsx(
            "fixed inset-0 z-[100] flex flex-col items-center justify-center transition-all duration-500 bg-black",
            isCanvasOpen ? "opacity-100 visible" : "opacity-0 invisible"
        )}>
            {/* Immersive Background */}
            <div className="absolute inset-0 overflow-hidden pointer-events-none">
                {coverUrl ? (
                    <div 
                        className="absolute inset-0 bg-cover bg-center scale-110 blur-[100px] opacity-40 transition-all duration-1000"
                        style={{ backgroundImage: `url(${coverUrl})` }}
                    />
                ) : (
                    <div className="absolute inset-0 bg-gradient-to-br from-primary/40 via-transparent to-accent/20" />
                )}
                <div 
                    className="absolute inset-0 transition-colors duration-1000"
                    style={{ backgroundColor: dominantColor ? `${dominantColor}20` : "transparent" }}
                />
                <div className="absolute inset-0 bg-gradient-to-t from-black via-transparent to-black/40" />
            </div>

            {/* Close Button */}
            <button 
                onClick={toggleCanvas}
                aria-label="Close full screen view"
                className="absolute top-4 right-4 md:top-8 md:right-8 btn btn-circle btn-ghost text-white/50 hover:text-white hover:bg-white/10 z-10"
            >
                <X size={24} />
            </button>

            {/* Main Content */}
            <div className="relative w-full max-w-4xl px-8 flex flex-col items-center gap-6 md:gap-8 z-10 animate-fade-in">
                {/* Cover Art */}
                {coverUrl && (
                    <div className="relative group flex-shrink-0">
                        <div
                            className="absolute -inset-4 bg-primary/20 blur-3xl rounded-full opacity-0 group-hover:opacity-100 transition-opacity duration-1000"
                            style={{ backgroundColor: dominantColor ? `${dominantColor}40` : undefined }}
                        />
                        <div className="relative aspect-square w-[min(70vw,40vh)] lg:w-64 rounded-3xl overflow-hidden shadow-[0_0_100px_rgba(0,0,0,0.5)] ring-1 ring-white/20 transition-transform duration-700 group-hover:scale-[1.02]">
                            <img
                                src={coverUrl}
                                alt={currentTrack.title}
                                onError={onCoverError}
                                className="w-full h-full object-cover"
                            />
                        </div>
                    </div>
                )}

                {/* Track Info. Without a cover the title takes its place. */}
                <div className="text-center space-y-2 max-w-full flex-shrink-0">
                    <h2 className={clsx(
                        "font-black tracking-tighter text-white leading-tight line-clamp-3 break-words",
                        coverUrl ? "text-2xl md:text-4xl" : "text-4xl md:text-7xl"
                    )}>
                        {albumTarget ? (
                            <Link to={albumTarget} onClick={toggleCanvas} className="hover:underline">{currentTrack.title}</Link>
                        ) : currentTrack.title}
                    </h2>
                    <p
                        className={clsx("font-bold truncate", coverUrl ? "text-base md:text-xl" : "text-xl md:text-2xl", dominantColor ? "opacity-60" : "text-white/60")}
                        style={{ color: dominantColor || undefined }}
                    >
                        {currentTrack.artistId ? (
                            <Link to={`/artists/${currentTrack.artistId}`} onClick={toggleCanvas} className="hover:underline">{currentTrack.artistName}</Link>
                        ) : currentTrack.artistName}
                    </p>
                </div>

                {/* Waveform, or a plain bar for tracks that have none (e.g. Google Drive) */}
                <div className="w-full flex-shrink-0">
                    {currentTrack.waveform ? (
                        <div
                            className="w-full h-28 md:h-36 cursor-pointer relative overflow-hidden"
                            role="slider"
                            aria-label="Seek"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={Math.round(progress)}
                            onClick={(e) => {
                                const rect = e.currentTarget.getBoundingClientRect();
                                if (rect.width > 0) seek((e.clientX - rect.left) / rect.width);
                            }}
                        >
                            <Waveform
                                data={currentTrack.waveform}
                                progress={progress / 100}
                                height={144}
                                colorPlayed={dominantColor || '#1db954'}
                                colorRemaining="rgba(255, 255, 255, 0.05)"
                            />
                        </div>
                    ) : (
                        <input
                            type="range"
                            aria-label="Seek"
                            className="range range-xs range-primary w-full"
                            min="0"
                            max="100"
                            step="0.1"
                            value={progress || 0}
                            onChange={(e) => seek(parseFloat(e.target.value) / 100)}
                        />
                    )}
                    <div className="flex justify-between mt-2 text-xs font-mono tabular-nums text-white/50">
                        <span>{formatDuration(currentTime)}</span>
                        <span>{formatDuration(duration)}</span>
                    </div>
                </div>

                {/* Controls */}
                <div className="flex items-center gap-4 sm:gap-8 md:gap-12 flex-shrink-0">
                    <button
                        onClick={toggleShuffle}
                        aria-label="Shuffle"
                        aria-pressed={isShuffled}
                        className={clsx("btn btn-ghost btn-circle hover:bg-white/10", isShuffled ? "text-primary" : "text-white/40 hover:text-white")}
                    >
                        <Shuffle size={20} />
                    </button>

                    <button 
                        onClick={prev}
                        aria-label="Previous track"
                        className="btn btn-ghost btn-circle btn-lg text-white/40 hover:text-white hover:bg-white/10 transition-all"
                    >
                        <SkipBack size={32} fill="currentColor" />
                    </button>

                    <button 
                        onClick={togglePlay}
                        aria-label={isPlaying ? "Pause" : "Play"}
                        className="btn btn-circle btn-primary btn-xl w-20 h-20 shadow-level-1 shadow-primary/20 hover:scale-110 active:scale-95 transition-all"
                    >
                        {isPlaying ? (
                            <Pause size={40} fill="currentColor" />
                        ) : (
                            <Play size={40} fill="currentColor" className="ml-2" />
                        )}
                    </button>

                    <button 
                        onClick={next}
                        aria-label="Next track"
                        className="btn btn-ghost btn-circle btn-lg text-white/40 hover:text-white hover:bg-white/10 transition-all"
                    >
                        <SkipForward size={32} fill="currentColor" />
                    </button>

                    <button
                        onClick={toggleRepeat}
                        aria-label={`Repeat: ${repeatMode}`}
                        className={clsx("btn btn-ghost btn-circle relative hover:bg-white/10", repeatMode !== "none" ? "text-primary" : "text-white/40 hover:text-white")}
                    >
                        <Repeat size={20} />
                        {repeatMode === "one" && <span className="absolute top-1 right-1 text-[10px] font-black">1</span>}
                    </button>
                </div>

                <button onClick={toggleQueue} className="btn btn-ghost btn-sm gap-2 text-white/60 hover:text-white hover:bg-white/10">
                    <ListMusic size={16} /> Queue
                </button>
            </div>

            {/* Bottom Bar Hints */}
            <div className="absolute bottom-12 hidden lg:flex items-center gap-8 text-xs font-black tracking-[0.3em] text-white/20">
                <span>Lossless Audio</span>
                <span className="w-1 h-1 rounded-full bg-white/20" />
                <span>Premium Quality</span>
                <span className="w-1 h-1 rounded-full bg-white/20" />
                <span>{currentTrack.year || new Date().getFullYear()}</span>
            </div>
        </div>
    );
};
