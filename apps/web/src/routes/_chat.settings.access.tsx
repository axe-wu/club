import { createFileRoute } from "@tanstack/react-router";

// Removed in Club 3.0; the settings route redirects old links to /settings/connections.
export const Route = createFileRoute("/_chat/settings/access")({});
