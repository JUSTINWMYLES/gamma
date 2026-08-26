/* Probe: verify the GSA full-state-sync fix.
 *
 * Connects to ws://localhost:2567 (the `make dev` server), creates a room as
 * host, self-identifies as an in-app-browser client (mark_inapp_browser), then
 * sends update_setup and confirms:
 *   - onStateChange fires again with setupStep=2, AND
 *   - a ROOM_STATE (code 14) full-state frame arrives after the send (the
 *     sendFullState path the broadcastPatch override adds for flagged clients),
 *     in addition to the normal ROOM_STATE_PATCH (code 15).
 *
 * The node client (ws) doesn't drop frames the way GSA does, so it receives
 * BOTH the patch and the full state. The point of this probe is to confirm the
 * server SIDE of the fix: that flagged clients get a full-state push on every
 * change. On real GSA, the patch (15) is dropped but the full state (14)
 * arrives via the working setState path.
 */
const Colyseus = require("colyseus.js");

const URL = "ws://localhost:2567";
const NAME = "PatchDiag";

(async () => {
  const client = new Colyseus.Client(URL);
  let stateChanges = 0;
  let lastSetupStep = -1;
  const codes = { 14: 0, 15: 0 };
  let resolved = false;

  let room;
  try {
    room = await client.create("gamma_room", { role: "player", name: NAME });
  } catch (e) {
    console.error("JOIN FAILED:", e?.message || e);
    process.exit(2);
  }

  console.log(`joined room sessionId=${room.sessionId}`);

  // Hook the raw WebSocket to count incoming protocol codes.
  try {
    const ws = room?.connection?.transport?.ws;
    if (ws) {
      const orig = ws.onmessage;
      ws.onmessage = (ev) => {
        try {
          const d = ev.data;
          if (d instanceof ArrayBuffer && d.byteLength > 0) {
            const code = new Uint8Array(d)[0];
            if (codes[code] !== undefined) codes[code]++;
            else codes[code] = 1;
          }
        } catch {}
        return orig && orig.call(ws, ev);
      };
    }
  } catch (e) {
    console.error("ws hook failed:", e?.message);
  }

  room.onStateChange((state) => {
    stateChanges++;
    lastSetupStep = state.setupStep;
    console.log(`onStateChange #${stateChanges}: setupStep=${state.setupStep} locationMode=${state.locationMode}`);
  });

  await new Promise((r) => setTimeout(r, 400));
  console.log(`after join: stateChanges=${stateChanges} setupStep=${lastSetupStep} codes=${JSON.stringify(codes)}`);

  console.log("sending mark_inapp_browser");
  room.send("mark_inapp_browser", {});
  await new Promise((r) => setTimeout(r, 300));

  console.log("sending update_setup { locationMode: 'same', setupStep: 2 }");
  room.send("update_setup", { locationMode: "same", setupStep: 2 });

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (stateChanges >= 2 && lastSetupStep === 2) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  console.log(`after send: stateChanges=${stateChanges} setupStep=${lastSetupStep} codes=${JSON.stringify(codes)}`);
  const gotFullState = codes[14] >= 2; // 1 join snapshot + >=1 post-mark full state
  if (stateChanges >= 2 && lastSetupStep === 2 && gotFullState) {
    console.log("RESULT: FIXED — onStateChange fired with setupStep=2 AND a post-mark ROOM_STATE (code 14) full-state frame arrived. Server pushes full state to flagged clients.");
  } else if (stateChanges >= 2 && lastSetupStep === 2) {
    console.log("RESULT: setupStep=2 reached but NO extra code-14 frame (gotFullState=false). broadcastPatch override not sending full state.");
  } else {
    console.log(`RESULT: NOT FIXED — stateChanges=${stateChanges} setupStep=${lastSetupStep}.`);
  }

  try { await room.leave(); } catch {}
  process.exit(0);
})().catch((e) => {
  console.error("PROBE ERROR:", e?.stack || e);
  process.exit(1);
});