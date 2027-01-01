import type { PluginServerContext } from "@getpaseo/plugin/server";
import { mkdir } from "node:fs/promises";
import { openDb } from "./server/db";
import { DATA_DIR, DB_FILE } from "./server/duckdb";
import { createJobsInPaseo } from "./server/jobs-in-paseo";
import { createProject } from "./server/project";
import { browseCode, decideJob, explainCode, listDocuments, listThreads, moveJob, readThread, findFunctions, readFunction, readJob, readLive, readPath, readReach, readWriting } from "./shared/job";
import { checkModel } from "./shared/model";
import { addHere, projectAt, readHome, removeProject, readScan, startScan } from "./shared/project";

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
  server.handle(removeProject, async ({ project: id }) => { await jobs.without(id, () => project.remove(id)); return {}; });
  server.handle(readHome, ({ project: id }) => jobs.home(id));
  server.handle(checkModel, ({ url }) => jobs.models(url));
  server.handle(readJob, async ({ id, project: of }) => ({ job: await jobs.view(id, of), waiting: await jobs.waiting() }));
  server.handle(readWriting, () => jobs.writing());
  server.handle(readLive, ({ workspaceId }) => jobs.live(workspaceId));
  server.handle(findFunctions, (input) => jobs.find(input));
  server.handle(listDocuments, () => jobs.documents());
  server.handle(listThreads, () => jobs.threads());
  server.handle(readThread, ({ job }) => jobs.thread(job));
  server.handle(browseCode, ({ project, file }) => jobs.browse(project, file));
  server.handle(readReach, ({ id }) => jobs.reach(id));
  server.handle(readPath, ({ from, to }) => jobs.path(from, to));
  server.handle(readFunction, ({ id }) => jobs.card(id));
  server.handle(explainCode, async (input) => ({ id: await jobs.explain(input) }));
  server.handle(decideJob, async (input) => { await jobs.decide(input); return {}; });
  server.handle(moveJob, async ({ id, to }) => { await jobs.move(id, to); return {}; });
  return async () => {
    project.close();
    await jobs.close();
    await db.close();
  };
}
