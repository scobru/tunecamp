import { useEffect, useState } from "react";
import API from "../../services/api";

/** Mirrors the server: in automatic mode a genre needs this many public tracks. */
const AUTO_MIN_TRACKS = 3;

interface Props {
  /** JSON array of genre names. Empty = automatic. */
  value?: string;
  onChange: (value: string) => void;
}

export const GenreMixesField = ({ value, onChange }: Props) => {
  const [genres, setGenres] = useState<{ name: string; trackCount: number }[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    API.getPublicGenres().then(setGenres).catch(() => setFailed(true));
  }, []);

  const manual = !!value;
  const selected: string[] = value ? JSON.parse(value) : [];
  const isSelected = (name: string) => selected.some((g) => g.toLowerCase() === name.toLowerCase());
  const known = genres ?? [];
  // A chosen genre with no public tracks left stays listed, so it can be unchecked.
  const missing = selected.filter((s) => !known.some((g) => g.name.toLowerCase() === s.toLowerCase()));
  const options = [...known, ...missing.map((name) => ({ name, trackCount: 0 }))];

  const toggleManual = (on: boolean) =>
    onChange(on ? JSON.stringify(known.filter((g) => g.trackCount >= AUTO_MIN_TRACKS).map((g) => g.name)) : "");

  const toggleGenre = (name: string) =>
    onChange(JSON.stringify(isSelected(name)
      ? selected.filter((g) => g.toLowerCase() !== name.toLowerCase())
      : [...selected, name]));

  return (
    <div className="form-control bg-base-300/20 p-4 rounded-xl border border-base-content/5 mt-4">
      <label className="label cursor-pointer flex items-center justify-between gap-4 w-full p-0">
        <div className="flex-1 min-w-0 pr-2">
          <span className="label-text font-bold">Choose Genre Playlists</span>
          <p className="text-xs opacity-75 mt-0.5 whitespace-normal">
            Pick which genres become playlists. When off, every genre with at least {AUTO_MIN_TRACKS} public tracks gets one.
          </p>
        </div>
        <input
          type="checkbox"
          className="toggle toggle-primary toggle-md shrink-0"
          checked={manual}
          disabled={!genres}
          onChange={(e) => toggleManual(e.target.checked)}
        />
      </label>

      {failed && <p className="text-xs text-error mt-3">Could not load the genres. Reload the page to try again.</p>}

      {manual && genres && (
        <fieldset className="mt-4">
          <legend className="text-xs opacity-75 mb-2">{selected.length} of {options.length} genres selected</legend>
          {options.length === 0 ? (
            <p className="text-xs opacity-60">No genres in the public catalog yet.</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-4 max-h-72 overflow-y-auto">
              {options.map(({ name, trackCount }) => (
                <label key={name} className="flex items-center gap-3 py-2 cursor-pointer min-w-0">
                  <input
                    type="checkbox"
                    className="checkbox checkbox-sm checkbox-primary shrink-0"
                    checked={isSelected(name)}
                    onChange={() => toggleGenre(name)}
                  />
                  <span className="text-sm truncate" title={name}>{name}</span>
                  <span className="text-xs opacity-60 shrink-0">{trackCount}</span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
      )}
    </div>
  );
};
