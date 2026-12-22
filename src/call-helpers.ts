import type { PersonaId } from "./call-card";

export const CALLER_GOODBYE_RE = /\b(bye|goodbye|good bye|gotta go|have to go)\b/i;
export const SPOKEN_GOODBYE_RE = /\b(bye|goodbye|good bye|sweet dreams|see you|talk (to you )?soon|call back anytime)\b/i;

const SPOKEN_HANDOFF_RE =
  /\b(let me (get|grab|fetch|pass|put|connect|transfer|send|hand)|i'?ll (get|grab|fetch|pass|put|connect|transfer|send|hand)|i am (passing|putting|connecting|transferring|sending|handing)|i'?m (passing|putting|connecting|transferring|sending|handing)|hang on|hold on|one (sparkly )?second|pass(ing)? you (over|through|to)|put(ting)? you (through|on)|connect(ing)? you (to|with)|transfer(ring)? you (to|over)|send(ing)? you (over|up|down|to)|click)\b/i;

const CALLER_WANTS_SANTA_RE =
  /\b((talk|speak) (to|with)|put me (through|on) (to|with)?|connect me (to|with)|transfer me to|get me|get|where'?s|when is|when'?s)\s+(santa|the big guy)\b|\bwant(ed)? (to (talk|speak) (to|with) )?santa\b|\bsanta\b.*\b(coming on|on the line|please|right now)\b|^\s*(to\s+)?santa(\s+claus)?\s*[.!?]*$/i;

const CALLER_WANTS_SPRINKLES_RE =
  /\b((talk|speak) (to|with)|put me (through|on) (to|with)?|connect me (to|with)|transfer me to|visit|go to|get me|get)\s+(sprinkles|the workshop|workshop|an? elf|the elves|elves)\b|\bwant(ed)? (to (talk|speak) (to|with) )?(sprinkles|the workshop|workshop|an? elf|the elves|elves)\b|^\s*(to\s+)?(sprinkles|the workshop|workshop|elves?)\s*[.!?]*$/i;

/**
 * Safety net for when the LLM promises a handoff in speech ("Let me get Santa,
 * click.") or the caller explicitly asks Jingle for Santa/Sprinkles without the
 * model emitting a transfer_to tool call.
 */
export function detectFallbackTransfer(
  currentPersona: PersonaId,
  callerText: string | undefined,
  spoken: string,
): { persona: PersonaId; reason: string } | null {
  const s = spoken.trim();
  if (s && SPOKEN_HANDOFF_RE.test(s)) {
    const mentionsSanta = /\bsanta\b/i.test(s);
    const mentionsSprinkles = /\b(sprinkles|workshop)\b/i.test(s);
    if (mentionsSanta && !mentionsSprinkles && currentPersona !== "santa") {
      return { persona: "santa", reason: "spoken_handoff_fallback" };
    }
    if (mentionsSprinkles && !mentionsSanta && currentPersona !== "sprinkles") {
      return { persona: "sprinkles", reason: "spoken_handoff_fallback" };
    }
  }
  if (currentPersona === "jingle" && callerText) {
    const wantsSanta = CALLER_WANTS_SANTA_RE.test(callerText);
    const wantsSprinkles = CALLER_WANTS_SPRINKLES_RE.test(callerText);
    if (wantsSanta && !wantsSprinkles) {
      return { persona: "santa", reason: "caller_request_fallback" };
    }
    if (wantsSprinkles && !wantsSanta) {
      return { persona: "sprinkles", reason: "caller_request_fallback" };
    }
  }
  return null;
}

/**
 * Decide whether finishWithGoodbye needs to speak a fallback farewell.
 * When the model already spoke a goodbye in the active turn (including during
 * max_duration or silence_goodbye cues), we must NOT speak a second farewell.
 */
export function shouldSpeakFallbackFarewell(spokenInTurn: string | null | undefined): boolean {
  return !Boolean(spokenInTurn && spokenInTurn.trim());
}
