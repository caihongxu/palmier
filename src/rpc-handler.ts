import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { type ChildProcess } from "child_process";
import { listTasks, parseTaskFile, taskDisplayName, writeTaskFile, getTaskDir, readTaskStatus, writeTaskStatus, readHistory, deleteHistoryEntry, appendTaskList, removeFromTaskList, isTaskInList, createPendingRun, readPendingRun, appendRunMessage, getRunDir, writeFollowupStatus, readFollowupStatus, deleteFollowupStatus, writeUserReply, isRunStarred, setRunStarred, formatAgentModelComment, extractAgentModelComment } from "./task.js";
import { resolvePending, getPending, listPending } from "./pending-requests.js";
import { getPlatform } from "./platform/index.js";
import { onChildDone, resolveCommand, spawnCommand } from "./spawn-command.js";
import { prepareBrowserProfile } from "./browser-profile.js";
import crossSpawn from "cross-spawn";
import { getAgent, getPromptCommandLine, getNpmInstalledVersion } from "./agents/agent.js";
import { getResumePrompt } from "./agents/shared-prompt.js";
import { validateClient, revokeClient } from "./client-store.js";
import { publishHostEvent } from "./events.js";
import { getLinkedDevice, setLinkedDevice, clearLinkedDevice, clearLinkedDeviceIfMatches } from "./linked-device.js";
import { listPasswords, deletePassword } from "./password-store.js";
import { currentVersion, performUpdate, performAgentUpdate } from "./update-checker.js";
import { PLAYWRIGHT_CLI_PACKAGE, PLAYWRIGHT_CLI_LABEL } from "./playwright-cli.js";
import { saveConfig } from "./config.js";
import { parseTaskOutcome, parseAgentModel, createCliModelCapture, stripPalmierMarkers } from "./commands/run.js";
import { resolveTaskFile, readTaskFileChunk } from "./task-files.js";
import { clearTaskQueue } from "./event-queues.js";
import { reconcileCommandRunner, stopCommandRunner } from "./command-runners.js";
import { buildLanUrl } from "./network.js";
import type { HostConfig, ParsedTask, RpcMessage, ConversationMessage } from "./types.js";

export function parseResultFrontmatter(raw: string): Record<string, unknown> {
  const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!fmMatch) return { messages: [] };

  const meta: Record<string, string> = {};
  for (const line of fmMatch[1].split("\n")) {
    const sep = line.indexOf(": ");
    if (sep === -1) continue;
    meta[line.slice(0, sep).trim()] = line.slice(sep + 2).trim();
  }

  const messages = parseConversationMessages(fmMatch[2]);

  const statusMessages = messages.filter((m: ConversationMessage) => m.role === "status");
  const lastStatus = statusMessages[statusMessages.length - 1];
  const startedMsg = statusMessages.find((m: ConversationMessage) => m.type === "started");
  const terminalStates = ["finished", "failed", "aborted"];
  const terminalMsg = [...statusMessages].reverse().find((m: ConversationMessage) => terminalStates.includes(m.type ?? ""));

  const activeStates = ["started", "confirmation"];
  let runningState: string | undefined;
  if (activeStates.includes(lastStatus?.type ?? "")) {
    runningState = terminalMsg ? "followup" : "started";
  } else {
    runningState = lastStatus?.type;
  }

  return {
    messages,
    task_name: meta.task_name,
    agent: meta.agent,
    agent_version: meta.agent_version,
    running_state: runningState,
    start_time: startedMsg?.time || undefined,
    end_time: terminalMsg?.time || undefined,
  };
}

function parseConversationMessages(body: string): ConversationMessage[] {
  const delimiterRegex = /<!-- palmier:message\s+(.*?)\s*-->/g;
  const messages: ConversationMessage[] = [];
  const matches = [...body.matchAll(delimiterRegex)];

  if (matches.length === 0) {
    // No delimiters — treat entire body as a single assistant message.
    const content = body.trim();
    if (content) {
      messages.push({ role: "assistant", time: 0, content });
    }
    return messages;
  }

  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const attrs = match[1];
    const start = match.index! + match[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index! : body.length;
    const { content, model } = extractAgentModelComment(body.slice(start, end).trim());

    const role = (parseAttr(attrs, "role") ?? "assistant") as "assistant" | "user";
    const time = Number(parseAttr(attrs, "time") ?? "0");
    const type = parseAttr(attrs, "type") as ConversationMessage["type"];
    const streamRaw = parseAttr(attrs, "stream");
    const stream = streamRaw === "stdout" || streamRaw === "stderr" ? streamRaw : undefined;
    const attachmentsRaw = parseAttr(attrs, "attachments");
    const attachments = attachmentsRaw ? attachmentsRaw.split(",").map((f) => f.trim()).filter(Boolean) : undefined;

    messages.push({ role, time, content, ...(type ? { type } : {}), ...(stream ? { stream } : {}), ...(attachments ? { attachments } : {}), ...(model ? { model } : {}) });
  }

  fillAgentModels(messages);
  return messages;
}

/**
 * The model is recorded once per agent invocation, but an invocation can span
 * several assistant blocks (stream switches, spliced user input), so share it
 * across the blocks between "started" statuses.
 */
function fillAgentModels(messages: ConversationMessage[]): void {
  let segment: ConversationMessage[] = [];
  const fillSegment = () => {
    let current = segment.find((m) => m.model)?.model;
    if (!current) return;
    for (const m of segment) {
      if (m.model) current = m.model;
      else m.model = current;
    }
  };
  for (const m of messages) {
    if (m.role === "status" && m.type === "started") {
      fillSegment();
      segment = [];
    } else if (m.role === "assistant" && m.type !== "confirmation") {
      segment.push(m);
    }
  }
  fillSegment();
}

function parseAttr(attrs: string, name: string): string | undefined {
  const match = attrs.match(new RegExp(`${name}="([^"]*)"`));
  return match ? match[1] : undefined;
}

async function generateName(
  projectRoot: string,
  userPrompt: string,
  agentName: string,
): Promise<string> {
  const prompt = `Generate a concise 3-6 word name from the task description. Do not execute the task and reply with ONLY the name, nothing else.\n\nTask description: ${userPrompt}`;
  const agent = getAgent(agentName);
  const { args, stdin, env: agentEnv } = getPromptCommandLine(agent, prompt);
  const command = agent.command;

  try {
    const { output } = await spawnCommand(command, args, {
      cwd: projectRoot,
      timeout: 30_000,
      stdin,
      ...(agentEnv ? { env: agentEnv } : {}),
    });
    const name = output.trim().replace(/^["']|["']$/g, "").slice(0, 80);
    return name || userPrompt;
  } catch {
    return userPrompt;
  }
}

// Longer than the slowest observed launch (~5s on Windows) before the run process claims its run.
const DUPLICATE_RUN_WINDOW_MS = 15_000;

/** Active follow-up child processes, keyed by "taskId:runId". */
const activeFollowups = new Map<string, ChildProcess>();

/**
 * Kill the follow-up child for the given run and clear its in-memory and
 * on-disk tracking entries. Returns false when no follow-up is registered
 * (neither in-memory nor persisted). Callers handle status messages and event
 * publishing themselves — this helper only owns the kill + cleanup.
 */
async function killActiveFollowup(projectRoot: string, taskId: string, runId: string): Promise<boolean> {
  const key = `${taskId}:${runId}`;
  const taskDir = getTaskDir(projectRoot, taskId);
  const runDir = getRunDir(taskDir, runId);
  const child = activeFollowups.get(key);

  let pidToKill: number | undefined = child?.pid;
  if (!child) {
    // Daemon restarted since spawn — the in-memory handle is gone but the
    // child may still be running. Fall back to the persisted PID.
    const persisted = readFollowupStatus(runDir);
    if (!persisted) return false;
    pidToKill = persisted.pid;
  }

  if (pidToKill !== undefined) {
    if (process.platform === "win32") {
      try {
        const { execFileSync } = await import("child_process");
        execFileSync("taskkill", ["/pid", String(pidToKill), "/f", "/t"], { windowsHide: true, stdio: "pipe" });
      } catch { /* may have already exited */ }
    } else if (child) {
      child.kill();
    } else {
      try { process.kill(pidToKill, "SIGTERM"); } catch { /* already dead */ }
    }
  }

  activeFollowups.delete(key);
  deleteFollowupStatus(runDir);
  return true;
}

/**
 * The run process never started, so write a `started` + `failed` status pair
 * directly to TASKRUN.md (run.ts normally does this) and notify clients.
 */
async function recordStartFailure(
  this: void,
  taskDir: string,
  taskId: string,
  runId: string,
  detail: string,
): Promise<void> {
  const now = Date.now();
  appendRunMessage(taskDir, runId, { role: "status", time: now, content: "", type: "started" });
  appendRunMessage(taskDir, runId, { role: "status", time: now, content: detail, type: "failed" });
  await publishHostEvent(taskId, { event_type: "result-updated", run_id: runId });
}

export function createRpcHandler(config: HostConfig) {
  function flattenTask(task: ParsedTask) {
    const taskDir = getTaskDir(config.projectRoot, task.frontmatter.id);
    const status = readTaskStatus(taskDir);
    return {
      ...task.frontmatter,
      status: status ?? undefined,
    };
  }

  async function handleRpc(request: RpcMessage): Promise<unknown> {
    // task.user_input comes from server-originated push responses; it's gated
    // by getPending() rather than a client token.
    const skipAuth = request.method === "task.user_input";
    if (!skipAuth && !request.localhost && (!request.clientToken || !validateClient(request.clientToken))) {
      return { error: "Unauthorized" };
    }

    switch (request.method) {
      case "host.info": {
        return {
          agents: config.agents ?? [],
          version: currentVersion,
          host_platform: process.platform,
          host_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          linked_client_token: getLinkedDevice()?.clientToken ?? null,
          pending_prompts: listPending(),
          lan_url: buildLanUrl(config.httpPort ?? 7256, config.defaultInterface),
          playwright_cli: config.playwrightCliVersion
            ? { label: PLAYWRIGHT_CLI_LABEL, npmPackage: PLAYWRIGHT_CLI_PACKAGE, version: config.playwrightCliVersion }
            : null,
          user_prompt: config.userPrompt ?? "",
        };
      }

      case "host.setUserPrompt": {
        const params = request.params as { user_prompt?: unknown };
        if (typeof params?.user_prompt !== "string") return { error: "user_prompt is required" };
        const userPrompt = params.user_prompt.trim();
        if (userPrompt) config.userPrompt = userPrompt;
        else delete config.userPrompt;
        saveConfig(config);
        return { ok: true, user_prompt: userPrompt };
      }

      case "task.list": {
        const tasks = listTasks(config.projectRoot);
        return { tasks: tasks.map((task) => flattenTask(task)) };
      }

      case "task.get": {
        const params = request.params as { id: string };
        const taskDir = getTaskDir(config.projectRoot, params.id);
        try {
          const task = parseTaskFile(taskDir);
          return flattenTask(task);
        } catch {
          return { error: "Task not found" };
        }
      }

      case "task.create": {
        const params = request.params as {
          user_prompt: string;
          agent: string;
          schedule_type?: "crons" | "specific_times" | "on_new_notification" | "on_new_sms";
          schedule_values?: string[];
          schedule_enabled?: boolean;
          requires_confirmation?: boolean;
          foreground_mode?: boolean;
          command?: string;
        };

        const name = params.user_prompt.length <= 50
          ? params.user_prompt
          : await generateName(config.projectRoot, params.user_prompt, params.agent);

        const id = randomUUID();
        const taskDir = getTaskDir(config.projectRoot, id);
        const task: ParsedTask = {
          frontmatter: {
            id,
            name,
            user_prompt: params.user_prompt,
            agent: params.agent,
            schedule_enabled: params.schedule_enabled ?? true,
            requires_confirmation: params.requires_confirmation ?? true,
            ...(params.schedule_type ? { schedule_type: params.schedule_type } : {}),
            ...(params.schedule_values?.length ? { schedule_values: params.schedule_values } : {}),
            ...(params.foreground_mode ? { foreground_mode: true } : {}),
            ...(params.command ? { command: params.command } : {}),
          },
        };

        writeTaskFile(taskDir, task);
        appendTaskList(config.projectRoot, id);
        getPlatform().installTaskTimer(config, task);
        reconcileCommandRunner(config, task);

        return flattenTask(task);
      }

      case "task.update": {
        const params = request.params as {
          id: string;
          custom_name?: string;
          user_prompt?: string;
          agent?: string;
          schedule_type?: "crons" | "specific_times" | "on_new_notification" | "on_new_sms" | null;
          schedule_values?: string[] | null;
          schedule_enabled?: boolean;
          requires_confirmation?: boolean;
          foreground_mode?: boolean;
          command?: string;
        };

        const taskDir = getTaskDir(config.projectRoot, params.id);
        const existing = parseTaskFile(taskDir);

        const promptChanged = params.user_prompt !== undefined && params.user_prompt !== existing.frontmatter.user_prompt;
        const agentChanged = params.agent !== undefined && params.agent !== existing.frontmatter.agent;

        if (params.user_prompt !== undefined) existing.frontmatter.user_prompt = params.user_prompt;
        if (params.agent !== undefined) existing.frontmatter.agent = params.agent;
        if (params.schedule_type !== undefined) {
          if (params.schedule_type) {
            existing.frontmatter.schedule_type = params.schedule_type;
          } else {
            delete existing.frontmatter.schedule_type;
          }
        }
        if (params.schedule_values !== undefined) {
          if (params.schedule_values && params.schedule_values.length > 0) {
            existing.frontmatter.schedule_values = params.schedule_values;
          } else {
            delete existing.frontmatter.schedule_values;
          }
        }
        if (params.schedule_enabled !== undefined) existing.frontmatter.schedule_enabled = params.schedule_enabled;
        if (params.requires_confirmation !== undefined)
          existing.frontmatter.requires_confirmation = params.requires_confirmation;
        if (params.foreground_mode !== undefined) existing.frontmatter.foreground_mode = params.foreground_mode || undefined;
        if (params.command !== undefined) {
          if (params.command) {
            existing.frontmatter.command = params.command;
          } else {
            delete existing.frontmatter.command;
          }
        }

        if (params.custom_name !== undefined) {
          const customName = params.custom_name.trim();
          if (customName) {
            existing.frontmatter.custom_name = customName;
          } else {
            delete existing.frontmatter.custom_name;
          }
        }

        if (promptChanged || agentChanged) {
          existing.frontmatter.name = existing.frontmatter.user_prompt.length <= 50
            ? existing.frontmatter.user_prompt
            : await generateName(config.projectRoot, existing.frontmatter.user_prompt, existing.frontmatter.agent);
        }

        writeTaskFile(taskDir, existing);

        // installTaskTimer overwrites in-place (schtasks /f, systemd unit rewrite)
        // without killing a running task process.
        getPlatform().installTaskTimer(config, existing);
        // Start/stop/restart the command process to match the new enabled state.
        reconcileCommandRunner(config, existing);

        return flattenTask(existing);
      }

      case "task.delete": {
        const params = request.params as { id: string };

        getPlatform().removeTaskTimer(params.id);
        stopCommandRunner(params.id);
        clearTaskQueue(params.id);
        removeFromTaskList(config.projectRoot, params.id);

        return { ok: true, task_id: params.id };
      }

      case "task.run_oneoff": {
        const params = request.params as {
          user_prompt: string;
          agent: string;
          requires_confirmation?: boolean;
          foreground_mode?: boolean;
          command?: string;
        };

        const id = randomUUID();
        const taskDir = getTaskDir(config.projectRoot, id);
        const name = params.user_prompt.slice(0, 60);
        const task: ParsedTask = {
          frontmatter: {
            id,
            name,
            user_prompt: params.user_prompt,
            agent: params.agent,
            schedule_enabled: false,
            requires_confirmation: params.requires_confirmation ?? false,
            one_off: true,
            ...(params.foreground_mode ? { foreground_mode: true } : {}),
            ...(params.command ? { command: params.command } : {}),
          },
        };

        writeTaskFile(taskDir, task);
        // One-off run: do NOT append to tasks.jsonl.

        const oneoffAgentVersion = config.agents?.find((a) => a.key === params.agent)?.version;
        const runId = createPendingRun(config.projectRoot, taskDir, id, name, params.agent, oneoffAgentVersion);

        const platform = getPlatform();
        platform.installTaskTimer(config, task);
        try {
          await platform.startTask(id);
        } catch (err: unknown) {
          const e = err as { stderr?: string; message?: string };
          const detail = (e.stderr || e.message || String(err)).trim();
          await recordStartFailure(taskDir, id, runId, detail);
          return { error: `Failed to start task: ${detail}` };
        }

        return { ok: true, task_id: id, run_id: runId };
      }

      case "task.run": {
        const params = request.params as { id: string };
        const runTaskDir = getTaskDir(config.projectRoot, params.id);

        const launchingRunId = readPendingRun(runTaskDir);
        if (launchingRunId && Date.now() - Number(launchingRunId) < DUPLICATE_RUN_WINDOW_MS) {
          console.log(`[task.run] Task ${params.id} run ${launchingRunId} is still launching, ignoring duplicate request`);
          return { ok: true, task_id: params.id, run_id: launchingRunId };
        }

        let taskRunId: string | undefined;
        try {
          const platform = getPlatform();

          // Must stay synchronous up to here so a concurrent duplicate sees the pending run.
          const runTask = parseTaskFile(runTaskDir);
          const taskRunAgentVersion = config.agents?.find((a) => a.key === runTask.frontmatter.agent)?.version;
          taskRunId = createPendingRun(config.projectRoot, runTaskDir, params.id, taskDisplayName(runTask.frontmatter), runTask.frontmatter.agent, taskRunAgentVersion);

          if (platform.isTaskRunning(params.id)) {
            console.log(`[task.run] Task ${params.id} is already running, killing stale process`);
            await platform.stopTask(params.id);
          }

          await platform.startTask(params.id);
          return { ok: true, task_id: params.id, run_id: taskRunId };
        } catch (err: unknown) {
          const e = err as { stderr?: string; message?: string };
          const detail = (e.stderr || e.message || String(err)).trim();
          console.error(`task.run failed for ${params.id}: ${detail}`);
          if (taskRunId) await recordStartFailure(runTaskDir, params.id, taskRunId, detail);
          return { error: `Failed to start task: ${detail}` };
        }
      }

      case "task.followup": {
        const params = request.params as { id: string; run_id: string; message: string };
        if (!params.run_id || !params.message?.trim()) {
          return { error: "run_id and message are required" };
        }
        const followupKey = `${params.id}:${params.run_id}`;
        if (activeFollowups.has(followupKey)) {
          return { error: "A follow-up is already running for this run" };
        }

        const followupTaskDir = getTaskDir(config.projectRoot, params.id);
        const followupTask = parseTaskFile(followupTaskDir);
        const followupRunDir = getRunDir(followupTaskDir, params.run_id);

        const followupPrevStatus = readTaskStatus(followupTaskDir);
        if (
          followupPrevStatus?.running_state === "needs_input"
          && followupPrevStatus.run_id === params.run_id
          && getPlatform().isTaskRunning(params.id)
        ) {
          if (!writeUserReply(followupRunDir, params.message)) {
            return { error: "A reply is already being delivered for this run" };
          }
          return { ok: true, task_id: params.id, run_id: params.run_id };
        }

        appendRunMessage(followupTaskDir, params.run_id, {
          role: "user",
          time: Date.now(),
          content: params.message,
        });
        appendRunMessage(followupTaskDir, params.run_id, {
          role: "status",
          time: Date.now(),
          content: "",
          type: "started",
        });
        writeTaskStatus(followupTaskDir, { running_state: "started", time_stamp: Date.now() });
        await publishHostEvent(params.id, { event_type: "result-updated", run_id: params.run_id });
        await publishHostEvent(params.id, {
          event_type: "running-state", running_state: "started",
          name: taskDisplayName(followupTask.frontmatter), run_id: params.run_id,
        });

        const followupAgent = getAgent(followupTask.frontmatter.agent);
        const { args: cmdArgs, stdin, env: followupAgentEnv, files: followupFiles } = followupAgent.getTaskRunCommandLine(followupTask, getResumePrompt(params.message));
        const cmd = followupAgent.command;
        if (followupFiles) {
          for (const f of followupFiles) fs.writeFileSync(path.join(followupRunDir, f.path), f.content, "utf-8");
        }

        const resolved = resolveCommand(cmd, cmdArgs);
        const browserEnv = await prepareBrowserProfile(config.projectRoot);
        const child = crossSpawn(resolved.command, resolved.args, {
          cwd: followupRunDir,
          stdio: [stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
          env: { ...process.env, ...getPlatform().getGuiEnv(), ...browserEnv, ...followupAgentEnv },
          windowsHide: true,
        });
        if (stdin != null) child.stdin!.end(stdin);
        activeFollowups.set(followupKey, child);
        if (child.pid) writeFollowupStatus(followupRunDir, { pid: child.pid, spawned_at: Date.now() });

        const chunks: Buffer[] = [];
        const captureCliModel = createCliModelCapture(followupAgent);
        let cliModel: string | undefined;
        child.stdout?.on("data", (d: Buffer) => chunks.push(d));
        child.stderr?.on("data", (d: Buffer) => {
          process.stderr.write(d);
          cliModel = captureCliModel(d.toString("utf-8"));
        });

        onChildDone(child, async (code) => {
          activeFollowups.delete(followupKey);
          deleteFollowupStatus(followupRunDir);
          // stop_followup already wrote the stopped status.
          if (child.killed) return;

          const output = Buffer.concat(chunks).toString("utf-8");
          const outcome = code !== 0 ? "failed" : parseTaskOutcome(output);
          const agentModel = cliModel ?? parseAgentModel(output);

          appendRunMessage(followupTaskDir, params.run_id, {
            role: "assistant",
            time: Date.now(),
            content: (agentModel ? formatAgentModelComment(agentModel) : "") + stripPalmierMarkers(output),
          });
          appendRunMessage(followupTaskDir, params.run_id, {
            role: "status",
            time: Date.now(),
            content: "",
            type: outcome,
          });
          writeTaskStatus(followupTaskDir, { running_state: outcome, time_stamp: Date.now() });
          await publishHostEvent(params.id, { event_type: "result-updated", run_id: params.run_id });
          await publishHostEvent(params.id, {
            event_type: "running-state", running_state: outcome,
            name: taskDisplayName(followupTask.frontmatter), run_id: params.run_id,
          });
        });

        child.on("error", async (err: Error) => {
          activeFollowups.delete(followupKey);
          deleteFollowupStatus(followupRunDir);
          console.error(`Follow-up failed for ${followupKey}:`, err);
          appendRunMessage(followupTaskDir, params.run_id, {
            role: "status",
            time: Date.now(),
            content: "",
            type: "failed",
          });
          writeTaskStatus(followupTaskDir, { running_state: "failed", time_stamp: Date.now() });
          await publishHostEvent(params.id, { event_type: "result-updated", run_id: params.run_id });
          await publishHostEvent(params.id, {
            event_type: "running-state", running_state: "failed",
            name: taskDisplayName(followupTask.frontmatter), run_id: params.run_id,
          });
        });

        return { ok: true, task_id: params.id, run_id: params.run_id };
      }

      case "task.abort": {
        const params = request.params as { id: string };
        const abortTaskDir = getTaskDir(config.projectRoot, params.id);

        // Any in-flight follow-up children for this task aren't reachable via
        // getPlatform().stopTask (they're daemon-spawned, not scheduler-spawned),
        // so kill them up front before they can race with the abort status write
        // and overwrite task-status with their own close-handler outcome.
        const followupRunIds: string[] = [];
        const prefix = `${params.id}:`;
        for (const key of activeFollowups.keys()) {
          if (key.startsWith(prefix)) followupRunIds.push(key.slice(prefix.length));
        }
        for (const runId of followupRunIds) {
          await killActiveFollowup(config.projectRoot, params.id, runId);
        }

        // Read PID before overwriting — stopTask needs it to kill the
        // process tree on Windows.
        const abortPrevStatus = readTaskStatus(abortTaskDir);
        // Write abort status before killing so the dying process's signal
        // handler sees this was RPC-initiated and skips publishing.
        writeTaskStatus(abortTaskDir, {
          running_state: "aborted",
          time_stamp: Date.now(),
          ...(abortPrevStatus?.pid ? { pid: abortPrevStatus.pid } : {}),
        });
        try {
          const runDirs = fs.readdirSync(abortTaskDir)
            .filter((f) => /^\d+$/.test(f) && fs.existsSync(path.join(abortTaskDir, f, "TASKRUN.md")))
            .sort();
          const latestRunId = runDirs[runDirs.length - 1];
          if (latestRunId) {
            appendRunMessage(abortTaskDir, latestRunId, {
              role: "status",
              time: Date.now(),
              content: "",
              type: "aborted",
            });
          }
        } catch { /* best-effort */ }

        // Only ask the scheduler/launcher to stop the task when an original
        // run was actually in progress. Without a pid, the live work was
        // follow-up children only — already killed above — and platform
        // stopTask would error out on a non-running service unit.
        if (abortPrevStatus?.pid) {
          try {
            await getPlatform().stopTask(params.id);
          } catch (err: unknown) {
            const e = err as { stderr?: string; message?: string };
            console.error(`task.abort failed for ${params.id}: ${e.stderr || e.message}`);
            return { error: `Failed to abort task: ${e.stderr || e.message}` };
          }
        }
        try {
          const aborted = parseTaskFile(abortTaskDir);
          if (aborted.frontmatter.one_off) getPlatform().removeTaskTimer(params.id);
        } catch { /* best-effort cleanup */ }
        const abortPayload: Record<string, unknown> = { event_type: "running-state", running_state: "aborted" };
        await publishHostEvent(params.id, abortPayload);
        return { ok: true, task_id: params.id };
      }

      case "task.status": {
        const params = request.params as { id: string };
        const taskDir = getTaskDir(config.projectRoot, params.id);
        const status = readTaskStatus(taskDir);
        if (!status) {
          return { task_id: params.id, error: "No status found" };
        }
        return { task_id: params.id, ...status };
      }

      case "task.result": {
        const params = request.params as { id: string; run_id: string };
        if (!params.run_id) {
          return { error: "run_id is required" };
        }
        const taskrunPath = path.join(config.projectRoot, "tasks", params.id, params.run_id, "TASKRUN.md");

        try {
          const raw = fs.readFileSync(taskrunPath, "utf-8");
          const meta = parseResultFrontmatter(raw);
          return { task_id: params.id, ...meta, starred: isRunStarred(path.dirname(taskrunPath)) };
        } catch {
          return { task_id: params.id, error: "Run not found" };
        }
      }

      case "task.file": {
        const params = request.params as { id: string; run_id: string; path: string; offset?: number };
        if (!params.id || !params.run_id || !params.path) {
          return { error: "id, run_id and path are required" };
        }
        if (path.basename(params.id) !== params.id || path.basename(params.run_id) !== params.run_id) {
          return { error: "Invalid id or run_id" };
        }
        try {
          const filePath = resolveTaskFile(getTaskDir(config.projectRoot, params.id), params.run_id, params.path);
          return readTaskFileChunk(filePath, params.offset ?? 0);
        } catch (err) {
          return { error: (err as Error).message };
        }
      }

      case "task.user_input": {
        const params = request.params as { id: string; value: string[] };

        const pending = getPending(params.id);
        if (!pending) {
          return { ok: false, error: "not pending" };
        }

        const resolved = resolvePending(params.id, params.value);
        console.log(`[task.user_input] ${params.id} → ${params.value}`);
        return { ok: resolved };
      }

      case "taskrun.list": {
        const params = request.params as { offset?: number; limit?: number; task_id?: string };
        const { entries, total } = readHistory(config.projectRoot, {
          offset: params.offset ?? 0,
          limit: params.limit ?? 10,
          task_id: params.task_id,
        });

        const enriched = entries.map((entry) => {
          const taskrunPath = path.join(config.projectRoot, "tasks", entry.task_id, entry.run_id, "TASKRUN.md");
          try {
            const raw = fs.readFileSync(taskrunPath, "utf-8");
            const meta = parseResultFrontmatter(raw);
            const { messages: _, ...rest } = meta;
            return { ...entry, ...rest, starred: isRunStarred(path.dirname(taskrunPath)) };
          } catch {
            return { ...entry, error: "Run not found" };
          }
        });

        return { entries: enriched, total };
      }

      case "taskrun.delete": {
        const params = request.params as { task_id: string; run_id: string };
        if (!params.task_id || !params.run_id) {
          return { error: "task_id and run_id are required" };
        }
        const deleteTaskDir = getTaskDir(config.projectRoot, params.task_id);
        if (isRunStarred(getRunDir(deleteTaskDir, params.run_id))) {
          return { error: "Unstar this session before deleting it" };
        }

        const deleted = deleteHistoryEntry(config.projectRoot, params.task_id, params.run_id);
        if (!deleted) {
          return { error: "History entry not found" };
        }

        const { total: remainingRuns } = readHistory(config.projectRoot, { task_id: params.task_id, limit: 1 });
        if (remainingRuns === 0 && !isTaskInList(config.projectRoot, params.task_id)) {
          try { getPlatform().removeTaskTimer(params.task_id); } catch { /* best-effort */ }
          stopCommandRunner(params.task_id);
          clearTaskQueue(params.task_id);
          try { fs.rmSync(deleteTaskDir, { recursive: true, force: true }); } catch { /* best-effort */ }
        }

        return { ok: true, task_id: params.task_id, run_id: params.run_id };
      }

      case "taskrun.star": {
        const params = request.params as { task_id: string; run_id: string; starred: boolean };
        if (!params.task_id || !params.run_id || typeof params.starred !== "boolean") {
          return { error: "task_id, run_id and starred are required" };
        }
        if (path.basename(params.task_id) !== params.task_id || path.basename(params.run_id) !== params.run_id) {
          return { error: "Invalid task_id or run_id" };
        }
        const starRunDir = getRunDir(getTaskDir(config.projectRoot, params.task_id), params.run_id);
        if (!fs.existsSync(path.join(starRunDir, "TASKRUN.md"))) {
          return { error: "Run not found" };
        }
        setRunStarred(starRunDir, params.starred);
        return { ok: true, task_id: params.task_id, run_id: params.run_id, starred: params.starred };
      }

      case "host.update": {
        const error = await performUpdate();
        if (error) return { error };
        return { ok: true };
      }

      case "host.updateAgent": {
        const params = request.params as { key: string };
        if (!params.key) return { error: "key is required" };
        const entry = (config.agents ?? []).find((a) => a.key === params.key);
        if (!entry) return { error: `Unknown agent: ${params.key}` };
        if (!entry.version) return { error: `Agent ${params.key} is not managed by Palmier` };
        if (!entry.npmPackage) return { error: `Agent ${params.key} has no npm package` };

        const error = await performAgentUpdate(entry.npmPackage);
        if (error) return { error };

        const newVersion = getNpmInstalledVersion(entry.npmPackage);
        if (newVersion) entry.version = newVersion;
        saveConfig(config);
        return { ok: true, version: newVersion ?? entry.version };
      }

      case "host.updatePlaywrightCli": {
        if (!config.playwrightCliVersion) return { error: "Playwright CLI is not managed by Palmier" };

        const error = await performAgentUpdate(PLAYWRIGHT_CLI_PACKAGE);
        if (error) return { error };

        const newVersion = getNpmInstalledVersion(PLAYWRIGHT_CLI_PACKAGE);
        if (newVersion) config.playwrightCliVersion = newVersion;
        saveConfig(config);
        return { ok: true, version: newVersion ?? config.playwrightCliVersion };
      }

      case "device.link": {
        const params = request.params as { fcmToken: string };
        if (!params.fcmToken) return { error: "fcmToken is required" };
        const clientToken = request.clientToken ?? "";
        if (!clientToken) return { error: "Unauthorized" };
        setLinkedDevice(clientToken, params.fcmToken);
        return { ok: true };
      }

      case "device.unlink": {
        const clientToken = request.clientToken ?? "";
        const current = getLinkedDevice();
        if (current?.clientToken === clientToken) clearLinkedDevice();
        return { ok: true };
      }

      case "passwords.list": {
        return { passwords: listPasswords() };
      }

      case "passwords.delete": {
        const params = request.params as { origin: string; username: string };
        if (!params?.origin || !params?.username) return { error: "origin and username are required" };
        return { ok: deletePassword(params.origin, params.username) };
      }

      case "clients.revoke_self": {
        const clientToken = request.clientToken ?? "";
        if (!clientToken) return { error: "Unauthorized" };
        clearLinkedDeviceIfMatches(clientToken);
        revokeClient(clientToken);
        return { ok: true };
      }

      default:
        return { error: `Unknown method: ${request.method}` };
    }
  }

  return handleRpc;
}
