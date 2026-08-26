/**
 * server/src/version.ts
 *
 * Server version reported to clients for the app↔server version handshake
 * (mobile-app-design §14.7). With all app-store users pointed at the centrally
 * hosted server, the app checks this against its minimum supported version on
 * connect, so a breaking protocol mismatch surfaces as a readable error
 * instead of a confusing join failure.
 */
import pkg from "../package.json";

// D47: prefer the build-time-injected release version over the pinned
// package.json version. server/package.json stays at 0.1.0 while release tags
// are at v0.4.0+, so without this the app↔server version handshake silently
// reports a stale version. The Dockerfile sets SERVER_VERSION from the VERSION
// build-arg (release.yml passes the computed release version); local/dev runs
// fall back to package.json.
export const SERVER_VERSION: string = process.env.SERVER_VERSION || pkg.version;
