import { describe, expect, it } from "vitest";
import {
  addFunFact,
  addWish,
  checkNiceList,
  checkWorkshopStatus,
  createCallCard,
  recordVisit,
  renderCallCard,
  sanitizeFirstName,
  scrubPII,
  setChildName,
  workshopStageFor,
} from "../src/call-card";
import { executeTool, parseToolArgs, resolvePersona, TOOL_DEFINITIONS } from "../src/tools";

describe("Call Card", () => {
  it("starts with Jingle at the switchboard", () => {
    const card = createCallCard();
    expect(card.currentPersona).toBe("jingle");
    expect(card.visitedPersonas).toEqual(["jingle"]);
    expect(card.childName).toBeNull();
  });

  it("keeps only a first name", () => {
    expect(sanitizeFirstName("maya smith")).toBe("Maya");
    expect(sanitizeFirstName("  leo! ")).toBe("Leo");
    expect(sanitizeFirstName("")).toBeNull();
    const card = createCallCard();
    setChildName(card, "Maya Johnson");
    expect(card.childName).toBe("Maya");
  });

  it("scrubs personal information", () => {
    expect(scrubPII("email me at kid@example.com")).not.toContain("example.com");
    expect(scrubPII("call 555-123-4567")).not.toContain("555");
    expect(scrubPII("I live at 12 Oak Street")).not.toContain("Oak");
  });

  it("adds wishes without duplicates and keeps notes", () => {
    const card = createCallCard();
    expect(addWish(card, "a red bike").added).toBe(true);
    expect(addWish(card, "red bike", "with a bell").added).toBe(false);
    expect(card.wishes).toHaveLength(1);
    expect(card.wishes[0]?.notes).toBe("with a bell");
    addWish(card, "my address is 44 Pine Road");
    expect(JSON.stringify(card.wishes)).not.toContain("Pine");
  });

  it("records fun facts once", () => {
    const card = createCallCard();
    expect(addFunFact(card, "has a dog named Biscuit")).toBe(true);
    expect(addFunFact(card, "Has a dog named Biscuit")).toBe(false);
  });

  it("tracks visited personas and route", () => {
    const card = createCallCard();
    recordVisit(card, "santa");
    recordVisit(card, "sprinkles");
    recordVisit(card, "santa");
    expect(card.currentPersona).toBe("santa");
    expect(card.visitedPersonas).toEqual(["jingle", "santa", "sprinkles"]);
    expect(card.routeChosen).toBe("santa");
  });

  it("nice list is always kind and never naughty", () => {
    const card = createCallCard();
    for (const n of ["Maya", "Leo", "Ava", "Sam", "Zoe"]) {
      const r = checkNiceList(card, n);
      expect(r.onNiceList).toBe(true);
      expect(r.note.toLowerCase()).not.toContain("naughty");
    }
    expect(card.niceListChecked).toBe(true);
  });

  it("workshop stage is stable within a day and advances across days", () => {
    const a = workshopStageFor("red bike", 100);
    expect(workshopStageFor("a red bike", 100)).toBe(a);
    const stages = new Set([0, 1, 2, 3, 4, 5].map((d) => workshopStageFor("red bike", 100 + d)));
    expect(stages.size).toBe(6);
  });

  it("workshop check falls back to the latest wish", () => {
    const card = createCallCard();
    addWish(card, "puppy plush");
    const r = checkWorkshopStatus(card, undefined, 5);
    expect(r.item).toBe("puppy plush");
    expect(r.fromWishes).toBe(true);
    expect(card.workshopChecks).toHaveLength(1);
  });

  it("renders a readable summary", () => {
    const card = createCallCard();
    setChildName(card, "Maya");
    addWish(card, "red bike");
    const text = renderCallCard(card);
    expect(text).toContain("Maya");
    expect(text).toContain("red bike");
  });
});

describe("tools", () => {
  const day = { dayIndex: 10 };

  it("defines all required tools", () => {
    const names = TOOL_DEFINITIONS.map((t) => t.name);
    for (const n of ["transfer_to", "set_child_name", "check_nice_list", "add_wish", "get_wishes", "check_workshop_status", "play_north_pole_sound"]) {
      expect(names).toContain(n);
    }
    for (const t of TOOL_DEFINITIONS) expect(t.type).toBe("function");
  });

  it("parses arguments safely", () => {
    expect(parseToolArgs('{"a":1}')).toEqual({ a: 1 });
    expect(parseToolArgs("not json")).toEqual({});
    expect(parseToolArgs(undefined)).toEqual({});
  });

  it("resolves loose persona names", () => {
    expect(resolvePersona("Santa Claus")).toBe("santa");
    expect(resolvePersona("the big guy")).toBe("santa");
    expect(resolvePersona("workshop")).toBe("sprinkles");
    expect(resolvePersona("elves")).toBe("sprinkles");
    expect(resolvePersona("switchboard")).toBe("jingle");
    expect(resolvePersona("pizza")).toBeNull();
  });

  it("transfer_to produces a transfer effect", () => {
    const card = createCallCard();
    const r = executeTool("transfer_to", { persona: "santa", reason: "asked for Santa" }, card, day);
    expect(r.effect).toEqual({ kind: "transfer", persona: "santa", reason: "asked for Santa" });
  });

  it("transfer_to the current persona is a no-op", () => {
    const card = createCallCard();
    const r = executeTool("transfer_to", { persona: "jingle" }, card, day);
    expect(r.effect.kind).toBe("none");
    expect(r.output.ok).toBe(false);
  });

  it("check_nice_list never returns naughty", () => {
    const card = createCallCard();
    const r = executeTool("check_nice_list", { name: "Maya" }, card, day);
    expect(r.output.onNiceList).toBe(true);
    expect(JSON.stringify(r.output).toLowerCase()).not.toContain("naughty list:");
  });

  it("add_wish and get_wishes share state", () => {
    const card = createCallCard();
    executeTool("add_wish", { item: "red bike", notes: "with a bell", fun_fact: "loves dinosaurs" }, card, day);
    const r = executeTool("get_wishes", {}, card, day);
    expect(r.output.wishes).toEqual([{ item: "red bike", notes: "with a bell" }]);
    expect(r.output.funFacts).toEqual(["loves dinosaurs"]);
  });

  it("play_north_pole_sound validates the sound", () => {
    const card = createCallCard();
    expect(executeTool("play_north_pole_sound", { sound: "magic_chime" }, card, day).effect).toEqual({ kind: "sound", sound: "magic_chime" });
    expect(executeTool("play_north_pole_sound", { sound: "airhorn" }, card, day).effect.kind).toBe("none");
  });

  it("end_call and unknown tools", () => {
    const card = createCallCard();
    expect(executeTool("end_call", {}, card, day).effect.kind).toBe("end_call");
    expect(executeTool("nope", {}, card, day).output.ok).toBe(false);
  });
});
