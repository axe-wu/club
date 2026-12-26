import type { DesktopClubUser } from "@t3tools/contracts";
import { createContext } from "react";

export const ClubAccountContext = createContext<DesktopClubUser | null>(null);
