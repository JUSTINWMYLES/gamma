/**
 * server/tests/client-shared-mirror.types.ts
 *
 * Compile-time link between the hand-maintained client state mirror
 * (`client/shared/types.ts`) and the server Colyseus Schema (Q9).
 *
 * This file is type-checked by `tsc --noEmit -p tsconfig.test.json` (run in
 * CI); it has no runtime tests. If a field is removed/renamed on the server
 * schema, or the client mirror gains a field the server does not replicate,
 * this file stops compiling — the mirror can no longer diverge silently.
 */

import type {
  PlayerState as ClientPlayerState,
  RoomState as ClientRoomState,
  DontGetCaughtPlayerState as ClientDgcPlayerState,
} from "../../client/shared/types";
import type { PlayerState as ServerPlayerState } from "../src/schema/PlayerState";
import type { RoomState as ServerRoomState } from "../src/schema/RoomState";
import type { DontGetCaughtPlayerState as ServerDgcPlayerState } from "../src/schema/DontGetCaughtPlayerState";

/**
 * Resolves to `true` when every key of `Mirror` exists on `SchemaType`;
 * otherwise resolves to the offending key(s), producing a compile error at
 * the assignment below that names the drifted field.
 */
type AssertKeySubset<Mirror, SchemaType> =
  Exclude<keyof Mirror, keyof SchemaType> extends never
    ? true
    : Exclude<keyof Mirror, keyof SchemaType>;

export const playerStateMirrorMatchesSchema: AssertKeySubset<
  ClientPlayerState,
  ServerPlayerState
> = true;

export const roomStateMirrorMatchesSchema: AssertKeySubset<
  ClientRoomState,
  ServerRoomState
> = true;

/**
 * registry-14's per-player game state was split off the global PlayerState
 * into its own schema (Q9) — link its mirror the same way.
 */
export const dgcPlayerStateMirrorMatchesSchema: AssertKeySubset<
  ClientDgcPlayerState,
  ServerDgcPlayerState
> = true;
