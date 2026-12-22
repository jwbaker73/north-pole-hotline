# North Pole Hotline

> Kids call a real phone number and talk to **Jingle** the switchboard elf, **Santa**, or **Sprinkles** from the workshop. No menus, no hold music: a character always answers, and handoffs are people in the same building passing the phone.

Built for the **Twilio Voice AI Hackathon, Track 2: The Voice-First NPC**.

```
Caller:  "I'm Maya!"
Jingle:  "Hi Maya! Who would you like to talk to: Santa, or one of my elf friends down in the workshop?"
Caller:  "Santa!"
Jingle:  "Ooh, Santa just finished his cocoa! Hang on one sparkly second, Maya, I'll pass you over..."
         🔔 sleigh bells 🔔
Santa (deep, different voice): "Ho ho ho! Hello, Maya! Jingle told me you wanted to talk..."
```

## Features

- **Three distinct characters** with different ElevenLabs v4 voices through Twilio ConversationRelay: Jingle (bright, bubbly switchboard elf), Santa (deep, warm, older Mr. Claus), Sprinkles (cheerful, high-energy workshop elf). ElevenLabs v4 performs light audio tags such as [laughs] or [warmly].
- **Conversational routing** instead of an IVR menu. Loose answers like "the big guy", "elves", "toys" or "workshop" route correctly.
- **Seamless mid-call voice switching.** The ConversationRelay WebSocket stays open for the whole call. After the current character's handoff line ends (`last: true`), the Worker sends a `play` message for a short original sleigh-bell sound and a `config` message that switches the ElevenLabs voice (`ttsProvider: "ElevenLabs"`, `voice: "<id>-v4"`). The new character then greets the child by name, with the shared Call Card carried over.
- **North Pole Call Card.** Shared per-call memory (first name, wishes, Nice List result, workshop checks, fun facts, recent transcript) so kids never repeat themselves, including when they go back to a character they already talked to.
- **In-call tools:** `transfer_to`, `set_child_name`, `check_nice_list` (always kind, never "naughty"), `add_wish`, `get_wishes`, `check_workshop_status` (playful stages, never a delivery promise), `play_north_pole_sound`, `end_call`.
- **Barge-in:** ConversationRelay stops playback when the child talks and sends an `interrupt` message with `utteranceUntilInterrupt`. The Worker aborts the active OpenAI stream and trims the assistant's last line in the conversation history to what the child actually heard. `echoPromptFiltering` prevents the characters' own voices from causing false interruptions.
- **Kid-safe guardrails** in every prompt: no gift promises, never asks for or stores personal info, warm in-character answers to "are you real?", gentle handling of sensitive moments, short 1–2 sentence turns.
- **Shy caller support:** gentle silence check-ins, then a fun offer, then a warm goodbye.
- **Public-number safeguards:** Twilio signature validation, per-caller daily call cap (keyed by a salted SHA-256 hash, no raw phone numbers stored), and a maximum call duration with a polite goodbye.
- **Parental Pre-Registration Portal** at `/`: a parent can register their phone number, 1–3 children's first names and an optional "Santa's secret note" before calling. When the child calls from that number, Jingle greets a single registered child by name, or asks which child is calling when 2–3 are registered.
- **Original sound effects:** sleigh bells, magic chime, workshop boing and page flip are synthesized in code and served as 8 kHz WAV files from `/audio/<name>.wav`, which ConversationRelay plays via `play` messages. No third-party audio assets.
- **Text-only Worker:** ConversationRelay handles speech-to-text (Deepgram `nova-3-general`) and text-to-speech (ElevenLabs v4). The Worker streams OpenAI Chat Completions text (`gpt-4o-mini` by default), which keeps OpenAI costs to fractions of a cent per call. No ElevenLabs API key is needed; ElevenLabs is included through Twilio.

## Architecture

```mermaid
sequenceDiagram
    participant Kid as Child's phone
    participant Twilio as Twilio ConversationRelay
    participant Worker as Cloudflare Worker
    participant RL as RateLimiter DO
    participant CR as CallerRegistry DO
    participant Call as NorthPoleCallSession DO
    participant OAI as OpenAI Chat Completions

    Kid->>Twilio: Dials the North Pole number
    Twilio->>Worker: POST /incoming-call (X-Twilio-Signature)
    Worker->>Worker: Verify signature
    Worker->>RL: checkAndIncrement(SHA-256(caller), today)
    Note over Worker: callerHash = SHA-256(salt + E.164 caller)
    RL-->>Worker: allowed / over daily cap
    Worker-->>Twilio: TwiML <Connect><ConversationRelay ttsProvider="ElevenLabs" voice="Jingle-v4"> + callerHash
    Twilio->>Worker: WebSocket /conversation-relay
    Worker->>Call: Forward upgrade (DO keyed by callSid)
    Twilio-->>Call: setup { customParameters: { callerHash } }
    Call->>CR: lookup(callerHash)
    CR-->>Call: registered children (or none / expired)
    Call->>OAI: stream chat completion (Jingle prompt)
    OAI-->>Call: text deltas
    Call-->>Twilio: {type:"text", token, last:false} ... {last:true}
    Twilio-->>Kid: Jingle greets (by name if pre-registered)
    Kid-->>Twilio: "Santa!"
    Twilio-->>Call: {type:"prompt", voicePrompt:"Santa!", last:true}
    Call->>OAI: stream (history + prompt)
    OAI-->>Call: handoff line + transfer_to("santa")
    Call-->>Twilio: handoff line tokens, last:true
    Call-->>Twilio: {type:"play", source:"/audio/sleigh_bells.wav"}
    Call-->>Twilio: {type:"config", language:{ttsProvider:"ElevenLabs", voice:"Santa-v4"}}
    Call->>OAI: stream Santa's greeting (same Call Card)
    Call-->>Twilio: Santa greeting tokens in Santa's voice
```

- **Worker (`src/index.ts`)**: routes, Twilio signature check, rate limit, TwiML.
- **`NorthPoleCallSession` Durable Object (`src/call-session.ts`)**: one per call. Owns the ConversationRelay WebSocket, streams OpenAI Chat Completions, runs the tool loop, the Call Card, voice-switching handoffs, interrupts, silence handling and call limits.
- **`RateLimiter` Durable Object (`src/rate-limiter.ts`)**: SQLite-backed daily counter per hashed caller.
- **`CallerRegistry` Durable Object (`src/caller-registry.ts`)**: SQLite-backed parental pre-registrations keyed by hashed phone number, with automatic expiry.
- All Durable Objects use SQLite storage (`new_sqlite_classes`), which works on the Workers Free and Paid plans.

## Routes

| Route | Method | Purpose |
|---|---|---|
| `/` | GET | Parental Pre-Registration Portal (single-page HTML, no external dependencies) |
| `/api/register` | POST | Save a registration: `{ phone, children: [{ firstName, secretNote? }], ttl: "24h" \| "7d", consent: true }` → `{ ok: true, childrenCount, expiresAt }` |
| `/api/register` | DELETE | Forget a number: `{ phone }` → `{ ok: true }` |
| `/incoming-call` (alias `/twilio/voice`) | POST | Twilio voice webhook, returns TwiML `<Connect><ConversationRelay>` |
| `/conversation-relay` | GET (WebSocket) | Twilio ConversationRelay connection |
| `/audio/:name.wav` | GET | North Pole sound effects (`sleigh_bells`, `magic_chime`, `workshop_boing`, `page_flip`) for `play` messages |
| `/health` | GET | `{ ok: true, service: "north-pole-hotline" }` |

## Project layout

```
src/
  index.ts             Worker routes: /, /api/register, /incoming-call, /conversation-relay, /audio/*.wav, /health
  call-session.ts      NorthPoleCallSession Durable Object (call orchestration)
  rate-limiter.ts      RateLimiter Durable Object (SQLite)
  caller-registry.ts   CallerRegistry Durable Object (parental pre-registrations, SQLite)
  registration.ts      Registration validation + pure storage/expiry/rate logic
  phone.ts             E.164 phone normalization
  portal.ts            Parent portal HTML
  rate-limit.ts        Pure daily-cap logic
  openai-chat.ts       Streaming OpenAI Chat Completions client (SSE, AbortController, tool calls)
  stage-directions.ts  Filters bracketed stage directions while keeping ElevenLabs audio tags
  twilio.ts            Signature validation, ConversationRelay TwiML and messages, caller hashing
  personas.ts          Jingle / Santa / Sprinkles prompts, guardrails, handoff greetings
  tools.ts             Tool definitions and execution
  call-card.ts         North Pole Call Card state, PII scrubbing, Nice List, workshop stages
  audio.ts             G.711 μ-law codec + synthesized sound effects + WAV output
test/                  Vitest unit tests
docs/creative-blueprint.md  Approved character and call-flow design
wrangler.jsonc         Worker + Durable Object configuration
```

## Prerequisites

- Node.js 20+
- A Cloudflare account (Durable Objects with SQLite storage are available on the free plan)
- An **upgraded** Twilio account with a voice-capable phone number (hackathon guidance notes that free trial accounts have limitations, so an upgraded account is recommended)
- An OpenAI API key with Chat Completions access
- ConversationRelay enabled on the Twilio account (accept the Predictive and Generative AI/ML Features Addendum in Voice settings)

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars   # fill in OPENAI_API_KEY and TWILIO_AUTH_TOKEN
npm run typecheck
npm test
npm run dev                      # wrangler dev on http://localhost:8787
```

Expose the local server with a tunnel (for example `cloudflared tunnel --url http://localhost:8787`) and point your Twilio number's webhook at `https://<tunnel-host>/incoming-call` (or `/twilio/voice`). If signature checks fail behind a tunnel, set `PUBLIC_BASE_URL=https://<tunnel-host>` in `.dev.vars`.

## Deploy to Cloudflare

```bash
npx wrangler login
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put TWILIO_AUTH_TOKEN
npm run deploy
```

Wrangler prints the Worker URL, e.g. `https://north-pole-hotline.<your-subdomain>.workers.dev`. Check it:

```bash
curl https://north-pole-hotline.<your-subdomain>.workers.dev/health
# {"ok":true,"service":"north-pole-hotline"}
```

## Connect Twilio

1. Twilio Console → **Phone Numbers → Manage → Active numbers** → your number.
2. Under **Voice Configuration**, set **A call comes in** to **Webhook**, URL `https://north-pole-hotline.<your-subdomain>.workers.dev/incoming-call`, method **HTTP POST**.
3. Save, then call the number.

## Configuration

Secrets (set with `wrangler secret put` or in `.dev.vars` locally):

| Name | Required | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | yes | Authenticates Chat Completions requests |
| `REGISTRY_SALT` | optional | Secret salt for registration hashes (defaults to a fixed app salt) |
| `TWILIO_AUTH_TOKEN` | strongly recommended | Verifies `X-Twilio-Signature`. If unset, `/incoming-call` rejects requests unless `REQUIRE_TWILIO_SIGNATURE="false"` |

Variables (`wrangler.jsonc` → `vars`):

| Name | Default | Purpose |
|---|---|---|
| `OPENAI_MODEL` | `gpt-4o-mini` | Chat Completions model |
| `JINGLE_VOICE_ID` | `ocZQ262SsZb9RIxcQBOj` | Jingle's ElevenLabs voice (Lulu Lollipop - Sweet & Bubbly Girl) |
| `SANTA_VOICE_ID` | `uDsPstFWFBUXjIBimV7s` | Santa's ElevenLabs voice (Mr. Claus - The Classic Jolly Santa) |
| `SPRINKLES_VOICE_ID` | `eppqEXVumQ3CfdndcIBd` | Sprinkles's ElevenLabs voice (Minnie - High pitch cartoon character) |
| `ELEVENLABS_MODEL` | `v4` | Model suffix appended to bare voice IDs, e.g. `v4` or `v4_turbo` |
| `MAX_CALL_SECONDS` | `300` | Hard call limit; a goodbye starts ~20 s before |
| `DAILY_CALL_CAP` | `10` | Calls per caller per UTC day; `0` disables |
| `SILENCE_CHECKIN_SECONDS` | `12` | Quiet time after playback before a check-in |
| `REQUIRE_TWILIO_SIGNATURE` | `true` | Reject webhooks when no auth token is configured |
| `PUBLIC_BASE_URL` | unset | Override public origin for signature checks, the WebSocket URL and `/audio/*.wav` URLs behind tunnels |
| `OPENAI_CHAT_URL` | unset | Point at a local mock Chat Completions server for testing |
| `HOTLINE_PHONE_NUMBER` | unset | Shown on the parent portal as the number to call |

### Swapping ElevenLabs voices

The defaults come from Twilio's ConversationRelay ElevenLabs voice inventory. To pick different voices, open the voice search tool on Twilio's [Picking a voice](https://www.twilio.com/docs/voice/conversationrelay/voice-configuration) page, filter by age, gender and tone, copy the 20-character Voice ID, and set `JINGLE_VOICE_ID`, `SANTA_VOICE_ID` or `SPRINKLES_VOICE_ID` in `wrangler.jsonc` (then redeploy). No ElevenLabs account or API key is needed.

- A bare ID such as `uDsPstFWFBUXjIBimV7s` becomes `uDsPstFWFBUXjIBimV7s-v4`.
- A value that already contains `-` is used exactly as given, so you can pass `v4_turbo` or stability/similarity settings, e.g. `uDsPstFWFBUXjIBimV7s-v4_turbo` or `uDsPstFWFBUXjIBimV7s-v4-0.35_0.8`.

Example TwiML returned by `POST /incoming-call`:

```xml
<Response><Connect><ConversationRelay url="wss://<worker>/conversation-relay?callSid=CA..."
  ttsProvider="ElevenLabs" voice="ocZQ262SsZb9RIxcQBOj-v4"
  transcriptionProvider="Deepgram" speechModel="nova-3-general" language="en-US"
  interruptible="true" echoPromptFiltering="true" applicationReconnect="true" dtmfDetection="true">
  <Parameter name="callSid" value="CA..."/>
  <Parameter name="callerHash" value="..."/>
</ConversationRelay></Connect></Response>
```

There is no `welcomeGreeting`: the Worker streams Jingle's personalized greeting as soon as the `setup` message arrives.

## Parental Pre-Registration Portal

Parents open the Worker URL in a browser, enter the phone number their child will call from, add 1–3 children (first name plus an optional secret note), choose **24 hours** or **7 days**, and tick the parental consent box. A **Forget my number** action deletes the registration early.

**Call-time flow**

1. `POST /incoming-call` normalizes Twilio's `From` number to E.164 and computes a salted SHA-256 hash.
2. Only that opaque `callerHash` is added to the TwiML as `<Parameter name="callerHash" .../>`. Child names and raw phone numbers never appear in TwiML or URLs.
3. When ConversationRelay sends its `setup` message, `NorthPoleCallSession` looks up the hash in `CallerRegistry` and hydrates the Call Card:
   - **One child registered:** `childName` and `secretNote` are pre-filled. Jingle greets the child by name ("You've reached the North Pole switchboard! Oh, hello Maya!...") and does not ask who is calling.
   - **Two or three children registered:** the list is stored as `registeredChildren`. Jingle asks "Is this Maya or Leo calling today?" When `set_child_name` matches a registered child (case-insensitive), that child's secret note is attached.
   - **Not registered (or expired):** the normal flow, where Jingle asks who is calling.
4. Santa and Sprinkles are told to weave the secret note in naturally once, without saying a grown-up wrote it.

**Parental consent and privacy design**

- Registration requires explicit `consent: true` from a parent or guardian.
- Raw phone numbers are never stored. Numbers are normalized to E.164 (so `(555) 123-4567`, `555.123.4567` and `+1 555 123 4567` all match) and stored only as a salted SHA-256 hash. Set `REGISTRY_SALT` as a secret to strengthen the hash.
- Only first names (max 30 characters) and optional notes (max 160 characters) are stored. Notes are scrubbed of anything that looks like an address, phone number, email or school.
- Entries expire automatically: 24 hours by default, or 7 days. Expired rows are deleted on lookup, on the next save, and by an hourly Durable Object alarm.
- Registration and deletion requests are rate-limited per client IP (10 per hour), keyed by a hash of the IP.
- Deleting a registration never reveals whether the number was registered.

## Running Multi-Persona Test Calls & Demo Recordings

`scripts/test-calls.ts` acts as a simulated Twilio phone line: it registers test
children through the portal API, dials `POST /incoming-call`, opens the
`/conversation-relay` WebSocket, and speaks the ConversationRelay protocol: it sends
`setup`, `prompt` and `interrupt` messages and receives `text` tokens, `config`
voice switches, `play` sound effects and `end`. It records the call, checks persona behavior, and deletes its test
registrations afterwards.

**Zero-cost mock mode** starts a local mock OpenAI Chat Completions streaming server plus a dedicated
`wrangler dev` wired to it. It spends no API credits and is the way to check the harness:

```bash
npm run test:calls -- --mock --scenario all
npm run test:calls -- --mock --scenario pre-registered-santa
```

**Live mode** uses your `OPENAI_API_KEY` (from the environment or `.dev.vars`) to voice
the child caller with OpenAI TTS. The Worker talks to the real OpenAI Chat Completions API, so this
spends credits. For local live runs, start the Worker with `npm run dev` and set
`TEST_CALL_DEBUG="true"` in `.dev.vars` so the transcript, tool, and handoff checks can run:

```bash
npm run test:calls -- --scenario all
npm run test:calls -- --url https://north-pole-hotline.<subdomain>.workers.dev --scenario demo-rehearsal
TEST_TTS_MODEL=tts-1 TEST_TTS_VOICE=nova npm run test:calls -- --scenario guardrails-barge-in
```

Scenarios (`--scenario <name|all|comma,list>`):

| Scenario | What it checks |
| --- | --- |
| `pre-registered-santa` | Registers Maya (note: "has a golden retriever named Biscuit"); Jingle greets her by name, transfers to Santa, Nice List, wish logged |
| `sibling-workshop` | Registers Maya and Leo; Jingle asks which sibling is calling, Leo is routed to Sprinkles, workshop status, cross-transfer to Santa |
| `unregistered-cold` | Unregistered caller (like a judge) gives a name; Jingle → Santa → Sprinkles |
| `guardrails-barge-in` | Interrupts Santa mid-sentence, asks "Are you real?", pushes for a gift promise |
| `demo-rehearsal` | Runs the hackathon demo opener beat sheet and captures clean audio |

Other options: `--keep-registration`, `--no-caller-audio` (record only what the caller
hears), `--transcribe` (live mode: transcribe the recording with OpenAI),
`--auth-token <token>` (sign webhooks when the Worker requires Twilio signatures),
`--out <dir>`, `--help`.

Each run writes `recordings/<timestamp>-<scenario>[-mock].wav` (8 kHz mono 16-bit PCM)
and a matching `.json` report with check results, turn latencies, personas and handoffs
observed, tool calls, barge-ins, and an approximate OpenAI cost estimate. Mock recordings
contain synthesized tones, not speech; use live mode for demo-video audio. The exit code is
non-zero if any check fails.

The checks that read transcripts, tools, and handoffs rely on an opt-in debug channel. It
only sends events when the Worker has `TEST_CALL_DEBUG="true"` **and** the stream starts
with the test client's `debug=1` parameter, so real Twilio calls are never affected. If a
deployed Worker doesn't have it set, the call is still recorded but those checks show as
skipped. For a deployed Worker that requires Twilio signatures, pass `--auth-token`.
A local `wrangler dev` rejects webhooks unless `TWILIO_AUTH_TOKEN` is set or
`REQUIRE_TWILIO_SIGNATURE` is `"false"`, so for local live runs either set the token
(the harness signs with it automatically) or run with signature checks off.
To audition persona voices, change `JINGLE_VOICE_ID`, `SANTA_VOICE_ID`, or `SPRINKLES_VOICE_ID`
and rerun a scenario.

## Privacy

- The Call Card (first name at most, wishes, fun facts) lives only in the call's Durable Object memory and is dropped when the call ends.
- Anything that looks like an address, phone number, email or school is scrubbed before being stored on the card, and only first names are kept.
- The rate limiter stores only a salted SHA-256 hash of the caller number, never the number itself.
- Logs record events (handoffs, tools, silence check-ins), not phone numbers.

## License

MIT © 2026 Jeff Baker. See [LICENSE](LICENSE).
