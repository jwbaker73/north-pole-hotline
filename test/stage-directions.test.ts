import { describe, expect, it } from "vitest";
import { stripStageDirections } from "../src/stage-directions";

describe("stage direction filtering", () => {
  it("drops sound/tool stage directions but keeps audio tags, even across token splits", () => {
    const a = stripStageDirections("Look! [page flip] Yes [laughs] you are! [calls end_", { text: "" });
    const b = stripStageDirections("call] Bye!", a.carry);
    expect(a.text + b.text).toBe("Look!  Yes [laughs] you are!  Bye!");
  });

  it("passes plain text through unchanged", () => {
    expect(stripStageDirections("Ho ho ho! Hello, Maya!", { text: "" }).text).toBe("Ho ho ho! Hello, Maya!");
  });
});
