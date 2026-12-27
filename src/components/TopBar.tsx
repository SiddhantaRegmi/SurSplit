import { Upload } from 'lucide-react';

interface TopBarProps {
  hasTrack: boolean;
  onGoHome: () => void;
  onOpenUpload: () => void;
}

export function TopBar({ hasTrack, onGoHome, onOpenUpload }: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#0E1013]/95 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-[1360px] items-center justify-between gap-8 px-5 sm:px-8">
        {/* Zone 1: Single text wordmark */}
        <button
          type="button"
          onClick={onGoHome}
          className="font-display text-lg font-bold tracking-tight text-[#F3F4F6] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E09F3E] rounded-sm"
        >
          SurSplit
        </button>

        {/* Zone 2: Minimal single-page section jumps when a song is loaded */}
        {hasTrack ? (
          <nav aria-label="Page sections" className="hidden sm:flex items-center gap-7 text-sm font-medium text-[#9AA1AE]">
            <a href="#mixer" className="hover:text-[#F3F4F6] transition-colors whitespace-nowrap shrink-0">
              Mixer
            </a>
            <a href="#lyrics" className="hover:text-[#F3F4F6] transition-colors whitespace-nowrap shrink-0">
              Lyrics
            </a>
            <a href="#chords" className="hover:text-[#F3F4F6] transition-colors whitespace-nowrap shrink-0">
              Chords
            </a>
          </nav>
        ) : (
          <div />
        )}

        {/* Zone 3: 1 primary action */}
        <button
          type="button"
          onClick={onOpenUpload}
          className="inline-flex h-9 items-center gap-2 rounded-md bg-[#E09F3E] px-4 text-xs font-semibold text-[#0E1013] whitespace-nowrap shrink-0 transition-colors hover:bg-[#EBB055] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#F3F4F6]"
        >
          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Upload Song</span>
        </button>
      </div>
    </header>
  );
}
