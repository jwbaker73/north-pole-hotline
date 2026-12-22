/**
 * In-call tools exposed to the OpenAI Chat Completions model, and their execution
 * against the shared North Pole Call Card.
 */
import {
  type CallCard,
  type PersonaId,
  addFunFact,
  addWish,
  checkNiceList,
  checkWorkshopStatus,
  isPersonaId,
  personaLabel,
  setChildName,
} from "./call-card";
import { SOUND_NAMES, isSoundName, type SoundName } from "./audio";

export interface RealtimeFunctionTool {
  type: "function";
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export const TOOL_DEFINITIONS: RealtimeFunctionTool[] = [
  {
    type: "function",
    name: "transfer_to",
    description:
      "Pass the phone to another North Pole character and switch voices. Call this immediately whenever the caller wants Santa or Sprinkles (you may include a short handoff line or call with no text — the switchboard plays sleigh bells and speaks a handoff line if needed). persona: 'santa', 'sprinkles' (the workshop elf) or 'jingle' (the switchboard elf).",
    parameters: {
      type: "object",
      properties: {
        persona: { type: "string", enum: ["santa", "sprinkles", "jingle"], description: "Who to transfer the call to." },
        reason: { type: "string", description: "Short reason, e.g. 'child asked for an elf'." },
      },
      required: ["persona"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "set_child_name",
    description: "Remember the caller's FIRST name only on the North Pole Call Card. Never pass a last name.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "The child's first name." } },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "check_nice_list",
    description:
      "Look the child up in Santa's big Nice List book. The result is always kind; never say naughty.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "Optional first name to check." } },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "add_wish",
    description:
      "Write a wish-list item in the North Pole book. Never promise the child will receive it. Optionally record a fun fact the child shared.",
    parameters: {
      type: "object",
      properties: {
        item: { type: "string", description: "The wished-for item, e.g. 'red bike'." },
        notes: { type: "string", description: "Optional details, e.g. 'with a bell'." },
        fun_fact: { type: "string", description: "Optional fun fact, e.g. 'has a dog named Biscuit'." },
      },
      required: ["item"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "get_wishes",
    description: "Recall the wishes and fun facts recorded on this call so far.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    type: "function",
    name: "check_workshop_status",
    description:
      "Check how a toy is coming along in the workshop. Returns a playful build stage for flavor only, never a delivery promise. If no item is given, uses the most recent wish.",
    parameters: {
      type: "object",
      properties: { item: { type: "string", description: "Optional toy or wish to check." } },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "play_north_pole_sound",
    description: "Play a short North Pole sound effect for fun.",
    parameters: {
      type: "object",
      properties: { sound: { type: "string", enum: [...SOUND_NAMES], description: "Which sound to play." } },
      required: ["sound"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "end_call",
    description:
      "Hang up after you have said your warm goodbye. Call this only after the goodbye has been spoken. If you have not said goodbye yet, include it in 'farewell' and it will be spoken before hanging up.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string" },
        farewell: {
          type: "string",
          description: "Optional warm goodbye to speak before hanging up, if you have not already said one.",
        },
      },
      additionalProperties: false,
    },
  },
];

export type ToolEffect =
  | { kind: "none" }
  | { kind: "transfer"; persona: PersonaId; reason?: string }
  | { kind: "sound"; sound: SoundName }
  | { kind: "end_call"; farewell?: string };

export interface ToolResult {
  /** JSON-serializable output returned to the model. */
  output: Record<string, unknown>;
  effect: ToolEffect;
}

export function parseToolArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Map loose persona names ("elves", "Santa Claus", "workshop") to a persona id. */
export function resolvePersona(raw: unknown): PersonaId | null {
  if (typeof raw !== "string") return null;
  const s = raw.toLowerCase().trim();
  if (isPersonaId(s)) return s;
  if (/santa|claus|big guy|kris/.test(s)) return "santa";
  if (/sprinkle|workshop|elf|elves|toy/.test(s)) return "sprinkles";
  if (/jingle|switchboard|operator/.test(s)) return "jingle";
  return null;
}

export function executeTool(
  name: string,
  args: Record<string, unknown>,
  card: CallCard,
  opts: { dayIndex: number },
): ToolResult {
  switch (name) {
    case "transfer_to": {
      const persona = resolvePersona(args.persona);
      if (!persona) {
        return { output: { ok: false, message: "Unknown persona. Choose santa, sprinkles or jingle." }, effect: { kind: "none" } };
      }
      if (persona === card.currentPersona) {
        return {
          output: { ok: false, message: `You are already ${personaLabel(persona)}. Keep talking with the caller.` },
          effect: { kind: "none" },
        };
      }
      const reason = typeof args.reason === "string" ? args.reason.slice(0, 160) : undefined;
      return {
        output: { ok: true, message: `Transferring to ${personaLabel(persona)}.` },
        effect: reason ? { kind: "transfer", persona, reason } : { kind: "transfer", persona },
      };
    }
    case "set_child_name": {
      const stored = setChildName(card, args.name);
      const matched = card.registeredChildren.find((c) => c.firstName === stored);
      return {
        output: {
          ok: Boolean(stored),
          childName: stored,
          ...(card.registeredChildren.length > 0 ? { matchedRegisteredChild: Boolean(matched) } : {}),
          ...(card.secretNote ? { secretNote: card.secretNote } : {}),
        },
        effect: { kind: "none" },
      };
    }
    case "check_nice_list": {
      const result = checkNiceList(card, args.name);
      return {
        output: {
          ok: true,
          onNiceList: true,
          name: result.name,
          note: result.note,
          guidance:
            "Always kind. Say they are on the Nice List. Never say naughty." +
            (card.secretNote && card.childName
              ? ` Weave in Santa's secret note about ${card.childName} now, naturally and in your own words: "${card.secretNote}".`
              : "") +
            " For a page-flip sound, call play_north_pole_sound; never write sound words in brackets.",
        },
        effect: { kind: "none" },
      };
    }
    case "add_wish": {
      const { added, wish } = addWish(card, args.item, args.notes);
      const factAdded = args.fun_fact !== undefined ? addFunFact(card, args.fun_fact) : false;
      return {
        output: {
          ok: wish !== null,
          added,
          wish,
          funFactAdded: factAdded,
          allWishes: card.wishes,
          guidance: "Confirm kindly, e.g. 'Got it! I'll write that down in my book.' Never promise they will get it.",
        },
        effect: { kind: "none" },
      };
    }
    case "get_wishes":
      return { output: { ok: true, wishes: card.wishes, funFacts: card.funFacts }, effect: { kind: "none" } };
    case "check_workshop_status": {
      const result = checkWorkshopStatus(card, args.item, opts.dayIndex);
      return {
        output: {
          ok: true,
          ...result,
          guidance: "Playful flavor only. Never promise delivery or a date.",
        },
        effect: { kind: "none" },
      };
    }
    case "play_north_pole_sound": {
      if (!isSoundName(args.sound)) {
        return { output: { ok: false, message: `Unknown sound. Choose one of: ${SOUND_NAMES.join(", ")}.` }, effect: { kind: "none" } };
      }
      return { output: { ok: true, played: args.sound }, effect: { kind: "sound", sound: args.sound } };
    }
    case "end_call":
      {
        const farewell = typeof args.farewell === "string" ? args.farewell.trim().slice(0, 300) : "";
        return {
          output: { ok: true, message: "Ending the call after the goodbye." },
          effect: farewell ? { kind: "end_call", farewell } : { kind: "end_call" },
        };
      }
    default:
      return { output: { ok: false, message: `Unknown tool: ${name}` }, effect: { kind: "none" } };
  }
}
