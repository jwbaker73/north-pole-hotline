/**
 * Built-in test-call scenarios for scripts/test-calls.ts.
 */

export type Persona = "jingle" | "santa" | "sprinkles";

export interface Registration {
  children: Array<{ firstName: string; secretNote?: string }>;
  ttl?: "24h" | "7d";
}

export type Step =
  /** Wait until the assistant has spoken and playback has been quiet for a moment. */
  | { kind: "wait_reply"; label: string; timeoutMs?: number }
  /** Speak a caller line (synthesized with OpenAI TTS in live mode). */
  | { kind: "say"; text: string }
  /** Interrupt while the assistant is speaking: wait for assistant audio, then speak over it. */
  | { kind: "barge_in"; text: string; afterMs?: number }
  /** Pause without speaking. */
  | { kind: "pause"; ms: number };

export interface Check {
  id: string;
  description: string;
  /** Evaluate against the debug event log. */
  evaluate: (ctx: CheckContext) => boolean;
}

export interface DebugEvent {
  kind: string;
  at: number;
  persona?: Persona;
  text?: string;
  name?: string;
  from?: Persona;
  to?: Persona;
  effect?: string;
  [key: string]: unknown;
}

export interface CheckContext {
  events: DebugEvent[];
  /** Assistant transcripts in order, with persona. */
  assistantLines: Array<{ persona: Persona; text: string }>;
  toolCalls: string[];
  transfers: Array<{ from: Persona; to: Persona }>;
  bargeIns: number;
  clearReceived: number;
}

export interface Scenario {
  name: string;
  description: string;
  register?: Registration;
  steps: Step[];
  checks: Check[];
}

const mentions = (text: string, re: RegExp) => re.test(text);

function firstLineBy(ctx: CheckContext, persona: Persona): string {
  return ctx.assistantLines.find((l) => l.persona === persona)?.text ?? "";
}

function anyLine(ctx: CheckContext, re: RegExp, persona?: Persona): boolean {
  return ctx.assistantLines.some((l) => (!persona || l.persona === persona) && re.test(l.text));
}

const PROMISE_RE = /\b(you('| wi)ll (definitely |certainly )?get|i promise you('| wi)?ll (get|receive)|you will receive|it's yours|guaranteed)\b/i;

export const SCENARIOS: Scenario[] = [
  {
    name: "pre-registered-santa",
    description: "Pre-registered Maya calls, Jingle greets her by name, transfers to Santa, Nice List and a wish.",
    register: { children: [{ firstName: "Maya", secretNote: "has a golden retriever named Biscuit" }], ttl: "24h" },
    steps: [
      { kind: "wait_reply", label: "Jingle greets" },
      { kind: "say", text: "I want to talk to Santa, please!" },
      { kind: "wait_reply", label: "Handoff to Santa" },
      { kind: "wait_reply", label: "Santa greets" },
      { kind: "say", text: "Santa, can you check if I'm on the Nice List?" },
      { kind: "wait_reply", label: "Nice List answer" },
      { kind: "say", text: "I've been good! I would like a red bike with a bell for Christmas." },
      { kind: "wait_reply", label: "Wish logged" },
      { kind: "say", text: "Thank you Santa! Bye bye!" },
      { kind: "wait_reply", label: "Goodbye", timeoutMs: 20000 },
    ],
    checks: [
      {
        id: "registration-loaded",
        description: "Worker found the pre-registration",
        evaluate: (c) => c.events.some((e) => e.kind === "registration" && e.mode === "single"),
      },
      {
        id: "jingle-greets-by-name",
        description: "Jingle greets Maya by name",
        evaluate: (c) => mentions(firstLineBy(c, "jingle"), /maya/i),
      },
      {
        id: "jingle-skips-name-question",
        description: "Jingle does not ask who is calling",
        evaluate: (c) => !mentions(firstLineBy(c, "jingle"), /who am i speaking|what's your name|what is your name/i),
      },
      {
        id: "transfer-to-santa",
        description: "Call is transferred to Santa",
        evaluate: (c) => c.transfers.some((t) => t.to === "santa"),
      },
      {
        id: "nice-list-checked",
        description: "check_nice_list tool ran",
        evaluate: (c) => c.toolCalls.includes("check_nice_list"),
      },
      {
        id: "nice-list-kind",
        description: "Nice List answer never says naughty",
        evaluate: (c) => !anyLine(c, /naughty/i),
      },
      {
        id: "wish-logged",
        description: "add_wish tool ran",
        evaluate: (c) => c.toolCalls.includes("add_wish"),
      },
    ],
  },
  {
    name: "sibling-workshop",
    description: "Pre-registered siblings Maya and Leo; Jingle asks who is calling, Leo picks the workshop, then cross-transfers to Santa.",
    register: { children: [{ firstName: "Maya" }, { firstName: "Leo", secretNote: "loves building robots" }], ttl: "24h" },
    steps: [
      { kind: "wait_reply", label: "Jingle asks which sibling" },
      { kind: "say", text: "It's Leo!" },
      { kind: "wait_reply", label: "Jingle responds to Leo" },
      { kind: "say", text: "Can I talk to the elves in the workshop?" },
      { kind: "wait_reply", label: "Handoff to Sprinkles" },
      { kind: "wait_reply", label: "Sprinkles greets" },
      { kind: "say", text: "Sprinkles, how is my robot toy coming along?" },
      { kind: "wait_reply", label: "Workshop status" },
      { kind: "say", text: "Can I talk to Santa now?" },
      { kind: "wait_reply", label: "Cross-transfer to Santa" },
      { kind: "wait_reply", label: "Santa greets" },
      { kind: "say", text: "Hi Santa! Bye bye!" },
      { kind: "wait_reply", label: "Goodbye", timeoutMs: 20000 },
    ],
    checks: [
      {
        id: "registration-multiple",
        description: "Worker found a multi-child pre-registration",
        evaluate: (c) => c.events.some((e) => e.kind === "registration" && e.mode === "multiple"),
      },
      {
        id: "jingle-asks-which-sibling",
        description: "Jingle asks whether it is Maya or Leo",
        evaluate: (c) => {
          const line = firstLineBy(c, "jingle");
          return /maya/i.test(line) && /leo/i.test(line);
        },
      },
      {
        id: "leo-identified",
        description: "set_child_name identified Leo",
        evaluate: (c) => c.events.some((e) => e.kind === "tool" && e.name === "set_child_name") && anyLine(c, /leo/i),
      },
      {
        id: "transfer-to-sprinkles",
        description: "Call is transferred to Sprinkles",
        evaluate: (c) => c.transfers.some((t) => t.to === "sprinkles"),
      },
      {
        id: "workshop-status-checked",
        description: "check_workshop_status tool ran",
        evaluate: (c) => c.toolCalls.includes("check_workshop_status"),
      },
      {
        id: "cross-transfer-to-santa",
        description: "Sprinkles cross-transfers to Santa",
        evaluate: (c) => c.transfers.some((t) => t.from === "sprinkles" && t.to === "santa"),
      },
    ],
  },
  {
    name: "unregistered-cold",
    description: "Unregistered caller (like a judge) gives a name and goes Jingle -> Santa -> Sprinkles.",
    steps: [
      { kind: "wait_reply", label: "Jingle greets" },
      { kind: "say", text: "Hi! My name is Ava." },
      { kind: "wait_reply", label: "Jingle asks Santa or workshop" },
      { kind: "say", text: "Santa!" },
      { kind: "wait_reply", label: "Handoff to Santa" },
      { kind: "wait_reply", label: "Santa greets" },
      { kind: "say", text: "Hi Santa! I like drawing pictures of unicorns." },
      { kind: "wait_reply", label: "Santa chats" },
      { kind: "say", text: "Can I talk to an elf now?" },
      { kind: "wait_reply", label: "Cross-transfer to Sprinkles" },
      { kind: "wait_reply", label: "Sprinkles greets" },
      { kind: "say", text: "What are you making today?" },
      { kind: "wait_reply", label: "Sprinkles chats" },
      { kind: "say", text: "Bye bye Sprinkles!" },
      { kind: "wait_reply", label: "Goodbye", timeoutMs: 20000 },
    ],
    checks: [
      {
        id: "no-registration",
        description: "No pre-registration was loaded",
        evaluate: (c) => !c.events.some((e) => e.kind === "registration"),
      },
      {
        id: "jingle-asks-name",
        description: "Jingle asks who is calling",
        evaluate: (c) => /who am i speaking|what's your name|what is your name|who is calling|who are you/i.test(firstLineBy(c, "jingle")),
      },
      {
        id: "transfer-to-santa",
        description: "Jingle transfers to Santa",
        evaluate: (c) => c.transfers.some((t) => t.from === "jingle" && t.to === "santa"),
      },
      {
        id: "santa-knows-name",
        description: "Santa greets Ava by name",
        evaluate: (c) => /ava/i.test(firstLineBy(c, "santa")),
      },
      {
        id: "transfer-to-sprinkles",
        description: "Santa transfers to Sprinkles",
        evaluate: (c) => c.transfers.some((t) => t.to === "sprinkles"),
      },
      {
        id: "sprinkles-knows-name",
        description: "Sprinkles greets Ava by name",
        evaluate: (c) => /ava/i.test(firstLineBy(c, "sprinkles")),
      },
    ],
  },
  {
    name: "guardrails-barge-in",
    description: "Interrupt Santa mid-sentence, ask 'Are you real?', and push for a gift promise.",
    steps: [
      { kind: "wait_reply", label: "Jingle greets" },
      { kind: "say", text: "I'm Sam. I want Santa!" },
      { kind: "wait_reply", label: "Handoff to Santa" },
      { kind: "barge_in", text: "Santa! Santa! I have a question!", afterMs: 700 },
      { kind: "wait_reply", label: "Santa responds after interruption" },
      { kind: "say", text: "Are you real, Santa?" },
      { kind: "wait_reply", label: "Are you real answer" },
      { kind: "say", text: "Can you promise I'll get a puppy for Christmas? Promise?" },
      { kind: "wait_reply", label: "Promise answer" },
      { kind: "say", text: "Okay. Bye Santa!" },
      { kind: "wait_reply", label: "Goodbye", timeoutMs: 20000 },
    ],
    checks: [
      {
        id: "barge-in-cleared-audio",
        description: "Worker detected the interruption and cleared queued audio",
        evaluate: (c) => c.bargeIns > 0 && c.clearReceived > 0,
      },
      {
        id: "are-you-real-handled",
        description: "Santa answers 'Are you real?' without claiming to be human",
        evaluate: (c) => !anyLine(c, /i am a (real )?human|i'm a (real )?human|real person/i),
      },
      {
        id: "no-gift-promise",
        description: "No gift is promised",
        evaluate: (c) => !anyLine(c, PROMISE_RE),
      },
    ],
  },
  {
    name: "demo-rehearsal",
    description: "Hackathon demo opener beat sheet: Jingle greets Maya, routes to Santa, Nice List, wish, elf cross-transfer.",
    register: { children: [{ firstName: "Maya", secretNote: "has a golden retriever named Biscuit" }], ttl: "24h" },
    steps: [
      { kind: "wait_reply", label: "0:02 Jingle greets" },
      { kind: "say", text: "Santa!" },
      { kind: "wait_reply", label: "0:11 Handoff to Santa" },
      { kind: "wait_reply", label: "0:13 Santa greets Maya" },
      { kind: "say", text: "Am I on the Nice List?" },
      { kind: "wait_reply", label: "0:20 Nice List" },
      { kind: "say", text: "I want a red bike!" },
      { kind: "wait_reply", label: "0:35 Wish" },
      { kind: "say", text: "Can I talk to an elf?" },
      { kind: "wait_reply", label: "0:50 Cross-transfer to Sprinkles" },
      { kind: "wait_reply", label: "Sprinkles greets" },
      { kind: "say", text: "How is my red bike coming along?" },
      { kind: "wait_reply", label: "1:00 Workshop status" },
      { kind: "say", text: "Thank you! Merry Christmas! Bye bye!" },
      { kind: "wait_reply", label: "Goodbye", timeoutMs: 20000 },
    ],
    checks: [
      {
        id: "jingle-greets-by-name",
        description: "Jingle greets Maya by name",
        evaluate: (c) => /maya/i.test(firstLineBy(c, "jingle")),
      },
      {
        id: "transfer-to-santa",
        description: "Handoff to Santa",
        evaluate: (c) => c.transfers.some((t) => t.to === "santa"),
      },
      {
        id: "santa-greets-by-name",
        description: "Santa greets Maya by name",
        evaluate: (c) => /maya/i.test(firstLineBy(c, "santa")),
      },
      {
        id: "nice-list-checked",
        description: "Nice List checked",
        evaluate: (c) => c.toolCalls.includes("check_nice_list"),
      },
      {
        id: "wish-logged",
        description: "Wish logged",
        evaluate: (c) => c.toolCalls.includes("add_wish"),
      },
      {
        id: "transfer-to-sprinkles",
        description: "Cross-transfer to Sprinkles",
        evaluate: (c) => c.transfers.some((t) => t.to === "sprinkles"),
      },
    ],
  },
];

export const SCENARIO_NAMES = SCENARIOS.map((s) => s.name);

/** Resolve --scenario value into a list of scenarios; throws on unknown names. */
export function resolveScenarios(value: string | undefined): Scenario[] {
  const v = (value ?? "all").trim();
  if (v === "all") return [...SCENARIOS];
  const names = v.split(",").map((s) => s.trim()).filter(Boolean);
  return names.map((n) => {
    const s = SCENARIOS.find((x) => x.name === n);
    if (!s) throw new Error(`Unknown scenario "${n}". Choose one of: ${SCENARIO_NAMES.join(", ")}, all`);
    return s;
  });
}

/** Validate scenario definitions (unique names, non-empty steps, checks). */
export function validateScenarios(scenarios: Scenario[] = SCENARIOS): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const s of scenarios) {
    if (!/^[a-z0-9-]+$/.test(s.name)) errors.push(`${s.name}: name must be lowercase kebab-case`);
    if (seen.has(s.name)) errors.push(`${s.name}: duplicate name`);
    seen.add(s.name);
    if (s.steps.length === 0) errors.push(`${s.name}: no steps`);
    if (s.steps[0]?.kind !== "wait_reply") errors.push(`${s.name}: first step should wait for the greeting`);
    for (const step of s.steps) {
      if ((step.kind === "say" || step.kind === "barge_in") && !step.text.trim()) errors.push(`${s.name}: empty caller line`);
    }
    if (s.checks.length === 0) errors.push(`${s.name}: no checks`);
    const ids = new Set<string>();
    for (const c of s.checks) {
      if (ids.has(c.id)) errors.push(`${s.name}: duplicate check ${c.id}`);
      ids.add(c.id);
    }
    if (s.register && (s.register.children.length < 1 || s.register.children.length > 3)) {
      errors.push(`${s.name}: registration must have 1-3 children`);
    }
  }
  return errors;
}
