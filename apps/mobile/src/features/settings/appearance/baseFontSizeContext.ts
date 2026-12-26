import { createContext } from "react";

import { DEFAULT_BASE_FONT_SIZE } from "../../../lib/appearancePreferences";

/** Kept apart from the provider so light text wrappers don't import the theme runtime. */
export const BaseFontSizeContext = createContext<number>(DEFAULT_BASE_FONT_SIZE);
