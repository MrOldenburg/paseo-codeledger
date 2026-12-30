import { spawn } from "node:child_process";

export type Outcome = { result: "passed" | "failed" | "could not check"; output: string };
const KEEP = 4000;

/** Runs a command in the project and judges it by its exit code. A test that hangs has failed; a command that doesn't exist checked nothing. */
export function runCommand(command: string, cwd: string, minutes: number, stop?: AbortSignal): Promise<Outcome> {
  return new Promise((resolve) => {
    let output = "";
    let why = "";
    const child = spawn("bash", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const add = (data: Buffer) => (output = (output + data).slice(-KEEP));
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    // The whole group, because a test script starts programs of its own.
    const kill = (reason: string) => { why = reason; try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ } };
    const timer = setTimeout(() => kill(`It didn't finish in ${minutes} minutes.`), minutes * 60_000);
    const onStop = () => kill("The job was stopped.");
    if (stop?.aborted) onStop();
    stop?.addEventListener("abort", onStop);
    const end = (result: Outcome["result"], note: string) => {
      clearTimeout(timer);
      stop?.removeEventListener("abort", onStop);
      resolve({ result, output: [output.trim(), note].filter(Boolean).join("\n") });
    };
    child.on("error", (e) => end("could not check", String(e)));
    let code: number | null = null;
    const finish = () => {
      if (why) end(stop?.aborted ? "could not check" : "failed", why);
      else if (code === 0) end("passed", "");
      else end(code === 126 || code === 127 ? "could not check" : "failed", `Exit code ${code}`);
    };
    child.on("exit", (c) => {
      code = c;
      // Something it left running must not keep the check waiting, or run into the next one.
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* nothing left */ }
      setTimeout(finish, 2000); // in case a program that left the group still holds the output open
    });
    child.on("close", finish);
  });
}
