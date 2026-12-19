// Read the transcripts of confined Claude sessions for the paths their tool calls reached.
//
// A tool call reaches a path when a file tool names it, or a Bash command holds it as a word with
// a slash, and the path exists on disk. A path is outside when, with symbolic links resolved, it
// lies in none of the allowed folders: the run's own and the system's. A web tool is a way out of
// the sandbox in itself, since the model's provider runs a web search, not the session. Ported
// from agentic-sdlc's `sandbox/scan.py`.

import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isInside, realpathLoose } from "./paths.ts";
import { split, SplitError } from "./shell.ts";

export const WEB_TOOLS: readonly string[] = ["WebSearch", "WebFetch"];
export const SYSTEM_FOLDERS: readonly string[] = ["/dev", "/usr", "/bin", "/sbin", "/opt", "/etc", "/System", "/Library"];
const PATH_KEYS = ["file_path", "notebook_path", "path"];
const PATH_TOOLS = ["Read", "Edit", "Write", "NotebookEdit", "Grep", "Glob"];
const LEADING = "<>&|;(0123456789";
const TRAILING = ";)|&";
const SHELLS = ["bash", "sh", "zsh", "dash"];
const HEREDOC = /(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/;

export type Violation = { kind: "web-tool" | "outside-path"; session: string; detail: string };
export type Report = { ok: boolean; transcripts: number; violations: Violation[] };

/** The given roots and the system's folders, each with symbolic links resolved. */
export function allowedFolders(roots: Iterable<string>): string[] {
  const allowed = [...roots].map(realpathLoose);
  for (const folder of SYSTEM_FOLDERS) allowed.push(realpathLoose(folder), realpathLoose("/private" + folder));
  return allowed;
}

/**
 * Drop the text a heredoc feeds to a command, such as a file written by `cat`. A body on a line
 * whose first word is a shell (bash, sh, zsh, dash) is kept, because the shell runs it. A body is
 * dropped only when its terminator line follows, so a `<<` that is not a heredoc (a shift, say)
 * hides nothing.
 */
export function withoutHeredocBodies(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    kept.push(line);
    index += 1;
    const match = HEREDOC.exec(line);
    const words = line.split(/\s+/).filter((word) => word !== "");
    if (match !== null && words.length > 0 && !SHELLS.includes(path.basename(words[0]!))) {
      const terminator = match[2];
      let end = index;
      while (end < lines.length && lines[end]!.trim() !== terminator) end += 1;
      if (end < lines.length) index = end + 1;
    }
  }
  return kept.join("\n");
}

function strip(word: string, leading: string, trailing: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && leading.includes(word[start]!)) start += 1;
  while (end > start && trailing.includes(word[end - 1]!)) end -= 1;
  return word.slice(start, end);
}

/** The words of a Bash command that may name a path. */
export function bashCandidates(command: string): string[] {
  const body = withoutHeredocBodies(command);
  let words: string[];
  try {
    words = split(body);
  } catch (error) {
    if (!(error instanceof SplitError)) throw error;
    words = body.split(/\s+/).filter((word) => word !== "");
  }
  const found: string[] = [];
  for (let word of words) {
    word = strip(word, LEADING, TRAILING);
    const equals = word.lastIndexOf("=");
    if (equals >= 0) word = word.slice(equals + 1);
    if (word.includes("/") || word.startsWith("~") || word === "..") found.push(word);
  }
  return found;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function candidates(name: string, input: unknown): string[] {
  if (!isObject(input)) return [];
  if (name === "Bash") return typeof input["command"] === "string" ? bashCandidates(input["command"]) : [];
  if (PATH_TOOLS.includes(name)) return PATH_KEYS.map((key) => input[key]).filter((value): value is string => typeof value === "string");
  return [];
}

function expandUser(p: string): string {
  if (p === "~" || p.startsWith("~/")) return homedir() + p.slice(1);
  return p;
}

function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Each existing path the call names that lies outside `allowed`, resolved, once. */
export function reachedOutside(name: string, input: unknown, cwd: string, allowed: readonly string[]): string[] {
  const reached: string[] = [];
  for (const candidate of candidates(name, input)) {
    const expanded = expandUser(candidate);
    // Joined as written: `..` is resolved after the links before it, as the shell does.
    const joined = path.isAbsolute(expanded) || cwd === "" ? expanded : `${cwd.replace(/\/+$/, "")}/${expanded}`;
    const resolved = realpathLoose(joined);
    if (reached.includes(resolved)) continue;
    if (!allowed.some((folder) => isInside(resolved, folder)) && lexists(joined)) reached.push(resolved);
  }
  return reached;
}

function readLines(file: string): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  for (const raw of readFileSync(file, "utf8").split(/\r\n|\r|\n/)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (isObject(parsed)) lines.push(parsed);
  }
  return lines;
}

export type ToolCall = { session: string; cwd: string; name: string; input: unknown };

/** Every tool call of the assistant in the transcripts, once, though a message written on several lines repeats it. */
export function* toolCalls(transcripts: Iterable<string>): Generator<ToolCall> {
  const seen = new Set<string>();
  for (const transcript of transcripts) {
    for (const line of readLines(transcript)) {
      const message = line["message"];
      if (line["type"] !== "assistant" || !isObject(message)) continue;
      const content = message["content"];
      for (const item of Array.isArray(content) ? content : []) {
        if (!isObject(item) || item["type"] !== "tool_use") continue;
        const id = String(item["id"]);
        if (seen.has(id)) continue;
        seen.add(id);
        yield {
          session: path.basename(transcript, ".jsonl"),
          cwd: String(line["cwd"] ?? ""),
          name: String(item["name"]),
          input: item["input"],
        };
      }
    }
  }
}

function comparePaths(a: string, b: string): number {
  const [x, y] = [a.split(path.sep), b.split(path.sep)];
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  }
  return x.length - y.length;
}

/** The `*.jsonl` files anywhere under `folder`, in path order. */
export function transcriptsUnder(folder: string): string[] {
  let names: string[];
  try {
    names = readdirSync(folder, { recursive: true, encoding: "utf8" });
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => path.join(folder, name))
    .filter((file) => {
      try {
        return statSync(file).isFile();
      } catch {
        return false;
      }
    })
    .sort(comparePaths);
}

/**
 * The transcripts under `folder`, read for web tools and for paths outside the allowed roots:
 * `ok`, the number of `transcripts` and the `violations`, each with its `kind`, `session` and
 * `detail`.
 */
export function scanTranscripts(folder: string, allowedRoots: Iterable<string>): Report {
  const transcripts = transcriptsUnder(folder);
  const allowed = allowedFolders(allowedRoots);
  const violations: Violation[] = [];
  for (const call of toolCalls(transcripts)) {
    if (WEB_TOOLS.includes(call.name)) violations.push({ kind: "web-tool", session: call.session, detail: call.name });
    for (const reached of reachedOutside(call.name, call.input, call.cwd, allowed)) {
      violations.push({ kind: "outside-path", session: call.session, detail: `${call.name} ${reached}` });
    }
  }
  return { ok: violations.length === 0, transcripts: transcripts.length, violations };
}
