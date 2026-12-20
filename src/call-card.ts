/**
 * The North Pole Call Card: shared per-call state that every persona reads and
 * writes, so children never have to repeat themselves across handoffs.
 *
 * Privacy: the card lives only in the call's Durable Object memory for the
 * duration of the call. It holds a first name at most, and anything that looks
 * like personal information (addresses, phone numbers, emails, schools) is
 * scrubbed before it is stored.
 */

export type PersonaId = "jingle" | "santa" | "sprinkles";
export const PERSONAS: readonly PersonaId[] = ["jingle", "santa", "sprinkles"];

export function isPersonaId(value: unknown): value is PersonaId {
  return typeof value === "string" && (PERSONAS as readonly string[]).includes(value);
}

export interface Wish {
  item: string;
  notes?: string;
}

export interface WorkshopCheck {
  item: string;
  stage: string;
}

export interface TranscriptEntry {
  speaker: PersonaId | "caller";
  text: string;
}

/** A child registered by a parent in the pre-registration portal. */
export interface RegisteredChildInfo {
  firstName: string;
  secretNote?: string;
}

export interface CallCard {
  childName: string | null;
  /** "Santa's secret note" for the active child, from parental pre-registration. */
  secretNote: string | null;
  /** Children registered for this calling number (empty when not pre-registered). */
  registeredChildren: RegisteredChildInfo[];
  currentPersona: PersonaId;
  visitedPersonas: PersonaId[];
  routeChosen: "santa" | "workshop" | null;
  wishes: Wish[];
  niceListChecked: boolean;
  niceListNote: string | null;
  workshopChecks: WorkshopCheck[];
  funFacts: string[];
  /** Recent spoken turns, used to brief the next persona after a handoff. */
  transcript: TranscriptEntry[];
}

export const MAX_TRANSCRIPT_ENTRIES = 24;
export const MAX_WISHES = 12;
export const MAX_FUN_FACTS = 12;

export function createCallCard(): CallCard {
  return {
    childName: null,
    secretNote: null,
    registeredChildren: [],
    currentPersona: "jingle",
    visitedPersonas: ["jingle"],
    routeChosen: null,
    wishes: [],
    niceListChecked: false,
    niceListNote: null,
    workshopChecks: [],
    funFacts: [],
    transcript: [],
  };
}

// ---------------------------------------------------------------------------
// Privacy scrubbing
// ---------------------------------------------------------------------------

const PII_PATTERNS: RegExp[] = [
  /[\w.+-]+@[\w-]+\.[\w.]+/gi, // email
  /\+?\d[\d\s().-]{6,}\d/g, // phone numbers
  /\b\d{1,5}\s+(?:[a-z]+\s+){0,3}(?:street|st|avenue|ave|road|rd|lane|ln|drive|dr|court|ct|boulevard|blvd|way|place|pl)\b\.?/gi, // street address
  /\b\d{5}(?:-\d{4})?\b/g, // ZIP code
  /\b(?:[a-z]+\s+){0,3}(?:elementary|middle|high)?\s*school\b/gi, // school
];

/** Remove things that look like personal information from free text. */
export function scrubPII(text: string): string {
  let out = text;
  for (const pattern of PII_PATTERNS) out = out.replace(pattern, "[private]");
  return out.replace(/\s+/g, " ").trim();
}

function clean(text: unknown, maxLen: number): string {
  if (typeof text !== "string") return "";
  return scrubPII(text).slice(0, maxLen).trim();
}

/**
 * Keep only a first name (or nickname). Drops anything after the first word,
 * strips non-letter characters, and title-cases it.
 */
export function sanitizeFirstName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const first = raw.trim().split(/\s+/)[0] ?? "";
  const letters = first.replace(/[^\p{L}\p{M}'-]/gu, "").slice(0, 24);
  if (!letters || letters.includes("[") ) return null;
  return letters.charAt(0).toUpperCase() + letters.slice(1).toLowerCase();
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export function setChildName(card: CallCard, raw: unknown): string | null {
  const name = sanitizeFirstName(raw);
  if (name) {
    card.childName = name;
    attachRegisteredChild(card, name);
  }
  return card.childName;
}

function nameKey(n: string): string {
  return n.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * If the spoken name matches a pre-registered child (case-insensitive), use the
 * registered spelling and attach that child's secret note. A different name
 * (e.g. a sibling or friend) clears any previously attached note.
 */
export function attachRegisteredChild(card: CallCard, name: string): RegisteredChildInfo | null {
  if (card.registeredChildren.length === 0) return null;
  const key = nameKey(name);
  const match = card.registeredChildren.find((c) => nameKey(c.firstName) === key) ?? null;
  if (match) {
    card.childName = match.firstName;
    card.secretNote = match.secretNote ?? null;
  } else {
    card.secretNote = null;
  }
  return match;
}

/**
 * Hydrate the Call Card from a parental pre-registration.
 * One child: pre-fill name and note. Two or three: keep the list so Jingle can
 * ask which child is calling; the note attaches when set_child_name matches.
 */
export function applyRegistration(card: CallCard, children: RegisteredChildInfo[]): "none" | "single" | "multiple" {
  const cleaned = children
    .filter((c) => typeof c.firstName === "string" && c.firstName.trim())
    .slice(0, 3)
    .map((c) => (c.secretNote ? { firstName: c.firstName, secretNote: c.secretNote } : { firstName: c.firstName }));
  card.registeredChildren = cleaned;
  if (cleaned.length === 0) return "none";
  if (cleaned.length === 1) {
    card.childName = cleaned[0]!.firstName;
    card.secretNote = cleaned[0]!.secretNote ?? null;
    return "single";
  }
  return "multiple";
}

/** Joins registered names: "Maya or Leo" / "Maya, Leo, or Ava" */
export function formatNameChoices(children: RegisteredChildInfo[]): string {
  const names = children.map((c) => c.firstName);
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return names[0] + " or " + names[1];
  return names.slice(0, -1).join(", ") + ", or " + names[names.length - 1];
}

function normalizeItem(item: string): string {
  return item.toLowerCase().replace(/^(a|an|the|some)\s+/, "").replace(/[^\p{L}\p{N}\s]/gu, "").trim();
}

export function addWish(card: CallCard, item: unknown, notes?: unknown): { added: boolean; wish: Wish | null } {
  const cleanItem = clean(item, 80);
  if (!cleanItem || cleanItem === "[private]") return { added: false, wish: null };
  const cleanNotes = clean(notes, 120);
  const key = normalizeItem(cleanItem);
  const existing = card.wishes.find((w) => normalizeItem(w.item) === key);
  if (existing) {
    if (cleanNotes) existing.notes = cleanNotes;
    return { added: false, wish: existing };
  }
  const wish: Wish = cleanNotes ? { item: cleanItem, notes: cleanNotes } : { item: cleanItem };
  card.wishes.push(wish);
  if (card.wishes.length > MAX_WISHES) card.wishes.shift();
  return { added: true, wish };
}

export function addFunFact(card: CallCard, fact: unknown): boolean {
  const cleanFact = clean(fact, 100);
  if (!cleanFact || cleanFact === "[private]") return false;
  if (card.funFacts.some((f) => f.toLowerCase() === cleanFact.toLowerCase())) return false;
  card.funFacts.push(cleanFact);
  if (card.funFacts.length > MAX_FUN_FACTS) card.funFacts.shift();
  return true;
}

export function recordVisit(card: CallCard, persona: PersonaId): void {
  card.currentPersona = persona;
  if (!card.visitedPersonas.includes(persona)) card.visitedPersonas.push(persona);
  if (persona === "santa") card.routeChosen ??= "santa";
  if (persona === "sprinkles") card.routeChosen ??= "workshop";
}

export function addTranscript(card: CallCard, speaker: TranscriptEntry["speaker"], text: string): void {
  const cleanText = clean(text, 400);
  if (!cleanText) return;
  card.transcript.push({ speaker, text: cleanText });
  if (card.transcript.length > MAX_TRANSCRIPT_ENTRIES) card.transcript.shift();
}

// ---------------------------------------------------------------------------
// Nice List (always kind, never "naughty")
// ---------------------------------------------------------------------------

const KIND_NOTES = [
  "it says here you have been kind and helpful",
  "it says here you have a good heart",
  "it says here you try your best, and that counts for a lot",
  "it says here you make the people around you smile",
  "it says here you have been thoughtful to others",
];

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function checkNiceList(card: CallCard, name?: unknown): { onNiceList: true; name: string | null; note: string } {
  const given = sanitizeFirstName(name);
  if (given && !card.childName) card.childName = given;
  const who = card.childName;
  const note = KIND_NOTES[hashString((who ?? "friend").toLowerCase()) % KIND_NOTES.length] ?? KIND_NOTES[0]!;
  card.niceListChecked = true;
  card.niceListNote = note;
  return { onNiceList: true, name: who, note };
}

// ---------------------------------------------------------------------------
// Workshop status (playful stages, never a delivery promise)
// ---------------------------------------------------------------------------

export const WORKSHOP_STAGES: readonly string[] = [
  "the design is freshly drawn on the big blueprint table",
  "the elves are cutting and shaping the pieces",
  "it is on the painting table getting its colors",
  "it is waiting for a sprinkle of sparkles",
  "the elves are test-bouncing and play-testing it",
  "it is being wrapped with a very big bow (and far too much tape)",
];

/**
 * Playful, deterministic stage for an item. The stage is stable for the same
 * item on the same day and advances on later days, which makes callbacks fun.
 */
export function workshopStageFor(item: string, dayIndex: number): string {
  const idx = (hashString(normalizeItem(item) || "toy") + Math.max(0, Math.floor(dayIndex))) % WORKSHOP_STAGES.length;
  return WORKSHOP_STAGES[idx] ?? WORKSHOP_STAGES[0]!;
}

export function checkWorkshopStatus(
  card: CallCard,
  item: unknown,
  dayIndex: number,
): { item: string; stage: string; fromWishes: boolean } {
  let target = clean(item, 80);
  let fromWishes = false;
  if (!target && card.wishes.length > 0) {
    target = card.wishes[card.wishes.length - 1]!.item;
    fromWishes = true;
  }
  if (!target) target = "the surprise toy";
  const stage = workshopStageFor(target, dayIndex);
  const existing = card.workshopChecks.find((c) => normalizeItem(c.item) === normalizeItem(target));
  if (existing) existing.stage = stage;
  else card.workshopChecks.push({ item: target, stage });
  return { item: target, stage, fromWishes };
}

// ---------------------------------------------------------------------------
// Rendering for prompts
// ---------------------------------------------------------------------------

const PERSONA_LABEL: Record<PersonaId, string> = {
  jingle: "Jingle (switchboard elf)",
  santa: "Santa",
  sprinkles: "Sprinkles (workshop elf)",
};

export function personaLabel(p: PersonaId): string {
  return PERSONA_LABEL[p];
}

/** Human-readable summary of the Call Card, injected into every persona prompt. */
export function renderCallCard(card: CallCard): string {
  const lines: string[] = [];
  lines.push(`- Child's first name: ${card.childName ?? "unknown (not shared yet)"}`);
  if (card.registeredChildren.length > 1 && !card.childName) {
    lines.push(`- Pre-registered children on this calling number: ${card.registeredChildren.map((c) => c.firstName).join(", ")} (which child is calling is not confirmed yet)`);
  }
  if (card.secretNote && card.childName) {
    lines.push(`- Santa's secret note from ${card.childName}'s grown-up: "${card.secretNote}"`);
  }
  lines.push(`- Personas visited so far: ${card.visitedPersonas.map(personaLabel).join(", ")}`);
  lines.push(
    `- Wishes mentioned: ${
      card.wishes.length
        ? card.wishes.map((w) => (w.notes ? `${w.item} (${w.notes})` : w.item)).join("; ")
        : "none yet"
    }`,
  );
  lines.push(
    `- Nice List: ${card.niceListChecked ? `already checked, result was kind: "${card.niceListNote}"` : "not checked yet"}`,
  );
  lines.push(
    `- Workshop checks: ${
      card.workshopChecks.length ? card.workshopChecks.map((c) => `${c.item}: ${c.stage}`).join("; ") : "none yet"
    }`,
  );
  lines.push(`- Fun facts the child shared: ${card.funFacts.length ? card.funFacts.join("; ") : "none yet"}`);
  return lines.join("\n");
}

/** Recent conversation transcript for briefing the next persona. */
export function renderTranscript(card: CallCard, maxEntries = 12): string {
  const recent = card.transcript.slice(-maxEntries);
  if (recent.length === 0) return "(nothing said yet)";
  return recent
    .map((e) => `${e.speaker === "caller" ? "Caller" : personaLabel(e.speaker)}: ${e.text}`)
    .join("\n");
}
