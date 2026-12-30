export interface InstructionSlide {
  heading: string;
  body: string;
  bgClass: string;
  headingColor: string;
  bodyColor: string;
  fontClass: string;
  /** An icon name from client/app/src/lib/icons.ts (the first slide uses the
   *  game's mark, `mark-<slug>`). Anything else is shown as plain text. */
  icon: string;
  audioUrl?: string;
}

export interface InstructionSlideModes {
  default?: InstructionSlide[];
  [gameMode: string]: InstructionSlide[] | undefined;
}

interface InstructionSlideSet {
  gameId: string;
  modes: InstructionSlideModes;
}

export const SLIDE_DURATION_MS = 7_500;
export const SLIDE_TRANSITION_MS = 400;

export function getSlideDurationMs(
  slide: Pick<InstructionSlide, "heading" | "body"> | undefined,
): number {
  if (!slide) return SLIDE_DURATION_MS;
  const words = `${slide?.heading ?? ""} ${slide?.body ?? ""}`.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(6_500, Math.min(11_000, 4_500 + words * 180));
}

const instructionModules = import.meta.glob(
  "../app/src/games/player/*.instructions.json",
  { eager: true, import: "default" },
) as Record<string, InstructionSlideSet>;

export const GAME_INSTRUCTIONS = Object.values(instructionModules).reduce<Record<string, InstructionSlideModes>>(
  (registry, instructionSet) => {
    registry[instructionSet.gameId] = instructionSet.modes;
    return registry;
  },
  {},
);

const FALLBACK_SLIDES: InstructionSlide[] = [
  {
    heading: "Get Ready!",
    body: "The game is about to begin.",
    bgClass: "bg-gradient-to-br from-indigo-900 via-purple-900 to-violet-900",
    headingColor: "text-indigo-300",
    bodyColor: "text-indigo-100",
    fontClass: "font-black",
    icon: "games",
  },
];

export function getInstructionSlides(gameId: string, gameMode: string = "default"): InstructionSlide[] {
  const instructionModes = GAME_INSTRUCTIONS[gameId];
  if (!instructionModes) return FALLBACK_SLIDES;

  if (gameMode && gameMode !== "default" && instructionModes[gameMode]) {
    return instructionModes[gameMode] ?? FALLBACK_SLIDES;
  }

  return instructionModes.default ?? FALLBACK_SLIDES;
}
