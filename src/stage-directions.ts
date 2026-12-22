/**
 * Remove bracketed stage directions that ElevenLabs would read awkwardly, such
 * as "[page flip]" or "[calls end_call]", while keeping short audio tags like
 * "[laughs]". Brackets can be split across streamed tokens, so an unclosed
 * "[" is carried over to the next token.
 */
export function stripStageDirections(
  token: string,
  carry: { text: string },
): { text: string; carry: { text: string } } {
  let input = carry.text + token;
  let out = "";
  for (;;) {
    const open = input.indexOf("[");
    if (open < 0) {
      out += input;
      return { text: out, carry: { text: "" } };
    }
    const close = input.indexOf("]", open);
    if (close < 0) {
      out += input.slice(0, open);
      const rest = input.slice(open);
      // Give up carrying if the bracket never closes within a reasonable span.
      if (rest.length > 40) return { text: out + rest, carry: { text: "" } };
      return { text: out, carry: { text: rest } };
    }
    out += input.slice(0, open);
    const inner = input.slice(open + 1, close).trim();
    if (isAudioTag(inner)) out += "[" + inner + "]";
    input = input.slice(close + 1);
  }
}

const AUDIO_TAGS = new Set([
  "laughs", "laughing", "chuckles", "giggles", "warmly", "excited", "gasps", "gasp", "whispers", "whispering",
  "sighs", "curious", "surprised", "happy", "cheerful", "gently", "softly", "playful", "playfully", "amazed",
  "delighted", "proud", "mysteriously", "singing", "yawns",
]);

export function isAudioTag(inner: string): boolean {
  const t = inner.toLowerCase();
  if (AUDIO_TAGS.has(t)) return true;
  // Short descriptive tags of one or two words without tool/sound words.
  if (/call|tool|sound|flip|chime|bell|transfer|end|pause|music|effect/.test(t)) return false;
  return /^[a-z]+( [a-z]+)?$/.test(t) && t.length <= 20;
}
