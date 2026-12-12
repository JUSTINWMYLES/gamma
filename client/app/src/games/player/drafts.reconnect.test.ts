/**
 * Unsent work survives a remount (a reconnect attaches a new Room and the
 * game component starts over): the phone puts its draft back when the
 * replayed round state says the part is still open, and drops it when the
 * server already holds it.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { tick, type SvelteComponent } from "svelte";
import MedicalStory from "./MedicalStory.svelte";
import WantedAd from "./WantedAd.svelte";
import NewsBroadcast from "./NewsBroadcast.svelte";
import { DEFAULT_PLAYER_STATE, type PlayerState } from "../../../../shared/types";
import { resetDraftsForTests } from "../../lib/drafts";

// Vitest resolves `svelte` to its server build, where onMount never runs;
// these components subscribe to the room in onMount, so use the client one.
vi.mock("svelte", async (importOriginal) => {
  const actual = await importOriginal<typeof import("svelte")>();
  // @ts-expect-error -- svelte/internal (the client runtime) ships no type declarations
  const client: Pick<typeof actual, "onMount" | "beforeUpdate" | "afterUpdate"> = await import("svelte/internal");
  return { ...actual, onMount: client.onMount, beforeUpdate: client.beforeUpdate, afterUpdate: client.afterUpdate };
});

type Handler = (data: unknown) => void;

/** A room that records what the phone sends and lets the test play the server. */
function fakeRoom() {
  const handlers = new Map<string, Handler>();
  const sent: Record<string, unknown>[] = [];
  return {
    sessionId: "p1",
    sent,
    send: (_type: string, msg: Record<string, unknown>) => {
      sent.push(msg);
    },
    onMessage: (type: string, cb: Handler) => {
      handlers.set(type, cb);
      return () => handlers.delete(type);
    },
    emit: (type: string, data: unknown = {}) => handlers.get(type)?.(data),
  };
}

const me: PlayerState = { ...DEFAULT_PLAYER_STATE, id: "p1", name: "Avery", isConnected: true } as PlayerState;

function roomState(phaseStartedAt = 1_000) {
  return {
    roomCode: "ABCD",
    currentRound: 1,
    phaseStartedAt,
    isPracticeRound: false,
    viewScreenConnected: true,
    players: new Map([["p1", me]]),
  };
}

type Ctor = new (opts: { target: HTMLElement; props: Record<string, unknown> }) => SvelteComponent;

let mounted: { component: SvelteComponent; target: HTMLElement } | null = null;

function mount(Component: Ctor, phaseStartedAt = 1_000) {
  mounted?.component.$destroy();
  mounted?.target.remove();
  const target = document.createElement("div");
  document.body.appendChild(target);
  const room = fakeRoom();
  const component = new Component({ target, props: { room, state: roomState(phaseStartedAt), me } });
  mounted = { component, target };
  return { room, target };
}

async function type(el: Element | null, value: string) {
  const field = el as HTMLInputElement | HTMLTextAreaElement | null;
  if (!field) throw new Error("field not found");
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await tick();
}

const timed = () => ({ durationMs: 60_000, serverTimestamp: Date.now() });

beforeAll(() => {
  const g = globalThis as unknown as { ResizeObserver?: unknown };
  g.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    })) as unknown as typeof window.matchMedia;
  }
});

beforeEach(() => {
  sessionStorage.clear();
  resetDraftsForTests();
});

afterEach(() => {
  mounted?.component.$destroy();
  mounted?.target.remove();
  mounted = null;
});

describe("Medical Story keeps an unsent entry", () => {
  const submission = { ...timed(), phase: "complaint", roles: {}, history: [] };
  const entry = (t: HTMLElement) => t.querySelector<HTMLInputElement>('[data-testid="ms-entry-input"]');

  it("puts the text back after a remount, unless the server has the entry", async () => {
    let { room, target } = mount(MedicalStory as unknown as Ctor);
    room.emit("ms_submission_phase", submission);
    await tick();
    await type(entry(target), "my elbow is humming");

    ({ room, target } = mount(MedicalStory as unknown as Ctor));
    room.emit("ms_submission_phase", submission);
    await tick();
    expect(entry(target)?.value).toBe("my elbow is humming");

    // The resync says it was filed: the copy goes.
    room.emit("ms_submit_ack", { accepted: true });
    await tick();
    ({ room, target } = mount(MedicalStory as unknown as Ctor));
    room.emit("ms_submission_phase", submission);
    await tick();
    expect(entry(target)?.value).toBe("");
  });

  it("never brings a draft into another round", async () => {
    let { room, target } = mount(MedicalStory as unknown as Ctor, 1_000);
    room.emit("ms_submission_phase", submission);
    await tick();
    await type(entry(target), "last round's words");

    ({ room, target } = mount(MedicalStory as unknown as Ctor, 9_000));
    room.emit("ms_submission_phase", submission);
    await tick();
    expect(entry(target)?.value).toBe("");
  });
});

describe("Wanted Ad keeps the outlaw and the poster", () => {
  it("restores the outlaw's name until the server says it was filed", async () => {
    const start = { ...timed(), totalPlayers: 3 };
    const name = (t: HTMLElement) => t.querySelector<HTMLInputElement>('[data-testid="wa-character-name"]');
    let { room, target } = mount(WantedAd as unknown as Ctor);
    room.emit("wa_character_creation_start", start);
    await tick();
    await type(name(target), "Dusty Biscuit");

    ({ room, target } = mount(WantedAd as unknown as Ctor));
    room.emit("wa_character_creation_start", start);
    await tick();
    expect(name(target)?.value).toBe("Dusty Biscuit");

    room.emit("wa_character_ack", {
      accepted: true,
      alreadySubmitted: true,
      character: { creatorId: "p1", name: "Dusty Biscuit", description: "", portraitDesign: "", submittedAt: 1 },
    });
    await tick();
    ({ room, target } = mount(WantedAd as unknown as Ctor));
    room.emit("wa_character_creation_start", start);
    await tick();
    expect(name(target)?.value).toBe("");
  });

  it("restores the poster's lines for the same outlaw", async () => {
    const start = { ...timed(), totalPlayers: 3, maxBountyLength: 40 };
    const assignment = {
      ...timed(),
      maxBountyLength: 40,
      character: { creatorId: "p2", name: "Slim", description: "", portraitDesign: "" },
    };
    const bounty = (t: HTMLElement) => t.querySelector<HTMLInputElement>('input[placeholder^="Three horses"]');
    let { room, target } = mount(WantedAd as unknown as Ctor);
    room.emit("wa_submission_start", start);
    room.emit("wa_assignment", assignment);
    await tick();
    await type(bounty(target), "$5 and a pie");

    ({ room, target } = mount(WantedAd as unknown as Ctor));
    room.emit("wa_submission_start", start);
    await tick();
    room.emit("wa_assignment", assignment);
    await tick();
    expect(bounty(target)?.value).toBe("$5 and a pie");
  });
});

describe("News Broadcast keeps the headline it could not send", () => {
  const sync = (over: Record<string, unknown>) => ({
    stage: "headline_submission",
    ...timed(),
    voices: [],
    assignedHeadline: null,
    headlineDraft: "",
    headlineSubmitted: false,
    scriptVoiceSubmitted: false,
    gifSelected: false,
    logoSubmitted: false,
    broadcastSubmitted: false,
    submission: null,
    draft: null,
    submittedCount: 0,
    scriptVoiceCount: 0,
    gifSelectedCount: 0,
    logoSubmittedCount: 0,
    totalPlayers: 3,
    currentPresentationIndex: -1,
    presentationOrder: [],
    ...over,
  });
  const headline = (t: HTMLElement) => t.querySelector<HTMLTextAreaElement>('[data-testid="nb-headline-input"]');

  it("prefers the phone's newer text to the server's draft and sends it again", async () => {
    let { room, target } = mount(NewsBroadcast as unknown as Ctor);
    room.emit("headline_submission_start", { ...timed(), totalPlayers: 3 });
    await tick();
    await type(headline(target), "Local mayor marries a goose");

    ({ room, target } = mount(NewsBroadcast as unknown as Ctor));
    room.emit("headline_submission_start", { ...timed(), totalPlayers: 3 });
    room.emit("news_broadcast_sync", sync({ headlineDraft: "Local mayor" }));
    await tick();
    expect(headline(target)?.value).toBe("Local mayor marries a goose");
    await new Promise((r) => setTimeout(r, 300));
    expect(room.sent).toContainEqual({ action: "nb_headline_draft", text: "Local mayor marries a goose" });
  });

  it("drops the copy when the server already has the headline", async () => {
    let { room, target } = mount(NewsBroadcast as unknown as Ctor);
    room.emit("headline_submission_start", { ...timed(), totalPlayers: 3 });
    await tick();
    await type(headline(target), "Local mayor marries a goose");

    ({ room, target } = mount(NewsBroadcast as unknown as Ctor));
    room.emit("headline_submission_start", { ...timed(), totalPlayers: 3 });
    room.emit("news_broadcast_sync", sync({ headlineSubmitted: true }));
    await tick();

    ({ room, target } = mount(NewsBroadcast as unknown as Ctor));
    room.emit("headline_submission_start", { ...timed(), totalPlayers: 3 });
    room.emit("news_broadcast_sync", sync({}));
    await tick();
    expect(headline(target)?.value).toBe("");
  });
});
