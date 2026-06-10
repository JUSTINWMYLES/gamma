<script lang="ts">
  import type { Room } from "colyseus.js";
  import type { PlayerState } from "../../../shared/types";
  import { createEventDispatcher } from "svelte";
  import PlayerProfileEditor from "./PlayerProfileEditor.svelte";
  import { saveSavedPlayerDrawing, sendPlayerDrawingToRoom } from "../lib/roomConnector";
  import { designFromPlayer, serializeIconDesign } from "../../../shared/playerIconDesign";

  export let room: Room;
  export let me: PlayerState | undefined;

  const dispatch = createEventDispatcher<{ done: void }>();

  type IconSource = Pick<PlayerState, "iconDesign" | "iconEmoji" | "iconText" | "iconBgColor">;

  $: currentDrawing = me
    ? serializeIconDesign(designFromPlayer(me as IconSource))
    : "";

  function saveCustomization(event: CustomEvent<{ name: string; drawing: string }>) {
    saveSavedPlayerDrawing(event.detail.drawing);
    sendPlayerDrawingToRoom(room, event.detail.drawing);
    dispatch("done");
  }
</script>

<div class="w-full max-w-sm mx-auto space-y-4">
  <PlayerProfileEditor
    name={me?.name ?? ""}
    drawing={currentDrawing}
    saveLabel="Save Icon"
    showCancel={false}
    showNameField={false}
    on:save={saveCustomization}
  />
</div>
