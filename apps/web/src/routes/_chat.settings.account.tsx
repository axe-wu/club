import { createFileRoute, redirect } from "@tanstack/react-router";

import { ClubAccountSettings } from "../components/settings/ClubAccountSettings";
import { isClubAccountEnabled } from "../env";

export const Route = createFileRoute("/_chat/settings/account")({
  beforeLoad: () => {
    if (!isClubAccountEnabled) throw redirect({ to: "/settings/general", replace: true });
  },
  component: ClubAccountSettings,
});
