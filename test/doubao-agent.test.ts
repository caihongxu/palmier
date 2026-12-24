import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAgent, getPromptCommandLine } from "../src/agents/agent.js";
import type { ParsedTask } from "../src/types.js";

describe("doubao agent", () => {
  const agent = getAgent("doubao");

  it("continues the run directory's session with the follow-up on stdin", () => {
    assert.deepEqual(agent.getTaskRunCommandLine({} as ParsedTask, "line one\nline two"), {
      args: ["--dangerously-bypass-approvals-and-sandbox", "-c", "-p", "-"],
      stdin: "line one\nline two",
    });
  });

  it("places a short prompt directly after -p", () => {
    assert.deepEqual(getPromptCommandLine(agent, "hi"), { args: ["-p", "hi"] });
  });
});
