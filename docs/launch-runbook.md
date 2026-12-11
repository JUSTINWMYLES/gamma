# Launch runbook

The steps only a person can do (accounts, keys, DNS, store listings) before
the App Store launch, in order. The code side of each item is done; the
checklist is "Production launch" in `docs/issues.md`.

| Step | Where | Time |
|---|---|---|
| 1. Cluster, Cloudflare and the tunnel | `docs/deployment-architecture.md`, "Going live on DigitalOcean with Cloudflare" | ~1 h |
| 2. Speech provider and key | below | 20 min |
| 3. (Optional) Cloudflare R2 bucket | below | 10 min |
| 4. Uptime alerts | below | 10 min |
| 5. Privacy policy and store forms | below | 30 min |
| 6. Room cap check on the real nodes | below | 30 min |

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
   kubectl -n gamma create secret generic gamma-speech --from-literal=azure-key='<key 1>'
   ```
   ```yaml
   spec:
     tts:
       engine: azure
       azure: { region: eastus }
       secretRef: { name: gamma-speech, azureKey: azure-key }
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
   kubectl -n gamma create secret generic gamma-speech --from-literal=google-key='<api key>'
   ```
   ```yaml
   spec:
     tts:
       engine: google
       secretRef: { name: gamma-speech, googleKey: google-key }
       dailyCharLimit: 30000   # ≈ 0.9M a month per server pod; a cost backstop
   ```

### Check it, and listen to the voices

- After the rollout the server logs one line, `[gamma] TTS: …`. A refused key
  shows up right there and speech switches itself off.
- Hear all eight News Broadcast voices with your key (about 1,500 characters):
  ```bash
  TTS_ENGINE=azure AZURE_SPEECH_KEY='<key>' AZURE_SPEECH_REGION=eastus \
    npm run tts:audition --workspace=server -- ./voices
  # or: TTS_ENGINE=google GOOGLE_TTS_API_KEY='<key>' npm run tts:audition --workspace=server -- ./voices
  ```
  It writes `./voices/<preset>.mp3`. Swap any voice you dislike in
  `server/src/tts/voices.ts` (each preset has an Azure and a Google voice).

## 3. (Optional) Cloudflare R2 for clips

Without a bucket, Audio Overlay sends recordings inline and speech is made
just in time. With one, speech is made as soon as scripts are filed (more
time to ride out a slow provider) and recordings travel through the bucket.

1. Cloudflare dashboard → R2 → create a bucket (e.g. `gamma-clips`). Free up
   to 10 GB, no egress fees.
2. R2 → Manage API tokens → **Object Read & Write** for that bucket. Note the
   access key ID, secret, and the S3 endpoint
   `<account-id>.r2.cloudflarestorage.com`.
3. Bucket → Settings → **Object lifecycle rules**: delete objects after 1 day
   under the prefixes `tts/rooms/` and `audio-overlay-clips/` (a backstop for a
   crashed pod; normally the server deletes them itself).
4. Put the keys in a Secret and fill in `spec.objectStore.external` as in
   `k8s/examples/production.yaml`, then turn on `tts.objectStore.enabled`
   and/or `audioOverlay.objectStore.enabled`.

## 4. Uptime alerts

Two independent checks, both free:

1. **DigitalOcean Uptime** (one check is free each month; alerts by email or
   Slack). Control panel → Monitoring → Uptime → Create check: type HTTPS,
   URL `https://<your host>/ws/health`, all regions. Add a "Down" alert to your
   email. This answers within a minute or two of an outage.
2. **The repository's uptime workflow** (`.github/workflows/uptime.yml`). It
   goes further than the health URL: every 10 minutes it loads the web app and
   creates a room over the WebSocket, as a player would. To turn it on, add a
   repository variable (Settings → Secrets and variables → Actions →
   Variables) `GAMMA_PUBLIC_URL` = `https://<your host>`. When the site is down
   it opens an issue labelled `uptime` (GitHub emails you), and closes it when
   the site is back. GitHub runs schedules from the default branch only and
   sometimes starts them late, which is why it is the second check, not the
   only one.

Run either by hand: `node scripts/uptime-check.mjs https://<your host>`.

(UptimeRobot's free plan, 5-minute checks with commercial use allowed, is a
good alternative to the DigitalOcean check.)

## 5. Privacy policy and store forms

- The policy is `client/app/public/privacy.html`, published with the web app
  at `https://<your host>/privacy.html`. Before launch, replace
  **"[add a contact email]"** with a real address you read, check the
  "Children" paragraph fits your audience, and keep the list of services in
  step with your setup (Azure or Google, R2 or not).
- Use that URL in App Store Connect and Google Play. The App Privacy / Data
  safety answers are in `docs/mobile-app-design.md` §15.1: audio recordings
  and user content (News Broadcast text, shared with the speech provider),
  used for app functionality only; nothing else collected; no accounts.

## 6. Size the room cap on the real nodes

`spec.server.maxRoomsPerPod` (40 in the production example) keeps a full pod
from slowing every game on it: once both pods are full, new rooms get
"Servers are busy". One pod must be able to carry every room on its own
(a rollout or node drain moves them all to the other pod), so measure one
pod. Run a load test against the live cluster, watch CPU on one server pod
(`kubectl top pod`), and set the cap at about 70% of the room count where
CPU reaches one core. Re-check after big game changes.

Two related settings: `roomCreateLimit` (10 rooms per address per 10
minutes) stops one address from filling the servers, and
`clientUpdate.minVersion` refuses app builds older than the version you set,
with a "Please update" screen linking to `clientUpdate.appStoreUrl` /
`playStoreUrl`.
