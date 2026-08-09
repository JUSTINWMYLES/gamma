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

export const SERVER_VERSION: string = pkg.version;
