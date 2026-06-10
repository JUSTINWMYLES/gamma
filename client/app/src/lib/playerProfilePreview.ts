import type { PlayerState } from "../../../shared/types";

export function createProfilePreviewPlayer(name: string, drawing: string): PlayerState {
  return {
    id: "profile-preview",
    name: name.trim() || "You",
    score: 0,
    isReady: false,
    isConnected: true,
    isEliminated: false,
    bracketSeed: 0,
    currentMatchOpponentId: "",
    iconEmoji: "",
    iconText: "",
    iconBgColor: "",
    iconDesign: drawing,
    micPermission: "unknown",
    motionPermission: "unknown",
    x: 0,
    y: 0,
    isDetected: false,
    detectionMeter: 0,
    timesCaught: 0,
  };
}
