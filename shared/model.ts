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
  /** The most functions in one request. With too many, a small model begins to mix things up. */
  functions: z.number().int().min(1).max(50).default(15),
  /** The most characters of code in one request. A single function that is longer still goes as a whole. */
  code: z.number().int().min(1000).max(200_000).default(25_000),
  /** Has the model compare each document with the code, and correct it, before it is kept. */
  check: z.boolean().default(true),
});
export type LocalModel = z.infer<typeof localModel>;
export const modelSettings = defineSettings({ id: "local-model", scope: "host", version: 1, schema: localModel });

/** Asks the server at this address for its models. */
export const checkModel = defineRpc({ name: "model.check", input: z.object({ url: z.string().trim().min(1).max(500) }), output: z.object({ models: z.array(z.string()), error: z.string().nullable() }) });
