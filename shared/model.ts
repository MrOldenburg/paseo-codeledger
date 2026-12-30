import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** The model on this PC that writes the notes. Anything that speaks the OpenAI chat API will do. */
const localModel = z.object({
  /** Renews the notes by itself after code has changed. */
  auto: z.boolean().default(true),
  name: z.string().trim().max(40).default(""),
  url: z.string().trim().max(500).default("http://127.0.0.1:8080"),
  /** What the server calls it. Empty: nothing is set up yet. */
  model: z.string().trim().max(200).default(""),
  /** Starts the server when it's needed. Empty: it is started by hand. */
  command: z.string().trim().max(2000).default(""),
  /** A Paseo provider and model that runs a coding agent on this server, for jobs that change files. Empty: it only writes notes. */
  agent: z.string().trim().max(200).default(""),
  memoryGb: z.number().min(0).max(1000).default(20),
});
export type LocalModel = z.infer<typeof localModel>;
export const modelSettings = defineSettings({ id: "local-model", scope: "host", version: 1, schema: localModel });

/** Asks the server at this address for its models. */
export const checkModel = defineRpc({ name: "model.check", input: z.object({ url: z.string().trim().min(1).max(500) }), output: z.object({ models: z.array(z.string()), error: z.string().nullable() }) });
