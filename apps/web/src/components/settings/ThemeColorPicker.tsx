import { useState } from "react";
import { themeColorToHex } from "../../themePalette";

export function ThemeColorValue({
  label,
  onChange,
  value,
}: {
  label: string;
  onChange: (value: string) => void;
  value: string;
}) {
  const hex = themeColorToHex(value)?.slice(0, 7) ?? "#000000";
  const [draft, setDraft] = useState(hex);
  const [previous, setPrevious] = useState(hex);
  if (previous !== hex) {
    setPrevious(hex);
    setDraft(hex);
  }
  return (
    <div className="settings-color">
      <input
        aria-label={label}
        className="settings-swatch"
        onChange={(event) => onChange(event.currentTarget.value)}
        type="color"
        value={hex}
      />
      <input
        aria-label={`${label} HEX`}
        autoCapitalize="characters"
        maxLength={7}
        className="settings-hex"
        onBlur={() => setDraft(hex)}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setDraft(next);
          if (/^#[0-9a-f]{6}$/i.test(next)) onChange(next);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
        spellCheck={false}
        value={draft.toUpperCase()}
      />
    </div>
  );
}
