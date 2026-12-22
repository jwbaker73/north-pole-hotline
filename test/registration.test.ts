import { describe, expect, it } from "vitest";
import { normalizePhoneE164 } from "../src/phone";
import {
  MemoryRegistryStore,
  TTL_24H_MS,
  TTL_7D_MS,
  allowRegistrationAttempt,
  cleanChildFirstName,
  cleanSecretNote,
  deleteRegistration,
  lookupRegistration,
  parseTtl,
  saveRegistration,
  validateRegistration,
} from "../src/registration";
import {
  applyRegistration,
  createCallCard,
  formatNameChoices,
  renderCallCard,
  setChildName,
} from "../src/call-card";
import { executeTool } from "../src/tools";
import { buildInstructions, openingGreetingInstruction, preRegistrationGuidance } from "../src/personas";
import { renderPortal } from "../src/portal";

describe("phone E.164 normalization", () => {
  it("normalizes common US formats", () => {
    for (const input of ["(555) 123-4567", "555-123-4567", "555.123.4567", "5551234567", "1 555 123 4567", "1-555-123-4567", "+1 (555) 123-4567", "+15551234567"]) {
      expect(normalizePhoneE164(input), input).toBe("+15551234567");
    }
  });

  it("keeps explicit international country codes", () => {
    expect(normalizePhoneE164("+44 20 7946 0958")).toBe("+442079460958");
    expect(normalizePhoneE164("0044 20 7946 0958")).toBe("+442079460958");
  });

  it("strips extensions", () => {
    expect(normalizePhoneE164("(555) 123-4567 ext. 89")).toBe("+15551234567");
  });

  it("rejects invalid input", () => {
    for (const bad of ["", "abc", "12345", "555-CALL-NOW", "+0123", "0551234567", null, 42]) {
      expect(normalizePhoneE164(bad), String(bad)).toBeNull();
    }
  });
});

describe("registration validation", () => {
  const good = { phone: "(555) 123-4567", children: [{ firstName: "Maya", secretNote: "Loves dinosaurs" }], consent: true, ttl: "24h" };

  it("accepts a valid registration", () => {
    const r = validateRegistration(good);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.phoneE164).toBe("+15551234567");
      expect(r.value.children).toEqual([{ firstName: "Maya", secretNote: "Loves dinosaurs" }]);
      expect(r.value.ttlMs).toBe(TTL_24H_MS);
    }
  });

  it("requires explicit consent", () => {
    expect(validateRegistration({ ...good, consent: false }).ok).toBe(false);
    expect(validateRegistration({ ...good, consent: "true" }).ok).toBe(false);
    const { consent: _c, ...noConsent } = good;
    expect(validateRegistration(noConsent).ok).toBe(false);
  });

  it("requires 1 to 3 children", () => {
    expect(validateRegistration({ ...good, children: [] }).ok).toBe(false);
    expect(validateRegistration({ ...good, children: [{ firstName: "" }] }).ok).toBe(false);
    const four = ["A", "B", "C", "D"].map((firstName) => ({ firstName: firstName + "na" }));
    expect(validateRegistration({ ...good, children: four }).ok).toBe(false);
    expect(validateRegistration({ ...good, children: [{ firstName: "Maya" }, { firstName: "Leo" }, { firstName: "Ava" }] }).ok).toBe(true);
  });

  it("ignores blank extra rows", () => {
    const r = validateRegistration({ ...good, children: [{ firstName: "Maya" }, { firstName: "", secretNote: "" }] });
    expect(r.ok && r.value.children.length).toBe(1);
  });

  it("rejects bad phones and TTLs", () => {
    expect(validateRegistration({ ...good, phone: "123" }).ok).toBe(false);
    expect(validateRegistration({ ...good, ttl: "30d" }).ok).toBe(false);
  });

  it("parses TTL choices", () => {
    expect(parseTtl(undefined)).toBe(TTL_24H_MS);
    expect(parseTtl("7d")).toBe(TTL_7D_MS);
    expect(parseTtl("1y")).toBeNull();
  });

  it("keeps only first names and caps lengths", () => {
    expect(cleanChildFirstName("  maya Smith ")).toBe("Maya");
    expect(cleanChildFirstName("x".repeat(50))!.length).toBe(30);
    expect(cleanChildFirstName("123")).toBeNull();
    expect(cleanSecretNote("a".repeat(300))!.length).toBe(160);
    expect(cleanSecretNote("lives at 12 Oak Street")).not.toContain("Oak");
  });
});

describe("CallerRegistry storage logic", () => {
  const H = "a".repeat(64);

  it("saves and looks up a registration", () => {
    const s = new MemoryRegistryStore();
    saveRegistration(s, H, [{ firstName: "Maya" }], TTL_24H_MS, 1000);
    expect(lookupRegistration(s, H, 2000)?.children).toEqual([{ firstName: "Maya" }]);
    expect(lookupRegistration(s, "b".repeat(64), 2000)).toBeNull();
  });

  it("replaces an existing registration for the same number", () => {
    const s = new MemoryRegistryStore();
    saveRegistration(s, H, [{ firstName: "Maya" }], TTL_24H_MS, 1000);
    saveRegistration(s, H, [{ firstName: "Leo" }], TTL_7D_MS, 2000);
    const rec = lookupRegistration(s, H, 3000)!;
    expect(rec.children[0]!.firstName).toBe("Leo");
    expect(rec.expiresAt).toBe(2000 + TTL_7D_MS);
  });

  it("expires after the TTL and deletes the expired row on lookup", () => {
    const s = new MemoryRegistryStore();
    saveRegistration(s, H, [{ firstName: "Maya" }], TTL_24H_MS, 0);
    expect(lookupRegistration(s, H, TTL_24H_MS - 1)).not.toBeNull();
    expect(lookupRegistration(s, H, TTL_24H_MS)).toBeNull();
    expect(s.records.has(H)).toBe(false);
  });

  it("cleans up expired rows", () => {
    const s = new MemoryRegistryStore();
    saveRegistration(s, H, [{ firstName: "Maya" }], TTL_24H_MS, 0);
    saveRegistration(s, "c".repeat(64), [{ firstName: "Leo" }], TTL_7D_MS, 0);
    expect(s.deleteExpired(TTL_24H_MS + 1)).toBe(1);
    expect(s.records.size).toBe(1);
  });

  it("deletes a registration", () => {
    const s = new MemoryRegistryStore();
    saveRegistration(s, H, [{ firstName: "Maya" }], TTL_24H_MS, 0);
    expect(deleteRegistration(s, H)).toBe(true);
    expect(deleteRegistration(s, H)).toBe(false);
  });

  it("rate limits registration attempts per hour", () => {
    const s = new MemoryRegistryStore();
    const results = Array.from({ length: 12 }, () => allowRegistrationAttempt(s, "ip", 0, 10));
    expect(results.filter(Boolean).length).toBe(10);
    expect(allowRegistrationAttempt(s, "ip", 3600_000, 10)).toBe(true);
    expect(allowRegistrationAttempt(s, "other", 0, 10)).toBe(true);
  });
});

describe("Call Card registration hydration", () => {
  it("single child pre-fills name and secret note", () => {
    const card = createCallCard();
    expect(applyRegistration(card, [{ firstName: "Maya", secretNote: "Loves dinosaurs" }])).toBe("single");
    expect(card.childName).toBe("Maya");
    expect(card.secretNote).toBe("Loves dinosaurs");
    expect(renderCallCard(card)).toContain("Loves dinosaurs");
  });

  it("multiple children are stored without choosing one", () => {
    const card = createCallCard();
    expect(applyRegistration(card, [{ firstName: "Maya" }, { firstName: "Leo", secretNote: "Has a dog" }])).toBe("multiple");
    expect(card.childName).toBeNull();
    expect(card.registeredChildren).toHaveLength(2);
  });

  it("unregistered leaves the card unchanged", () => {
    const card = createCallCard();
    expect(applyRegistration(card, [])).toBe("none");
    expect(card.childName).toBeNull();
  });

  it("set_child_name matches a registered child case-insensitively and attaches their note", () => {
    const card = createCallCard();
    applyRegistration(card, [{ firstName: "Maya", secretNote: "Loves dinosaurs" }, { firstName: "Leo", secretNote: "Has a dog named Biscuit" }]);
    const r = executeTool("set_child_name", { name: "leo!" }, card, { dayIndex: 1 });
    expect(card.childName).toBe("Leo");
    expect(card.secretNote).toBe("Has a dog named Biscuit");
    expect(r.output.matchedRegisteredChild).toBe(true);
    setChildName(card, "MAYA");
    expect(card.secretNote).toBe("Loves dinosaurs");
  });

  it("a non-registered name clears the attached note", () => {
    const card = createCallCard();
    applyRegistration(card, [{ firstName: "Maya", secretNote: "Loves dinosaurs" }, { firstName: "Leo" }]);
    setChildName(card, "Sam");
    expect(card.childName).toBe("Sam");
    expect(card.secretNote).toBeNull();
  });

  it("formats name choices", () => {
    expect(formatNameChoices([{ firstName: "Maya" }, { firstName: "Leo" }])).toBe("Maya or Leo");
    expect(formatNameChoices([{ firstName: "Maya" }, { firstName: "Leo" }, { firstName: "Ava" }])).toBe("Maya, Leo, or Ava");
  });
});

describe("prompt generation with pre-registration", () => {
  it("single child: Jingle greets by name and skips asking", () => {
    const card = createCallCard();
    applyRegistration(card, [{ firstName: "Maya", secretNote: "Loves dinosaurs" }]);
    const opening = openingGreetingInstruction(card);
    expect(opening).toContain("Oh, hello Maya!");
    expect(opening).toContain("do not ask who is calling");
    expect(opening).not.toContain("Who am I speaking with today?");
    const jingleInst = buildInstructions("jingle", card);
    expect(jingleInst).toContain("You ALREADY know you are speaking with Maya");
    expect(jingleInst).not.toContain("ask who you are speaking with");
    expect(buildInstructions("jingle", card)).toContain("pre-registered");
  });

  it("multiple children: Jingle asks which child is calling", () => {
    const card = createCallCard();
    applyRegistration(card, [{ firstName: "Maya" }, { firstName: "Leo" }]);
    const opening = openingGreetingInstruction(card);
    expect(opening).toContain("Is this Maya or Leo calling today?");
  });

  it("unregistered: existing greeting is unchanged", () => {
    const card = createCallCard();
    expect(openingGreetingInstruction(card)).toContain("Who am I speaking with today?");
    expect(openingGreetingInstruction()).toContain("Who am I speaking with today?");
    expect(preRegistrationGuidance("santa", card)).toBeNull();
  });

  it("Santa and Sprinkles are told to weave the secret note in once", () => {
    const card = createCallCard();
    applyRegistration(card, [{ firstName: "Maya", secretNote: "Loves dinosaurs" }]);
    for (const p of ["santa", "sprinkles"] as const) {
      const text = buildInstructions(p, card);
      expect(text).toContain("Loves dinosaurs");
      expect(text).toContain("exactly once");
    }
  });

  it("multi-child note appears only after the child is identified", () => {
    const card = createCallCard();
    applyRegistration(card, [{ firstName: "Maya", secretNote: "Loves dinosaurs" }, { firstName: "Leo", secretNote: "Has a dog" }]);
    expect(buildInstructions("santa", card)).not.toContain("Loves dinosaurs");
    setChildName(card, "Maya");
    expect(buildInstructions("santa", card)).toContain("Loves dinosaurs");
    expect(buildInstructions("santa", card)).not.toContain("Has a dog");
  });
});

describe("portal page", () => {
  it("renders the form with phone, consent, TTL and forget action", () => {
    const html = renderPortal("+1 555 010 1234");
    expect(html).toContain("<form id=\"regForm\"");
    expect(html).toContain("id=\"consent\"");
    expect(html).toContain("7 days");
    expect(html).toContain("Forget my number");
    expect(html).toContain("+1 555 010 1234");
    expect(html).toContain("secret note");
    expect(html).not.toMatch(/https?:\/\/(?!\/)/);
  });

  it("shows a note when the hotline number is not configured and escapes it", () => {
    expect(renderPortal("")).toContain("will be posted here soon");
    expect(renderPortal("<b>x</b>")).not.toContain("<b>x</b>");
  });
});

describe("registration hashing across phone formats", () => {
  it("hashes the same E.164 number identically regardless of input format", async () => {
    const { hashCaller } = await import("../src/twilio");
    const a = await hashCaller(normalizePhoneE164("(555) 123-4567")!, "salt");
    const b = await hashCaller(normalizePhoneE164("+1 555 123 4567")!, "salt");
    const c = await hashCaller(normalizePhoneE164("555.123.4567")!, "salt");
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
