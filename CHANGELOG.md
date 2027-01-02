# Changelog

## [1.5.1](https://github.com/JUSTINWMYLES/gamma/compare/v1.5.0...v1.5.1) (2027-01-02)


### Bug Fixes

* **deps:** update ws and transitive deps to resolve Trivy CVE findings ([37b835d](https://github.com/JUSTINWMYLES/gamma/commit/37b835d1411b66e1cc47eae34c7e7d93c3797a79))
* wire Turnstile guard, preserve relaxedTimers on handoff, and fix deploy templates ([c2d0137](https://github.com/JUSTINWMYLES/gamma/commit/c2d013744fd173abce499cf5897f0bc6d15ef0d8))

## [1.5.0](https://github.com/JUSTINWMYLES/gamma/compare/v1.4.0...v1.5.0) (2026-12-30)


### Features

* lengthen timers and instructions, trim copy, and add TV-only phone views ([2857ee5](https://github.com/JUSTINWMYLES/gamma/commit/2857ee58ac5688b2116cce405c7ffa47068ec9c0))


### Bug Fixes

* fix Audio Overlay GIF clipping and Street Match 2D map loading ([0b5cd3a](https://github.com/JUSTINWMYLES/gamma/commit/0b5cd3ab8298b4e342e63e220cf0b3afb6290bb5))

## [1.4.0](https://github.com/JUSTINWMYLES/gamma/compare/v1.3.0...v1.4.0) (2026-12-29)


### Features

* add Web Audio sound effects across all games and TV music for Word Build ([e399206](https://github.com/JUSTINWMYLES/gamma/commit/e39920631274bb9882373bed53e880b554d94c35))

## [1.3.0](https://github.com/JUSTINWMYLES/gamma/compare/v1.2.0...v1.3.0) (2026-12-29)


### Features

* polish UI, lobby setup, Hot Dog Shop orders, mic handling, and edge-swipe guard ([8f4fdf0](https://github.com/JUSTINWMYLES/gamma/commit/8f4fdf097a8dea0c11cbb685b6c7887664926728))

## [1.2.0](https://github.com/JUSTINWMYLES/gamma/compare/v1.1.2...v1.2.0) (2026-12-29)


### Features

* **games:** add Dream Pitch (registry-47-dream-pitch) ([bf115a8](https://github.com/JUSTINWMYLES/gamma/commit/bf115a86a84f3e4783299da1991feeed60396f9a))


### Bug Fixes

* **client:** remove unused stepInfo variable in DreamPitchTV ([96fd509](https://github.com/JUSTINWMYLES/gamma/commit/96fd509712080f59c8da446941f830801ca2ec6e))

## [1.1.2](https://github.com/JUSTINWMYLES/gamma/compare/v1.1.1...v1.1.2) (2026-12-29)


### Bug Fixes

* **client:** recover from stale-deploy and cached game chunk load failures ([d23a1ba](https://github.com/JUSTINWMYLES/gamma/commit/d23a1ba80e5e14b6a446b10a56cca6c85bbb26ed))

## [1.1.1](https://github.com/JUSTINWMYLES/gamma/compare/v1.1.0...v1.1.1) (2026-12-28)


### Bug Fixes

* **client:** fix landing centering, 720p guides, and status panel overflow ([96f7a8b](https://github.com/JUSTINWMYLES/gamma/commit/96f7a8ba55cbc5db23b773be4e8dfe78e614f159))
* **client:** make pre-room start screens fixed, no page scroll ([89ddaa8](https://github.com/JUSTINWMYLES/gamma/commit/89ddaa85eb2dae54b9c4a5a7ea1c3a407e834294))

## [1.1.0](https://github.com/JUSTINWMYLES/gamma/compare/v1.0.0...v1.1.0) (2026-12-26)


### Features

* **games:** add Street Match (registry-46-street-match) ([e30a8a4](https://github.com/JUSTINWMYLES/gamma/commit/e30a8a47986097696de5223583d5519020ad049a))
* **turnstile:** add optional Cloudflare Turnstile verification on room creation ([e58096c](https://github.com/JUSTINWMYLES/gamma/commit/e58096c41996d5300132da077bb4152e313fd01c))


### Bug Fixes

* **client:** resolve ESLint and Svelte a11y issues in Street Match ([3ccb33e](https://github.com/JUSTINWMYLES/gamma/commit/3ccb33ed461fccaf377b138e2cc2ded1b6858219))
* **e2e:** harden phone and TV lobby join in playthrough harness ([5a779ce](https://github.com/JUSTINWMYLES/gamma/commit/5a779ce6490a1533f5adff6847de4ff982558cce))
* **tests:** use PlayerState.id in street-match reconnect test ([32e46d0](https://github.com/JUSTINWMYLES/gamma/commit/32e46d0f3b32defad0d8918bb40a420a29a775dc))

## [1.0.0](https://github.com/JUSTINWMYLES/gamma/compare/v0.4.0...v1.0.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* **news-broadcast:** TTS_API_URL and the TTS API/worker images are gone. Set TTS_ENGINE plus AZURE_SPEECH_KEY/AZURE_SPEECH_REGION or GOOGLE_TTS_API_KEY on the game server instead.
* **operator:** spec.tts.enabled, spec.tts.api, spec.tts.worker, spec.tts.config and spec.tts.objectStore (the SeaweedFS settings) are removed. The SeaweedFS settings now live in spec.objectStore. The TTS status fields are replaced by objectStoreReady and objectStoreEndpoint. TTS API, worker and <name>-tts-object-store objects left by an older operator are not deleted automatically.

### Features

* a lot of changes ([fd29ea3](https://github.com/JUSTINWMYLES/gamma/commit/fd29ea3cd6dd0d627765f0ca96c462c9acd2a332))
* **audio-overlay:** reopen the mic after a resume and keep an unsent dub ([11cbddc](https://github.com/JUSTINWMYLES/gamma/commit/11cbddc086780641062bb191aecfd4b37cfe93e5))
* **client:** add a drafts helper that keeps unsent work across a reconnect ([232950c](https://github.com/JUSTINWMYLES/gamma/commit/232950c89668b27c06d50c1ef6a6fdd7d01ccfdd))
* **client:** installable app shell, zoom only locked in-game, steadier music ([71f8700](https://github.com/JUSTINWMYLES/gamma/commit/71f8700fdb905f197a08d198d0528536af8414bc))
* **client:** keep a Lowball offer and unsent message across a reconnect ([e1faceb](https://github.com/JUSTINWMYLES/gamma/commit/e1faceb02c6ce7b7f7c4f660e4c24a62620ca6a8))
* **client:** keep an unsent Wanted Ad outlaw and poster across a reconnect ([6e45d85](https://github.com/JUSTINWMYLES/gamma/commit/6e45d85d70a19bcecd766f255b38043294efb100))
* **client:** keep News Broadcast work the server has not seen across a reconnect ([7f22e65](https://github.com/JUSTINWMYLES/gamma/commit/7f22e655f87dd293b83c426ab62d1c16340e43f7))
* **client:** keep the Paint Match mix the server never got across a reconnect ([ea0d28f](https://github.com/JUSTINWMYLES/gamma/commit/ea0d28f1ebee169f6fe5ce26cf8347d023477795))
* **client:** keep unsent Medical Story text across a reconnect ([832d7b0](https://github.com/JUSTINWMYLES/gamma/commit/832d7b06623013734f033407cdef4084e6648ee0))
* **client:** keep unsent Tier Ranking text and tier picks across a reconnect ([d76b1b0](https://github.com/JUSTINWMYLES/gamma/commit/d76b1b00b99e09d3176f7bba63142a5ad903117d))
* **client:** re-arm the mic, audio and motion after the phone resumes ([8d523be](https://github.com/JUSTINWMYLES/gamma/commit/8d523be6f6f9547f64693da638b4a51712f760ac))
* **client:** resend a Bird Flight name word lost in a reconnect ([1c39570](https://github.com/JUSTINWMYLES/gamma/commit/1c3957016f68a23224f62052a15596197daa92fd))
* **client:** resilient connection lifecycle and refreshed app shell ([2e0b37a](https://github.com/JUSTINWMYLES/gamma/commit/2e0b37a1857c7a62b34085f13b27beb02c765942))
* **client:** say when the host role moves ([8d58369](https://github.com/JUSTINWMYLES/gamma/commit/8d583694039c483e2dbc2e4789139c696b926c7d))
* **client:** send the app version and ask outdated builds to update ([0586bf3](https://github.com/JUSTINWMYLES/gamma/commit/0586bf37e098c0f273656514a73befe1483a6106))
* heavy duty audit finding fixes ([8fe47f9](https://github.com/JUSTINWMYLES/gamma/commit/8fe47f95bcc88229d00e10a6bf2b170bc577d757))
* **hot-potato:** "Not me" undoes a pass the receiver never got (G07-1) ([165966a](https://github.com/JUSTINWMYLES/gamma/commit/165966a7d7a9bf9568ff6233e4ce2a5aaabdfeec))
* **k8s:** run the production example behind a Cloudflare Tunnel ([36113e0](https://github.com/JUSTINWMYLES/gamma/commit/36113e00b5f0e856d2b94c3c9f4b0961a9ad2f37))
* **mobile:** fix sticky hover on touch and manage the iOS keyboard ([9ae4819](https://github.com/JUSTINWMYLES/gamma/commit/9ae4819300a910f655882e9f3da611c985e1fffa))
* **mobile:** the TV's QR code can open the store apps ([d50d5c8](https://github.com/JUSTINWMYLES/gamma/commit/d50d5c8563ab9a443c3659831fde90b4a9382bd2))
* **news-broadcast:** script to hear every voice with your speech key ([cd04a1b](https://github.com/JUSTINWMYLES/gamma/commit/cd04a1bc6fd6596e3196eced891343f7d3983830))
* **news-broadcast:** synthesize speech in the game server ([fd7c9ae](https://github.com/JUSTINWMYLES/gamma/commit/fd7c9ae0522b236e6fa145fad5dda0a2eb8c93a2))
* **operator:** add tts.requestsPerMinute for rate-limited speech tiers ([9255be6](https://github.com/JUSTINWMYLES/gamma/commit/9255be66d7fad0f31152b8f95cfd13653bca5253))
* **operator:** Cloudflare Tunnel and Gateway API networking modes ([179190e](https://github.com/JUSTINWMYLES/gamma/commit/179190ea57d3b1e80df891c9e7227788ed0ef2c4))
* **operator:** run TTS in the game server, drop TTS API and worker ([a1efd4c](https://github.com/JUSTINWMYLES/gamma/commit/a1efd4c773f4bdb5b4d9c5292a5aac6ca03a35ff))
* party revamp — mobile app, refreshed UI, new card art and custom icons ([84df34a](https://github.com/JUSTINWMYLES/gamma/commit/84df34ada8e3564a5364e227d71009ac82ff4426))
* resend game input lost in a dead connection, once ([ffacc12](https://github.com/JUSTINWMYLES/gamma/commit/ffacc126ef9cf8eb5a3958f2d75b4e452125d6d1))
* **server:** a returning player keeps a bracket place not yet played ([9dd8ccf](https://github.com/JUSTINWMYLES/gamma/commit/9dd8ccf300fc2e735637e342f6cdfb2aedc62cc3))
* **server:** launch guards for the App Store release ([7c28adb](https://github.com/JUSTINWMYLES/gamma/commit/7c28adb4980525916ff4af1b5b3c79aaba669035))
* **server:** owner gets host back; parked players survive a room move ([18e3228](https://github.com/JUSTINWMYLES/gamma/commit/18e3228098b7c5aafb894a3aefc67bb7be0a7023))
* **ui:** countdown, results and instructions refresh ([1f6e2bf](https://github.com/JUSTINWMYLES/gamma/commit/1f6e2bfca9f5acfe4e7f4c1df7b9fd9b7e6e3379))
* **ui:** design-system foundation for the 2026 refresh ([6b70287](https://github.com/JUSTINWMYLES/gamma/commit/6b702874e8d5af90920cc5e0babdf986e588b931))
* **ui:** refreshed lobby, game cards and TV join screen ([f1c2d2e](https://github.com/JUSTINWMYLES/gamma/commit/f1c2d2efa5038fe80727ec6fcf6db97c3221d4f3))


### Bug Fixes

* **audio-overlay:** a finished dub survives a drop; a rejoining TV gets the audio ([4597bad](https://github.com/JUSTINWMYLES/gamma/commit/4597bad7670c96905b075e8a5d9ba957ce76e085))
* **audio-overlay:** the vote stops waiting for a voter quiet for 15 s ([fd89269](https://github.com/JUSTINWMYLES/gamma/commit/fd892696e0bdef3ab55617202975b529c9918b4f))
* **audio-overlay:** votes survive a refresh, quotas survive a reconnect, TV clip keeps playing ([ab8da33](https://github.com/JUSTINWMYLES/gamma/commit/ab8da33717e9c0fc14142451dea8b282e64396eb))
* **bird-flight:** a returning player flies their bird again from the next round ([1774fac](https://github.com/JUSTINWMYLES/gamma/commit/1774facacec77121b8578296ac004b8356a8ecbf))
* **camp-fire:** a dropped racer keeps their progress for the round ([db2e4f3](https://github.com/JUSTINWMYLES/gamma/commit/db2e4f3e48763e8af0e158fca8fd4da024bf2030))
* **camp-fire:** TV fires are sized to fit the screen, up to 16 players ([a4c956c](https://github.com/JUSTINWMYLES/gamma/commit/a4c956c359a7e12dbbcf6418cdc77b5d9b8098e5))
* **client:** a late input_ack still brings the numbering up to the server's ([259d1db](https://github.com/JUSTINWMYLES/gamma/commit/259d1dbc665df92bf7ecf9e1b40d7516c68bb577))
* **client:** after a page reload, number game input after the server's last ([b1800a2](https://github.com/JUSTINWMYLES/gamma/commit/b1800a2532f09995674d0ee827ac92755cea5845))
* **client:** bump nginx-unprivileged to 1.31-alpine-slim to fix nginx CVEs ([43cee37](https://github.com/JUSTINWMYLES/gamma/commit/43cee3789ac2202108f7698f025a627ec3fc4146))
* **client:** no host-change notice when the same host rejoins ([314bd31](https://github.com/JUSTINWMYLES/gamma/commit/314bd313f0b5a6d4115267e378070c6984fb3b85))
* **client:** notice dead connections and keep trying to get back in ([9fc3501](https://github.com/JUSTINWMYLES/gamma/commit/9fc350111503c5393aa6fdc7d33900a7e1674b75))
* **dont-get-caught:** a returning player keeps their map colour ([0865a57](https://github.com/JUSTINWMYLES/gamma/commit/0865a57f6d9e56f0c688d5ab9e6e196b39077ee8))
* **dont-get-caught:** bracket heats rank absent players last; bench non-heat players ([8ef26d4](https://github.com/JUSTINWMYLES/gamma/commit/8ef26d49e995f19c95bf09ccc1690e5cf3d64164))
* **e2e:** grant sensor permissions and harden enableMic in playthroughs ([3fe7e21](https://github.com/JUSTINWMYLES/gamma/commit/3fe7e21c61970b24ab007549937890396603c729))
* **e2e:** the playthrough suite follows E2E_CLIENT_PORT / E2E_SERVER_PORT ([316d6c3](https://github.com/JUSTINWMYLES/gamma/commit/316d6c3ebac0a9e76002881ec9b361f92d4930e8))
* **escape-maze:** 15 s before a quiet runner stops holding the race; keep a dropped escaper's escape ([17d4d18](https://github.com/JUSTINWMYLES/gamma/commit/17d4d1851de441a4367956daee5dac062b952f19))
* **games:** defer round-state sync until the new round is set up ([cce5811](https://github.com/JUSTINWMYLES/gamma/commit/cce5811af7c66228acba7770712cdf4786f030da))
* **games:** Lowball Marketplace, Audio Overlay, Word Build, Wanted Ad ([a3d8ce9](https://github.com/JUSTINWMYLES/gamma/commit/a3d8ce9cb69e305761974a719dec1833c5a7151e))
* **games:** Paint Match, Medical Story, Western Standoff, News Broadcast ([3bec94c](https://github.com/JUSTINWMYLES/gamma/commit/3bec94c43499bbf95cc1be85180f777f35c6c003))
* **games:** seeds differ per Play Again and for the practice round ([d0c9172](https://github.com/JUSTINWMYLES/gamma/commit/d0c9172dfb4e9a50f8124caea205d5a06511b75d))
* **games:** Tap Speed, Escape Maze, Sound Replication, Hot Potato, Grid Tap ([0d9c953](https://github.com/JUSTINWMYLES/gamma/commit/0d9c953f490c2bd3796db6b42b78498ae748b952))
* **games:** Tier Ranking, Don't Get Caught, Fire Match, Shave the Yak, Odd One Out ([5793ead](https://github.com/JUSTINWMYLES/gamma/commit/5793ead496c1a28e98ef57509b74f1519963d938))
* **games:** waits stop both timers when they finish early ([e3851fc](https://github.com/JUSTINWMYLES/gamma/commit/e3851fcbd040e746cafda4e2719199aafedb1877))
* **grid-tap:** a finished racer can't blank a rival's target; lanes survive a drop ([4870505](https://github.com/JUSTINWMYLES/gamma/commit/4870505cbe5746a73527c988ca832a31a7cf3c10))
* **grid-tap:** a returning player gets their phone back from the next round ([e891af7](https://github.com/JUSTINWMYLES/gamma/commit/e891af75ed7f9f98d442311c3d069edc6fb1aada))
* **hot-potato:** a holder who drops out after the boom keeps their name and the hit ([2e49401](https://github.com/JUSTINWMYLES/gamma/commit/2e49401236fd19220a1297fdc28ffb725d67638b))
* **hot-potato:** an inactive potato phone explodes; bank scores with awardPoints ([d0d93a2](https://github.com/JUSTINWMYLES/gamma/commit/d0d93a263c98ecf41784bee7fc8a99d05a027b27))
* **instructions:** pausing mid-slide-change no longer blanks the slideshow ([a109f7b](https://github.com/JUSTINWMYLES/gamma/commit/a109f7b9691d916095c7214fede7522bf4c34dea))
* **instructions:** slides fit a phone on its side ([b691052](https://github.com/JUSTINWMYLES/gamma/commit/b6910526e4c3673a42a5b0d2284e7bb1d55ef36f))
* **kind:** add JSDoc types and null checks to handoff-check.mjs ([5629ce6](https://github.com/JUSTINWMYLES/gamma/commit/5629ce65caf443ea3d3024f082a425f3f3ec587f))
* **lowball:** a dropped player's bid and message stay in the round ([89ca0ad](https://github.com/JUSTINWMYLES/gamma/commit/89ca0ad83012495a83c6181f9ff0dedfd11db73a))
* **lowball:** no duplicate listings when the catalogue runs out mid-pool ([eba0b95](https://github.com/JUSTINWMYLES/gamma/commit/eba0b953704746c1442eb91a3188b819fac0cfa8))
* **medical-story:** TV fits every phase, without developer notes ([f606333](https://github.com/JUSTINWMYLES/gamma/commit/f606333ab99664ffe4af2b534a05fd5a72d3f45d))
* **mobile:** iOS privacy text matches what the app does with recordings ([9b5754c](https://github.com/JUSTINWMYLES/gamma/commit/9b5754ceb63eb6f54e2b3ee6f5afc6985a01cbfc))
* name a dropped player in results; say "Everyone's in!" only when they are ([edff6c7](https://github.com/JUSTINWMYLES/gamma/commit/edff6c75af63b00da0d1ca6c3fb404724624beec))
* **news-broadcast:** drop the TV helper the results rewrite left unused ([18be28b](https://github.com/JUSTINWMYLES/gamma/commit/18be28b020ec01b52a789a2337c2f6f50295b477))
* **news-broadcast:** refreshed players still get votes; refusals answered; empty waits don't end a stage ([732ec28](https://github.com/JUSTINWMYLES/gamma/commit/732ec28d226e4d356583a4c9c3ddf5e01ce633cd))
* **news-broadcast:** TV fits twelve players from headlines to results ([cb19b10](https://github.com/JUSTINWMYLES/gamma/commit/cb19b10d3987dae4c0ccd4c891282d404662e986))
* **operator:** build the manager for the image's platform ([c616afa](https://github.com/JUSTINWMYLES/gamma/commit/c616afa2d0e09b9e4034d06caf47c459f0de29f2))
* **operator:** working Helm RBAC, safe rollouts, secret-aware reconciles ([c59a48b](https://github.com/JUSTINWMYLES/gamma/commit/c59a48b253489ca8b1b7b38d777840a51d4e28c2))
* **paint-match:** a canvas with no paint scores nothing ([c3c79dd](https://github.com/JUSTINWMYLES/gamma/commit/c3c79ddc14f770b0a439681b11f265bfc73dd8f7))
* **paint-match:** a locked-in colour survives its player dropping out ([cac9411](https://github.com/JUSTINWMYLES/gamma/commit/cac9411e869eac4cafd4aabde621bd4475e04c01))
* **paint-match:** submit total drops a player who leaves or is kicked ([a1f070d](https://github.com/JUSTINWMYLES/gamma/commit/a1f070d6137459071d84bb93671784f27885e9fd))
* **server:** a dropped player's slot is always freed once the grace is over ([b64774b](https://github.com/JUSTINWMYLES/gamma/commit/b64774b14668688657b99ba5c74b5ab6226b99d9))
* **server:** a new player slot has no input number to resume from ([c3085cd](https://github.com/JUSTINWMYLES/gamma/commit/c3085cdb5a6f2bab5f42611340eb927e19797955))
* **server:** a player back during their heat's reveal can play it ([3da29d1](https://github.com/JUSTINWMYLES/gamma/commit/3da29d1a376116d5b33100874f9fbab184b8a793))
* **server:** a rejoining TV gets the Audio Overlay dub backlog once ([2323fa4](https://github.com/JUSTINWMYLES/gamma/commit/2323fa49c25799afc4a9af468f17ae5a7938c85b))
* **server:** crash-proof rooms, owned reconnects, sane config and CORS ([6c2e8ca](https://github.com/JUSTINWMYLES/gamma/commit/6c2e8ca66098d1803e48aa3fde6fc3cb63cdf25a))
* **server:** handle absent and returning players in five games ([4c4af19](https://github.com/JUSTINWMYLES/gamma/commit/4c4af197a48238339b6fcdd98da091ba178753af))
* **server:** let dropped players back in mid-game and keep empty rooms alive ([3451522](https://github.com/JUSTINWMYLES/gamma/commit/345152230c7218e1cd63dc637293c7d435cb4225))
* **server:** park a dropped player after the game lets them go ([42b4644](https://github.com/JUSTINWMYLES/gamma/commit/42b46449d80df2027a5895460669de87d072b63f))
* **server:** points reach a player who dropped out twice ([09998b4](https://github.com/JUSTINWMYLES/gamma/commit/09998b4d6cae93c0e7f1b14beaebc884e266e8b2))
* **server:** see other pods' draining flag; test hand-off across two processes ([ef1be06](https://github.com/JUSTINWMYLES/gamma/commit/ef1be06593774f49612b50bdf232b33fb92dc7c1))
* **server:** tell the game about a returning player only mid-game ([08834c1](https://github.com/JUSTINWMYLES/gamma/commit/08834c1ab045b58152171221c9eed6cabd43bdab))
* **server:** warn on dev object-store creds, freeze shared tilemap; refresh AGENTS docs ([6fb7d00](https://github.com/JUSTINWMYLES/gamma/commit/6fb7d002b8c74705e761fc7fe4bf536840a73f30))
* **shave-the-yak:** a player keeps their colour for the whole game ([8b100a3](https://github.com/JUSTINWMYLES/gamma/commit/8b100a3d9721b101c3a1f617ecc0ebe63f5d5441))
* **sound-replication:** turns only for active players; a dropped player's take still scores ([3478ed6](https://github.com/JUSTINWMYLES/gamma/commit/3478ed600ac98a334be39a0ef55666a1d79f8721))
* **tap-speed:** a returning player plays the heat they still hold ([b1cf353](https://github.com/JUSTINWMYLES/gamma/commit/b1cf35364510fc4f084fe5495620d53fe2811df3))
* **tap-speed:** clear a match's end timer when it ends early ([f5ad0ad](https://github.com/JUSTINWMYLES/gamma/commit/f5ad0ad697f9c76ce191ca8560a82285d90ce687))
* **tier-ranking:** reconnect-safe expected lists, own practice seed, honest entry count ([06c4613](https://github.com/JUSTINWMYLES/gamma/commit/06c4613a7e42b29e114eca8006c152163082a702))
* **tier-ranking:** stop waiting for quiet players; keep a dropped player's rankings ([6216782](https://github.com/JUSTINWMYLES/gamma/commit/6216782559be2c9602de1406d8cfd9549f6f1670))
* **tts:** room-scoped dedup, lease-safe cleanup, hardened API ([2f24748](https://github.com/JUSTINWMYLES/gamma/commit/2f24748e7161f80256f2040bd3135bab3f7836e8))
* **tv:** Audio Overlay and Lowball results fit, without stale standings ([691f6da](https://github.com/JUSTINWMYLES/gamma/commit/691f6daa71fc5fdc9aca77dd82be2427509144a6))
* **tv:** bracket panel no longer covers the game; Dodge-Grab HUD fits ([b2171c0](https://github.com/JUSTINWMYLES/gamma/commit/b2171c071ab8e16bd3b8bc600ac9ae29889987dc))
* **tv:** bracket sidebar starts below the TV's floating buttons ([0e2acd1](https://github.com/JUSTINWMYLES/gamma/commit/0e2acd193607f089bb0c2e252c0aff53b8f1d122))
* **tv:** game-over screen fits one screen at any player count ([34bba78](https://github.com/JUSTINWMYLES/gamma/commit/34bba78f425d15651290f33e7334b89188b636b4))
* **tv:** six more games fit one screen with a full room ([1dd8eae](https://github.com/JUSTINWMYLES/gamma/commit/1dd8eaef98408982941d4e5e4ac1e4ae9fef0718))
* **tv:** small and 4:3 TVs — lobby, Paint Match and Lowball fit ([6596e8f](https://github.com/JUSTINWMYLES/gamma/commit/6596e8feb2659d677cbd44d7c8b69fbe62c3ad51))
* **ui:** game details sheet and dialogs render above the app chrome ([ec6bd0a](https://github.com/JUSTINWMYLES/gamma/commit/ec6bd0ae95ca37bf9baaf05548b1ad385b8c2742))
* **ui:** scrolled content passes under a solid strip on the phone ([e90cdd9](https://github.com/JUSTINWMYLES/gamma/commit/e90cdd99ec82e7e18d05189294e733e25a18dc92))
* **ui:** TV podium, TV chrome over gameplay, readable icon initials ([ff12064](https://github.com/JUSTINWMYLES/gamma/commit/ff12064f02cbcb3b25c7c060472acc50a4c85392))
* **wanted-ad:** poster portrait fits its frame on a phone ([cbd58ed](https://github.com/JUSTINWMYLES/gamma/commit/cbd58edad27e311758f91fc4e726552b4b2a4485))
* **wanted-ad:** TV fits twelve players and shows who has turned in ([9e179eb](https://github.com/JUSTINWMYLES/gamma/commit/9e179ebffdca8b7670142349159ce0f751a2b6f4))
* **western-standoff:** a returning player fights the duel they still hold ([f04ebea](https://github.com/JUSTINWMYLES/gamma/commit/f04ebeac48f2f956c6fab07c1e65abc13f86290a))
* **western-standoff:** TV fits the screen; no fake reaction time on a timeout ([d1f61d7](https://github.com/JUSTINWMYLES/gamma/commit/d1f61d7d24f06325f4c0791470e2b6b68f6f26e3))
* **word-build:** a returning player rejoins their team from the next round ([7d23261](https://github.com/JUSTINWMYLES/gamma/commit/7d2326121ac7d4a7457438aff4f71e747671d380))


### Performance

* **audio-overlay:** free GIF lists after selection; clear early-ended waits ([6b4d3d3](https://github.com/JUSTINWMYLES/gamma/commit/6b4d3d3f56dc78b8adf323cab3b049c024f3ee0a))
* **audio:** re-encode background music to 128 kbps (CLI-30) ([971a235](https://github.com/JUSTINWMYLES/gamma/commit/971a235b2b2923df75665664ed7afaff7a8120f6))
* **client:** lazy-load TV game screens; loading and error states ([acd893b](https://github.com/JUSTINWMYLES/gamma/commit/acd893b78c7c624bd9550b0d4ee4db72eac60a6c))
* **dont-get-caught:** guard pathfinding without per-call allocations ([6119d41](https://github.com/JUSTINWMYLES/gamma/commit/6119d4163a052961c0ee80dc684a6ef8a445a341))
* **escape-maze:** broadcast maze_timer only when the shown value changes ([65f2d80](https://github.com/JUSTINWMYLES/gamma/commit/65f2d80a81e3fc2d29dfb0782253a972b09c56c8))
* **lowball:** no room-wide re-broadcast on a re-pick; clear wait timers ([d93cc88](https://github.com/JUSTINWMYLES/gamma/commit/d93cc88c9c8d9962d04e2f4636b3df8bfe8cd496))
* **news-broadcast:** single-flight media search; skip unchanged counters ([6d0d17b](https://github.com/JUSTINWMYLES/gamma/commit/6d0d17b4b27486f28db25ea8c194f3cf20b8a342))
* **shave-the-yak:** bound swipe cost and skip unneeded board rebuilds ([6595089](https://github.com/JUSTINWMYLES/gamma/commit/65950896210db31b3f08c3e253b8d50fd58421b7))
* **sound-replication:** free recordings once the reveal has played them ([d875b56](https://github.com/JUSTINWMYLES/gamma/commit/d875b561c1d8f36a7ed23caf3f349d95b764e4f9))
* **western-standoff:** no room broadcast on a repeat calibration ([f87ceeb](https://github.com/JUSTINWMYLES/gamma/commit/f87ceeb2c5e83a956e108fa8225df4402c0af6c5))
