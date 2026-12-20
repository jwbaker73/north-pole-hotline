import { describe, expect, it } from "vitest";
import {
  buildSayHangupTwiml,
  buildStreamTwiml,
  computeTwilioSignature,
  escapeXml,
  hashCaller,
  mediaStreamUrl,
  signatureUrlCandidates,
  timingSafeEqual,
  twilioClearMessage,
  validateTwilioSignature,
  verifyTwilioRequest,
} from "../src/twilio";
import { dayKey, decideRateLimit } from "../src/rate-limit";

describe("Twilio signature validation", () => {
  const token = "12345";
  const url = "https://example.com/myapp.php?foo=1&bar=2";
  const params = {
    CallSid: "CA1234567890ABCDE",
    Caller: "+14158675310",
    Digits: "1234",
    From: "+14158675310",
    To: "+18005551212",
  };

  it("matches an independently computed HMAC-SHA1 reference signature", async () => {
    expect(await computeTwilioSignature(token, url, params)).toBe("L/OH5YylLD5NRKLltdqwSvS0BnU=");
    expect(await validateTwilioSignature(token, "L/OH5YylLD5NRKLltdqwSvS0BnU=", url, params)).toBe(true);
  });

  it("rejects tampered params, wrong tokens and missing signatures", async () => {
    expect(await validateTwilioSignature(token, "L/OH5YylLD5NRKLltdqwSvS0BnU=", url, { ...params, Digits: "9999" })).toBe(false);
    expect(await validateTwilioSignature("other", "L/OH5YylLD5NRKLltdqwSvS0BnU=", url, params)).toBe(false);
    expect(await validateTwilioSignature(token, null, url, params)).toBe(false);
  });

  it("accepts a signature computed for the PUBLIC_BASE_URL host", async () => {
    const publicUrl = "https://north-pole.example.com/incoming-call";
    const sig = await computeTwilioSignature(token, publicUrl, { CallSid: "CA1" });
    expect(await verifyTwilioRequest(token, sig, "http://localhost:8787/incoming-call", { CallSid: "CA1" }, "https://north-pole.example.com")).toBe(true);
    expect(await verifyTwilioRequest(token, sig, "http://localhost:8787/incoming-call", { CallSid: "CA1" })).toBe(false);
  });

  it("tolerates trailing-slash differences (WebSocket handshakes)", () => {
    expect(signatureUrlCandidates("wss://x.example/media-stream")).toContain("wss://x.example/media-stream/");
  });

  it("timingSafeEqual compares strings", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
  });
});

describe("caller hashing", () => {
  it("is a stable SHA-256 hex digest that does not contain the number", async () => {
    const h = await hashCaller("+14158675310", "salt");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe(await hashCaller("+14158675310", "salt"));
    expect(h).not.toBe(await hashCaller("+14158675311", "salt"));
    expect(h).not.toContain("4158675310");
  });
});

describe("TwiML", () => {
  it("builds a Connect/Stream response", () => {
    const xml = buildStreamTwiml("wss://np.example/media-stream", { callSid: "CA123" });
    expect(xml).toContain('<Connect><Stream url="wss://np.example/media-stream">');
    expect(xml).toContain('<Parameter name="callSid" value="CA123"/>');
    expect(xml.startsWith("<?xml")).toBe(true);
  });

  it("escapes XML", () => {
    expect(escapeXml(`<a b="c">&'`)).toBe("&lt;a b=&quot;c&quot;&gt;&amp;&apos;");
    expect(buildSayHangupTwiml("Hi <kid> & bye")).toContain("Hi &lt;kid&gt; &amp; bye");
    expect(buildSayHangupTwiml("bye")).toContain("<Hangup/>");
  });

  it("derives the wss stream URL from the request", () => {
    expect(mediaStreamUrl("https://np.workers.dev/incoming-call")).toBe("wss://np.workers.dev/media-stream");
    expect(mediaStreamUrl("http://localhost:8787/incoming-call")).toBe("ws://localhost:8787/media-stream");
    expect(mediaStreamUrl("https://tunnel.example/incoming-call", "https://public.example")).toBe("wss://public.example/media-stream");
  });

  it("builds a clear message for barge-in", () => {
    expect(JSON.parse(twilioClearMessage("MZ1"))).toEqual({ event: "clear", streamSid: "MZ1" });
  });
});

describe("rate limiter logic", () => {
  it("allows calls up to the cap and blocks after", () => {
    let count = 0;
    const results: boolean[] = [];
    for (let i = 0; i < 4; i++) {
      const d = decideRateLimit(count, 3, "2026-12-20");
      results.push(d.allowed);
      count = d.newCount;
    }
    expect(results).toEqual([true, true, true, false]);
    expect(count).toBe(3);
  });

  it("treats a cap of 0 or less as unlimited", () => {
    expect(decideRateLimit(1000, 0, "2026-12-20").allowed).toBe(true);
  });

  it("uses UTC day keys", () => {
    expect(dayKey(new Date("2026-12-20T23:30:00Z"))).toBe("2026-12-20");
  });
});
