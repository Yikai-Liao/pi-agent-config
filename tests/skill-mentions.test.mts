import assert from "node:assert/strict";
import test from "node:test";
import { completionQuery, selectedSkills } from "../extensions/skills/mentions.ts";

const skills = new Map(["agentic-review", "clarity", "lark"].map(name => [name, true]));
const selected = (text: string) => selectedSkills(text, skills);

test("mentions use discovery, preserve order and load each skill once", () => {
  assert.deepEqual(selected("请用$agentic-review审查，$clarity 润色。\n$lark $clarity $unknown"),
    ["agentic-review", "clarity", "lark"]);
  assert.deepEqual(selected("($clarity), $lark."), ["clarity", "lark"]);
  assert.deepEqual(selectedSkills("$clarity", new Map()), []);
});

test("commands, variables, code and partial matches stay literal", () => {
  for (const text of ["/skill:lark $clarity", "!echo $clarity", "$HOME ${clarity} $42", "\\$clarity",
    "$clarity-more $clarity/file $clarityX foo$lark", "`$lark` ``$clarity``", "```sh\necho $clarity\n```",
    "~~~\n$lark\n~~~"]) assert.deepEqual(selected(text), [], text);
  assert.deepEqual(selected("`$lark` $clarity"), ["clarity"]);
});

test("completion respects the cursor, earlier lines and literal input", () => {
  assert.equal(completionQuery(["$"], 0, 1), "");
  assert.equal(completionQuery(["用 $cty 后续"], 0, 6), "cty");
  assert.equal(completionQuery(["```", "$cl"], 1, 3), undefined);
  assert.equal(completionQuery(["```", "```", "$cl"], 2, 3), "cl");
  for (const text of ["$HOME", "\\$cl", "`$cl", "@file", "/skill:clarity $", "$cl "]) {
    assert.equal(completionQuery([text], 0, text.length), undefined, text);
  }
});
