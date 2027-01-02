# ADR-009: Two Server Pods with Per-Pod Routing and Room Hand-off

**Date:** 2026-12
**Status:** Active (amends ADR-007's single-server-replica rule)

## Context

Colyseus rooms live in the memory of one server process. With one server pod,
every rollout, node drain or eviction ends the games on it: the old pod's
preStop hook could only wait (up to 300 s) for players to leave, and they
rarely do. A second pod could not help either: a client reconnecting after a
drop could land on a pod that does not host its room ("seat reservation
expired"). The operator therefore capped the server at 1 replica unless a
`@colyseus/proxy` layer was deployed.

Goals:

- Rollouts and node maintenance without ending games.
- A small footprint: no proxy tier and no external services; reuse the Redis
  the operator already deploys (directory and presence only, a few KB).

Options:

1. **`@colyseus/proxy`** in front of the pods: another always-on deployment,
   plus its own Redis traffic, failure mode and upgrade path.
2. **Per-pod routing**: each pod gets a stable public path, and Colyseus'
   `publicAddress` sends each client straight to the pod hosting its room.
3. **Live migration of in-progress games** between pods: every game plugin
   would have to serialise and resume its timers, private per-player data and
   in-flight inputs. That is 20+ games of risky work.

## Decision

Option 2, plus moving rooms between pods at **safe points** (the lobby, or the
results screen) instead of migrating running games.

### Routing (operator)

When `spec.server.replicas > 1` (or the HPA can scale past 1), Redis is
enabled, and there is a public server URL (`networking.host` in tunnel/gateway
mode, `networking.ingress.host` in deprecated ingress mode, or
`client.serverUrl`), the operator runs the server as a **StatefulSet**
(`<name>-server-0`, `-1`, …) instead of a Deployment:

- One Service per pod, `<name>-server-<n>`, selecting
  `statefulset.kubernetes.io/pod-name` and with `publishNotReadyAddresses: true`,
  so a terminating pod stays reachable for the games it is finishing.
- One per-pod route `/ws/p/<n>` → `<name>-server-<n>`, ahead of `/ws`
  (a cloudflared config rule in `tunnel` mode, a per-pod `HTTPRoute`
  `<name>-server-<n>` in `gateway` mode, or an Ingress path in deprecated
  `ingress` mode).
- `GAMMA_PUBLIC_ADDRESS=<host>/ws/p/{ordinal}` and `POD_NAME`: the server fills
  in its ordinal and advertises that address in every seat reservation.
- A PDB with `maxUnavailable: 1` (evictions take one pod at a time), and at
  least 2 pods (with one pod, a StatefulSet rollout has nowhere to move rooms).

The matchmaking HTTP API (`/ws/matchmake/*`) and `/api/rooms/:code` stay on the
shared `<name>-server` Service: any pod can answer, through Redis.

### Drain and hand-off (server)

On SIGTERM, with `GAMMA_DRAIN_MAX_SECONDS` set (the operator sets 540):

1. The pod marks itself draining in presence. New rooms go to the
   least-loaded pod that is not draining (`selectProcessIdToCreateRoom`).
2. Every second, each room is asked to move (`GammaRoom.tryHandoff`). A room
   moves when it is in the lobby, or on its results screen for 3 s; a running
   game is left to finish.
3. Moving: the room writes a snapshot (code, players with their device reclaim
   keys, host, scores, setup, selected game and settings, playlist, bans) to
   presence under a one-time random key, and asks the matchmaker to create a
   room on another pod with `{ handoff: <key> }`. The new room restores the
   snapshot with every slot waiting for its owner. The old room then points the
   room code at the new room, sends `room_moved`, and closes (code 4012).
4. Phones and TVs rejoin by code, players with their name and device key, so
   they get their own slots back and the host stays host. This takes 1–2 s
   and shows a "Switching servers…" panel.
5. At the limit, any room still mid-game ends that game (scores kept) and
   moves in the lobby; the players are told why. Then the pod exits.

With no other pod to move to (single replica, or both pods draining), rooms
stay and finish where they are until the limit. That is the old behaviour,
minus the preStop wait.

## Consequences

- **Rollouts and node drains no longer end games** when there are 2 pods. A
  game in progress finishes on its pod, then its room moves.
- **Footprint:** a second server pod (250m/512Mi by default) and nothing else.
  Redis was already deployed. The snapshot is a few KB and lives at most
  120 s.
- **Not covered:** a pod that *crashes* still loses its rooms. Only a graceful
  shutdown drains.
- **Tested across processes:** CI's "Multi-pod hand-off (Redis)" job
  (`server/tests/multipod/`) runs two server processes on one Redis, SIGTERMs
  the one hosting a room, and checks that phones and the TV follow it, that
  a running game waits for the limit, and that new rooms avoid the draining
  pod.
- **Rollout time:** each pod can take up to `GAMMA_DRAIN_MAX_SECONDS` (9 min)
  to drain, and a 2-pod rollout replaces one pod at a time. Grace period:
  575 s, under the cluster autoscaler's default 600 s cap.
- **Compatibility:** snapshots carry a version. A server that cannot read one
  refuses the hand-off, and the room stays on its pod. Clients from before
  this change follow a moved room through their ordinary reconnect (close
  4012 → reconnect by code).
- **Custom edges:** with an explicit `client.serverUrl` and `networking.mode: none`,
  route `<server URL path>/p/<n>` to `<name>-server-<n>` yourself.
- The `gamma.io/colyseus-proxy` annotation still selects the Deployment for
  anyone running their own proxy.
