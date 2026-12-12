I did a full play through and found a bunch of bugs. I need you to go through and fix all of them and summarize what was done.

## System

- When the player icon gets more complex (more drawings), it does not save it. This goes for both the player icon in the lobby and for the games that have a common implementation for drawing characters
- Players give consent for audio and motion when joining a lobby, but it seems that it is forgotten sometimes as I'll start playing a game and then be prompted for consent again
- Color schemes are perfect for dark mode across the system, but for light mode there are lots of issues. Often in the instructions pages and in the actual games themselves
- Sometimes players will tie, but there will still be a first and second place trophy awarded, fix that so that in the event of ties they get the same positioning
- The platform sometimes allows for up to 20 players in a lobby. I need you to ensure that on the TV that everywhere there is a list of players that it is all visible on the screen without scrolling or zooming in. Figure out a consistent safe mechanism
- THe button to leave the room is good, the only issue is that the arrow part is too low, it needs to be centered

## Color match

- currently the game uses red, yellow, blue, white and black color bars. The problem I encountered was that a more neon green color was not achievable. I need you to review and identify why all colors cannot be achieved and determine a path forward that enables matching all colors. 

## Wanted ad

- The room code cannot be seen with the dark background, adjust the color of the text for this on the tv
- The countdown timer text color is dark on dark on the TV, this needs to be fixed throughout the game
- The highlight of the players names is dark on the dark background and cannot be seen on the TV, fix that so its a proper color that can be seen. This is specifically for light mode the issue is happening, dark mode is fine. Because the background of the game is dark, the game default just needs to be dark mode for the TV
- Increase the view time of each poster by 5 seconds
- When players go to vote, the entire card is shown which is good, but players cannot scroll properly as they have to use the tiny side to scroll. Fix it so that players can scroll from anywhere on the screen. Additionally, I can tell that the cards are not centered, they are to the left side preffered, fix that
- Make the icon portion of the drawing a bit smaller on the phones, it does not fit properly within the game card on mobile devices. There is a small box behind the circle for the player drawing, that does not need to be there
- WHen players are voting, the cards are displayed on the tv all at the same time, dont do this as they cannot all fit on the display when theres lots of players

## Audio Overlay

- There is game music but it only plays during the instructions phase but not during the the part where players are actually selecting gifs. I still want it to stop once it reaches the part where players record, but up until that I want it to be playing music
- This is one of the games where consent to use the microphone is asked again even though it was already granted
- Sometimes when players make submissions they do not register properly for the recordings. Fix any issue with this so that the game state is updated correctly

## News broadcast

- The music plays during the instructions phase but stops right after. I want the music to play right up until the news broadcasts actually start for the presentations phase
- The vote winners at the end only show on the phone and not on the TV. I want the winners to show on both the phone and the TV, but I want the TV to have a good fun presentation of the winners
- When searching for a gif, the search button seems to be not properly aligned and is off the side of the screen on mobile devices
- Increase the gif search part to 2 minutes
- Increase the logo design portion to 2 minutes
- When the gif results appear it is pretty slow as I think its trying to fetch too many results. It also is showing the title of the gifs
- In light mode there is a lot of white writing that is hard to see, fix that
- When submitting a headline, there is an option to `update headline` I don't want that, I want the submission to be final
- Players create a news company logo but it does not appear in the presentation stage. Update it so that there is some inclusion of the logo that they just made

## Medical story

- There are issues with light mode in this game, fix the light mode text color on background color so that it is visible. Dark mode is good as it is
- Music doesnt carry into the next round sometimes, ensure that subsequent rounds play music
- The left sidebar is down and to the right of the room code. Make it so that it is left aligned and goes all the way up. If the room code needs to be different colors for the background then change it so that it works properly

## S-tier

- When in light mode there is a lot of dark on dark text during the reveal and throughout the game, fix the color issues for light mode. Dark mode is fine.


# Round 2

## System

Review the colors for the instructions part across all games, light mode has light text on light backgrounds for all games. Also within the games it needs to be corrected. I can see that a fake fix was implemented by putting a dark block in the background, this did not help at all


## Wanted ad

- On the TV when in light mode, the players name above the text for `Sketching outlaw` is too dark to see, make it the same color as the countdown. Also the room code text is purple, make it the same color as the countdown
- The wanted posters on the mobile device are good, but the icon drawing circle is too large on mobile devices, that needs to be size reduced

## Audio overlay

- The game has some serious issues now
- The music is good for the background, but now it plays over the part where players are recording their audio. It needs to stop once the phase is done for selecting gifs
- When players record their audio and then stop, it auto-submits after just a few short seconds, I don't want it to auto submit like that, the players should be allowed to re-record or to submit

## Medical story

- The left sidebar is still not fully against the side wall. It also does not go all the way to the top. Make sure that the text on the sidebar is moved down a bit so there is space for the room code
- Light mode is still a problem on both the TV and the phones. Fix it so that the light mode colors are better

## News broadcast

- The light mode colors for text are completely wrong, and really just kind of overlay dark mode onto the game. Fix it so that this doesnt have the same issue. I want it to be light mode with proper colored text. Importantly, the text boxes are dark on dark and that needs to be fixed
- When selecting a gif, I want there to be a button to actually submit, right now when a player taps on a gif it auto submits, I want them to be able to tap on one to select it then click submit
- The music needs to stop during the actual broadacsts, right now it just keeps playing through it all
- I cannot emphasize enough how broken the light mode is on this game

## s-tier

- the light mode just has a dark background block behind it. I want that gone and I want the system to actually just display proper light mode text colors
# Production launch

Before the App Store launch on a cloud Kubernetes cluster (DigitalOcean DOKS, two nodes, is the plan). The steps only you can do are written out in `docs/launch-runbook.md`; the open boxes below are those.

## Done in code

- [x] **Replace the retired ingress controller.** The operator now has `spec.networking.mode`: `tunnel` (Cloudflare Tunnel: the operator runs cloudflared and writes its routing, including the per-pod `/ws/p/<n>` paths; no load balancer, ingress controller or cert-manager), `gateway` (Gateway API HTTPRoutes on a Gateway you run, WebSocket timeouts off), and the old nginx `ingress` kept as deprecated. Cookie affinity is no longer needed: clients reach a room's pod through its own address (ADR-009).
- [x] **Tell old apps to update.** The app sends its version on every create, join and reconnect; the server refuses builds below `spec.server.clientUpdate.minVersion` (code 4013), and the app shows "Please update Gamma" with a store button (`appStoreUrl` / `playStoreUrl`). Builds that send no version are let in. Raise the minimum only once the new build is live in both stores (`docs/developers/releasing.md`).
- [x] **Keep the two game servers on different nodes.** Topology spread on the node (`maxSkew: 1`, `DoNotSchedule`) for server pods and cloudflared; more pods than nodes still schedules.
- [x] **Pass the player's real address through.** `CLIENT_IP_HEADER` / `TRUSTED_PROXY_CIDRS`, set by the operator per mode (CF-Connecting-IP in tunnel mode).
- [x] **Limit room creation per address.** `spec.server.roomCreateLimit` (production example: 10 rooms per 10 minutes, counted across pods in Redis; code 4014 "You've started a lot of rooms"). Joining is never limited.
- [x] **Cap rooms per game server.** `spec.server.maxRoomsPerPod` (production example: 40). Full pods are skipped; when all are full, new rooms get "Servers are busy" (code 4015). Joins, reconnects and room hand-offs are never refused.
- [x] **Drop SeaweedFS.** The production example points the object store at Cloudflare R2 (or leave it out: Audio Overlay then sends audio inline and speech is made just in time), so no stateful object-store pod or volume runs in the cluster.
- [x] **Uptime check you can run by hand.** `node scripts/uptime-check.mjs https://<host>` loads the web app and creates a room as a player would. The alerts themselves come from an external monitor (below).
- [x] **Privacy policy page.** `client/app/public/privacy.html`, published at `/privacy.html` for the store listings.

## Your steps (see `docs/launch-runbook.md`)

- [ ] **Cluster, Cloudflare and the tunnel.** Create the DOKS cluster, put the domain on Cloudflare (free plan), `cloudflared tunnel create` + `route dns`, the tunnel Secret, Always Use HTTPS, and the one free rate-limiting rule on `/ws/matchmake/` (`docs/deployment-architecture.md`, "Going live on DigitalOcean with Cloudflare").
- [ ] **Choose the speech provider and set its key.** Azure F0 (free) or Google; the key in the `gamma-tts` Secret; `requestsPerMinute: 18` on F0, a budget alert on Google. Listen to the eight voices with `npm run tts:audition --workspace=server` and swap any in `server/src/tts/voices.ts`.
- [ ] **(Optional) R2 buckets.** Create `gamma-tts-clips` and `gamma-audio-overlay-clips`, an object read/write token, and a 1-day lifecycle rule on each.
- [ ] **Uptime alerts.** A DigitalOcean Uptime check (one is free) on `https://<host>/ws/health` with an email alert.
- [ ] **Privacy policy contact.** Replace "[add a contact email]" in `privacy.html`, check the "Children" paragraph, then use `https://<host>/privacy.html` in App Store Connect and Google Play.
- [ ] **Measure the room cap on the real nodes.** Load-test one server pod and set `maxRoomsPerPod` to about 70% of the rooms it carries at one core (40 is the starting guess).
- [ ] **Store links and app links.** Once the app is listed, set `clientUpdate.appStoreUrl` and `playStoreUrl`. As soon as the store records exist, set `client.appLinks` (Play signing fingerprint, `<Team ID>.com.gamma.party`) so the TV's QR code opens the app.
