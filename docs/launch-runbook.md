# Launch runbook

The steps only a person can do (accounts, keys, DNS, store listings) before
the App Store / Google Play launch, in order. The code side of each item is
done.

## Pre-launch checklist

- [ ] **1. Cluster, Cloudflare and the tunnel.** Create the DOKS cluster, put the domain on Cloudflare (free plan), `cloudflared tunnel create` + `route dns`, the tunnel Secret, Always Use HTTPS, and the free rate-limiting rule on `/ws/matchmake/` ([`docs/deployment-architecture.md`](deployment-architecture.md#going-live-on-digitalocean-with-cloudflare)).
- [ ] **2. Choose the speech provider and set its key.** Azure F0 (free) or Google; the key in the `gamma-tts` Secret; `requestsPerMinute: 18` on F0, a budget alert on Google. Audition the eight voices with `npm run tts:audition --workspace=server` and swap any in `server/src/tts/voices.ts`.
- [ ] **3. (Optional) R2 buckets.** Create `gamma-tts-clips` and `gamma-audio-overlay-clips`, an object read/write token, and 1-day lifecycle rules.
- [ ] **4. Uptime alerts.** A DigitalOcean Uptime check (one is free) on `https://<host>/ws/health` with an email alert.
- [ ] **5. Privacy policy contact & store forms.** Replace `[add a contact email]` in `client/app/public/privacy.html`, check the "Children" paragraph, then use `https://<host>/privacy.html` in App Store Connect and Google Play.
- [ ] **6. Measure the room cap on the real nodes.** Load-test one server pod and set `maxRoomsPerPod` to about 70% of the rooms it carries at one core (40 is the starting guess).
- [ ] **7. Store links, app links, and mobile builds.** Once the store records exist, set `clientUpdate.appStoreUrl`/`playStoreUrl` and `client.appLinks`, and ship signed mobile builds via [`docs/mobile/README.md`](mobile/README.md) and [`docs/deploy-repo/README.md`](deploy-repo/README.md).

| Step | Where | Time |
|---|---|---|
| 1. Cluster, Cloudflare and the tunnel | [`docs/deployment-architecture.md`, "Going live on DigitalOcean with Cloudflare"](deployment-architecture.md#going-live-on-digitalocean-with-cloudflare) | ~1 h |
| 2. Speech provider and key | below | 20 min |
| 3. (Optional) Cloudflare R2 bucket | below | 10 min |
| 4. Uptime alerts | below | 10 min |
| 5. Privacy policy and store forms | below | 30 min |
| 6. Room cap check on the real nodes | below | 30 min |
| 7. Store links, app links, and mobile builds | below | 10 min |

## 2. Choose the speech provider and set its key

News Broadcast reads the players' lines aloud from the game server
(ADR-010). Pick one provider. With neither, the game still works, with
captions only.

### Azure AI Speech (recommended to start: free tier, no card charges)

1. In the Azure portal, create a **Speech** resource (Azure AI services →
   Speech service). Pricing tier **Free F0**: 0.5 million characters a month,
   20 requests a minute. Choose a region close to the cluster (e.g. `eastus`
   for DigitalOcean NYC, `westeurope` for AMS).
2. Copy **Key 1** and the **Region** from "Keys and Endpoint".
3. Create the Secret and set the instance:
   ```bash
   kubectl -n gamma create secret generic gamma-tts --from-literal=AZURE_SPEECH_KEY='<key 1>'
   ```
   ```yaml
   spec:
     tts:
       engine: azure
       azure: { region: eastus }
       secretRef: { name: gamma-tts }   # reads the AZURE_SPEECH_KEY entry
       requestsPerMinute: 18   # F0 allows 20; leave headroom
   ```
4. When F0 runs out, requests fail until the next month and the game falls
   back to captions. Upgrade to Standard S0 if that happens often.

### Google Cloud Text-to-Speech

1. Create (or pick) a Google Cloud project, **enable billing**, and enable the
   **Cloud Text-to-Speech API**. About 1 million characters a month of
   Neural2/WaveNet/Chirp 3 HD voices are free; beyond that you pay.
2. APIs & Services → Credentials → **Create API key**. Under "API
   restrictions" choose **Restrict key** → Cloud Text-to-Speech API only. No
   application restriction is needed: the key never leaves the server.
3. Billing → Budgets & alerts: a budget of e.g. $5 with email alerts at 50%
   and 100%.
4. ```bash
   kubectl -n gamma create secret generic gamma-tts --from-literal=GOOGLE_TTS_API_KEY='<api key>'
   ```
   ```yaml
   spec:
     tts:
       engine: google
       secretRef: { name: gamma-tts }   # reads the GOOGLE_TTS_API_KEY entry
       dailyCharLimit: 30000   # ≈ 0.9M a month per server pod; a cost backstop
   ```

### Check it, and listen to the voices

- After the rollout the server logs `[gamma] TTS: …` with the engine/store/limits,
  followed by an async key probe logging `[tts] <desc>: key accepted` or
  `[tts] <desc> switched off for 300s — key rejected at startup: …`.
- Hear all eight News Broadcast voices with your key (about 1,500 characters):
  ```bash
  TTS_ENGINE=azure AZURE_SPEECH_KEY='<key>' AZURE_SPEECH_REGION=eastus \
    npm run tts:audition --workspace=server -- ./voices
  # or: TTS_ENGINE=google GOOGLE_TTS_API_KEY='<key>' npm run tts:audition --workspace=server -- ./voices
  ```
  It writes `./voices/<preset>.mp3`. Swap any voice you dislike in
  `server/src/tts/voices.ts` (each preset has an Azure and a Google voice).

### Optional third-party game API keys

Pass optional game API keys to the server via `spec.server.secretEnvVars`
(games fall back to built-in stock clips/locations when unset):

- `KLIPY_API_KEY` — GIF search in Audio Overlay, News Broadcast, and Dream Pitch
- `MAPILLARY_TOKEN` — street-level imagery in Street Match and Dream Pitch

## 3. (Optional) Cloudflare R2 for clips

Without a bucket, Audio Overlay sends recordings inline and speech is made
just in time. With one, speech is made as soon as scripts are filed (more
time to ride out a slow provider) and recordings travel through the bucket.

1. Cloudflare dashboard → R2 → create the two buckets the production
   example names: `gamma-tts-clips` and `gamma-audio-overlay-clips` (or change
   the names in the manifest). Free up to 10 GB, no egress fees. Create them
   yourself: the server only tries to create a missing bucket, and an
   object-only token is not allowed to.
2. R2 → Manage API tokens → **Object Read & Write** for those buckets. Note
   the access key ID, the secret, and the S3 endpoint
   `<account-id>.r2.cloudflarestorage.com`.
3. Bucket → Settings → **Object lifecycle rules** (backstop for a crashed pod;
   normally the server deletes clips itself):
   - `gamma-audio-overlay-clips`: delete objects after 1 day.
   - `gamma-tts-clips`: delete objects under prefix `tts/rooms/` (i.e. `<prefix>/rooms/`)
     after 1 day, so cached voice previews under `tts/previews/` are not deleted daily.
4. Put the keys in the `r2-credentials` Secret and fill in
   `spec.objectStore.external` as in `k8s/examples/production.yaml`. Leave
   out `tts.objectStore` / `audioOverlay.objectStore` (or set `enabled:
   false`) for any feature you want without a bucket.

## 4. Uptime alerts

Use an external monitor, outside both the cluster and this repository, so it
still alerts when the cluster is down:

1. **DigitalOcean Uptime** (one check is free each month; alerts by email or
   Slack). Control panel → Monitoring → Uptime → Create check: type HTTPS,
   URL `https://<your host>/ws/health`, all regions. Add a "Down" alert to your
   email. It notices an outage within a minute or two.
2. Optionally a second check on `https://<your host>/` (the web app), or use
   UptimeRobot's free plan (5-minute checks, commercial use allowed) as an
   independent second opinion.

For a deeper check by hand, after a deploy or when players report trouble:
`node scripts/uptime-check.mjs https://<your host>`. It loads the web app and
creates a room over the WebSocket, as a player would, and prints what failed.

## 5. Privacy policy, support page, and store forms

- The privacy policy (`client/app/public/privacy.html`) and support page (`client/app/public/support.html`) are published with the web app at `https://<your host>/privacy.html` and `https://<your host>/support.html`. Before launch, set `GAMMA_SUPPORT_EMAIL=<your monitored address>` on the client container (the entrypoint substitutes the placeholder in both pages at startup) or edit the static HTML files directly, check the "Children" paragraph fits your audience, and keep the list of services in step with your setup (Azure or Google, R2 or not, Firebase App Check or not).
- Use `/privacy.html` in App Store Connect and Google Play, and `/support.html` as the App Store Connect **Support URL** (Apple Guideline 1.5). The App Privacy / Data safety answers are in `docs/mobile-app-design.md` §15.1: audio recordings and user content (News Broadcast text, shared with the speech provider), used for app functionality only; nothing else collected; no accounts.

## 6. Size the room cap on the real nodes

`spec.server.maxRoomsPerPod` (40 in the production example; `0` / uncapped by
default) keeps a full pod from slowing every game on it: once both pods are
full, new rooms get "Servers are busy". One pod must be able to carry every
room on its own (a rollout or node drain moves them all to the other pod), so
measure one pod. Run a load test against the live cluster, watch CPU on one
server pod (`kubectl top pod`), and set the cap at about 70% of the room count
where CPU reaches one core. Re-check after big game changes.

Two related settings: `roomCreateLimit` (off by default; `k8s/examples/production.yaml`
sets 10 rooms per address per 10 minutes) stops one address from filling the
servers, and `clientUpdate.minVersion` refuses app builds older than the
version you set, with a "Please update" screen linking to
`clientUpdate.appStoreUrl` / `playStoreUrl`.

## 7. Store links, app links, and mobile builds

- Once the apps are listed, set `spec.server.clientUpdate.appStoreUrl` and
  `playStoreUrl`, so the "Please update" screen and TV-only web mode have
  somewhere to send people.
- So that scanning the TV's QR code opens the app instead of the browser,
  give the web app the apps' identities: `spec.client.appLinks.androidCertFingerprints`
  (Play Console → Test and release → App integrity → App signing, the SHA-256)
  and `spec.client.appLinks.iosAppIds` (`<Team ID>.com.gamma.party`). You
  have both as soon as the store records exist; you don't have to wait for the
  listing. Check them with
  `curl https://<your host>/.well-known/assetlinks.json` and
  `curl https://<your host>/.well-known/apple-app-site-association`. Details:
  [`docs/mobile/README.md`](mobile/README.md) ("Deep links").
- **(Optional) Mobile-only room creation + TV-only web mode:** Once signed iOS
  (with `GoogleService-Info.plist` + App Attest) and Android (with
  `google-services.json` + Play Integrity) builds are live in the stores, set
  `APP_CHECK_REQUIRED=true`, `FIREBASE_PROJECT_NUMBER=<numeric project number>`,
  and `WEB_VIEWER_ONLY=true` in `spec.server.env` (no CRD change needed). Web
  browsers automatically switch to the Big Screen viewer + store download links
  while attested mobile builds continue hosting and playing. See
  [`docs/mobile/README.md`](mobile/README.md#firebase-app-check-app-attest--play-integrity).
- For building, signing, and uploading the Android `.aab` and iOS `.ipa`, see
  [`docs/mobile/README.md`](mobile/README.md) and [`docs/deploy-repo/README.md`](deploy-repo/README.md).
