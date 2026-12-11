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

Before the App Store launch on a cloud Kubernetes cluster (DigitalOcean DOKS, two nodes, is the plan).

- [ ] **Replace the retired ingress controller.** The operator defaults the Ingress to `className: nginx` and sets ingress-nginx-only annotations (`operator/internal/controller/networking.go`). The community ingress-nginx project was retired in March 2026 and gets no security fixes. Move to a maintained controller or the Gateway API, keeping the WebSocket timeouts and the per-pod `/ws/p/<n>` paths.
- [ ] **Tell old apps to update.** The app already refuses a server that is too old (`client/shared/version.ts`), but the server can't tell an old app build that it is too old. Old App Store builds stay installed for months, so add the reverse check and a "please update" screen.
- [ ] **Keep the two game servers on different nodes.** Server pod anti-affinity is only "preferred" (`operator/internal/controller/server.go`). After a node is replaced, both pods can land on one node and stay there, so a single node failure ends every game. Use a topology spread constraint (`maxSkew: 1` across nodes, `DoNotSchedule`) rather than required anti-affinity: required anti-affinity would stop you from running more server pods than nodes (for example 4 pods on 2 nodes), which is the cheapest way to add capacity.
- [ ] **Uptime alerts.** An external check on the server's `/health` that notifies on failure.
- [ ] **Put the domain behind Cloudflare (free plan).** DDoS protection, hides the cluster's address, basic rate-limit rules. WebSockets work through it. Pass the player's real address through (`CF-Connecting-IP` / `X-Forwarded-For`, trusting only Cloudflare's ranges at the ingress), or the per-address limit below sees every player as Cloudflare.
- [ ] **Limit room creation per address.** Nothing limits how many rooms one address can create today. Add a per-address rate limit on creating rooms (joining stays open).
- [ ] **Cap rooms per game server.** Add a maximum number of rooms per server pod. When a pod is full, new rooms get a friendly "servers are busy, try again shortly" instead of every game on it slowing down. Size it so one pod can carry all the rooms on its own, because a rollout or node drain moves every room to the other pod. Measured locally (2026-12-10): one server process tops out around 120 rooms of Don't Get Caught (6 players + TV each) on a fast laptop core; assume about half that on DigitalOcean's shared vCPUs, so start the cap around 40 and re-measure on the real nodes before launch.
- [ ] **Choose the speech provider and set its key.** Speech now runs in the game server (ADR-010). Create an Azure Speech resource (free F0: 0.5M characters/month, 20 requests/minute) or a Google Cloud Text-to-Speech API key (billing required; about 1M characters/month free for Neural2 voices; restrict the key to that API). Put the key in a Secret and set `spec.tts.engine`, `spec.tts.secretRef` (and `azure.region`); on Azure F0 also `requestsPerMinute: 18`. On Google, set `dailyCharLimit` and a budget alert. Add to the privacy policy that News Broadcast text goes to the provider. Listen to all eight voices once and swap any you dislike in `server/src/tts/voices.ts`.
- [ ] **(Optional) Drop SeaweedFS.** Speech no longer needs a bucket, so only Audio Overlay recordings use it, and that game works without one (inline audio). Either leave Audio Overlay's store off, or point `spec.objectStore.external` at Cloudflare R2 (region `auto`; free up to 10 GB). Either way there is no stateful pod or volume in the cluster. With R2, add a 1-day lifecycle rule on the clip prefixes.
