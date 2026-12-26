import Constants from "expo-constants";

export type ClubHubEnvironment = "production" | "uat";

// One build has one optional service. The local workspace never reads a server's routes.
const hubUrl = String(Constants.expoConfig?.extra?.clubHubUrl ?? "");
export const clubStorageScope = String(Constants.expoConfig?.extra?.clubStorageScope ?? "local");
const snapshot = { environment: "production" as ClubHubEnvironment, hubUrl, isUat: false };
export const getActiveClubHubUrl = () => hubUrl;
export const getActiveClubHubEnvironment = () => snapshot.environment;
export const getClubHubEnvironment = () => snapshot;
export const clubHubUrlForEnvironment = (_environment: ClubHubEnvironment) => hubUrl;
export const ensureClubHubEnvironmentLoaded = async () => snapshot.environment;
export const isClubHubEnvironmentLoaded = () => true;
