import type { PluginServerContext } from "@getpaseo/plugin/server";
import { mkdir } from "node:fs/promises";
import { openDb } from "./server/db";
import { DATA_DIR, DB_FILE } from "./server/duckdb";
import { createJobsInPaseo } from "./server/jobs-in-paseo";
import { createProject } from "./server/project";
import { askLocal, browseCode, clearAsked, decideJob, explainCode, listDocuments, listThreads, moveJob, readThread, findFunctions, readAsked, readFunction, readJob, readLive, readPath, readReach, readWriting, startJob } from "./shared/job";
import { checkModel } from "./shared/model";
import { addHere, allowNotes, projectAt, readHome, removeProject, waitingNotes, readScan, startScan } from "./shared/project";

export default async function contribute(server: PluginServerContext) {
  await mkdir(DATA_DIR, { recursive: true });
  // Held open for as long as the plugin runs. DuckDB lets only one program use the file.
  const db = await openDb(DB_FILE);
  const project = await createProject(server, db);
  server.handle(startScan, (input) => project.start(input));
  server.handle(readScan, () => project.read());
  server.handle(addHere, (input) => project.here(input));
  server.handle(projectAt, ({ cwd }) => project.at(cwd));
  const jobs = await createJobsInPaseo(server, db);
  project.onTurn((...a) => void jobs.turned(...a).catch((e: unknown) => console.log(`[notes] ${e}`)));
  server.handle(waitingNotes, () => jobs.waitingNotes());
  server.handle(removeProject, async ({ project: id }) => { await project.remove(id); return {}; });
  server.handle(readHome, ({ project: id }) => jobs.home(id));
  server.handle(allowNotes, ({ project }) => { jobs.allowNotes(project); return {}; });
  server.handle(checkModel, ({ url }) => jobs.models(url));
  server.handle(readJob, async ({ id, project: of }) => ({ job: await jobs.view(id, of), waiting: await jobs.waiting() }));
  server.handle(readWriting, () => jobs.writing());
  server.handle(readLive, ({ workspaceId }) => jobs.live(workspaceId));
  server.handle(findFunctions, (input) => jobs.find(input));
  server.handle(listDocuments, () => jobs.documents());
  server.handle(listThreads, () => jobs.threads());
  server.handle(readThread, ({ job }) => jobs.thread(job));
  server.handle(browseCode, ({ project, file }) => jobs.browse(project, file));
  server.handle(askLocal, ({ project, question }) => { void jobs.ask.ask(project, question); return {}; });
  server.handle(readAsked, ({ project }) => jobs.ask.read(project));
  server.handle(clearAsked, ({ project }) => { jobs.ask.clear(project); return {}; });
  server.handle(readReach, ({ id }) => jobs.reach(id));
  server.handle(readPath, ({ from, to }) => jobs.path(from, to));
  server.handle(readFunction, ({ id }) => jobs.card(id));
  server.handle(startJob, async (input) => ({ id: await jobs.start(input) }));
  server.handle(explainCode, async (input) => ({ id: await jobs.explain(input) }));
  server.handle(decideJob, async (input) => { await jobs.decide(input); return {}; });
  server.handle(moveJob, async ({ id, to }) => { await jobs.move(id, to); return {}; });
  return async () => {
    project.close();
    await jobs.close();
    await db.close();
  };
}
