import { ClubLoginInput, DesktopClubAuthSessionSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopClubAuth from "../../app/DesktopClubAuth.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

export const getClubAuthSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CLUB_AUTH_SESSION_CHANNEL,
  payload: Schema.Void,
  result: DesktopClubAuthSessionSchema,
  handler: () => Effect.flatMap(DesktopClubAuth.DesktopClubAuth, (auth) => auth.getSession),
});

export const beginClubLogin = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.BEGIN_CLUB_LOGIN_CHANNEL,
  payload: ClubLoginInput,
  result: DesktopClubAuthSessionSchema,
  handler: (input) =>
    Effect.flatMap(DesktopClubAuth.DesktopClubAuth, (auth) => auth.beginLogin(input)),
});

export const logoutClub = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOGOUT_CLUB_CHANNEL,
  payload: Schema.Void,
  result: DesktopClubAuthSessionSchema,
  handler: () => Effect.flatMap(DesktopClubAuth.DesktopClubAuth, (auth) => auth.logout),
});
