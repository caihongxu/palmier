import type { ParsedTask } from "../types.js";
import type { AgentTool, CommandLine } from "./agent.js";
import { getAgentInstructions } from "./shared-prompt.js";

export const doubaoAgent: AgentTool = {
  label: "Doubao CLI",
  command: "doubao",
  promptArgs: ["-p"],
  probeArg: "--version",
  authArgs: ["login"],
  npmPackage: "@bytedance/doubao-cli",

  getTaskRunCommandLine(task: ParsedTask, followupPrompt?: string): CommandLine {
    const prompt = followupPrompt ?? getAgentInstructions(task);
    const args = ["--dangerously-bypass-approvals-and-sandbox"];

    if (followupPrompt) { args.push("-c"); }
    args.push("-p", "-");
    return { args, stdin: prompt };
  },
};
