import { z } from "zod";
import { entryId } from "../protocol.ts";

const delivery = z.enum(["one-at-a-time", "all"]);
export const piMode = z.enum(["standard", "plan", "read", "chat"]);
const label = z.string().min(1).max(256).regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const bookmarkText = z.string().trim().min(1).max(96).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const cwd = z.string().min(1).max(4096);

const provider = z.object({
  id: label, name: label, models: z.int().nonnegative(), available: z.int().nonnegative(), active: z.boolean(),
  configured: z.boolean(), oauth: z.boolean(), source: z.enum([
    "stored", "runtime", "environment", "fallback", "models_json_key", "models_json_command",
  ]).optional().catch(undefined),
});
const tool = z.object({
  name: label, active: z.boolean(), builtin: z.boolean(), exposure: z.enum(["direct", "model-only", "codemode", "deferred"]),
});

function list<T extends z.ZodType>(schema: T) {
  return z.array(schema.optional().catch(undefined)).catch([]).transform(items =>
    items.filter(item => item !== undefined).slice(0, 2048));
}

export const inventory = z.object({
  providers: list(provider), tools: list(tool), skills: list(label), prompts: list(label),
  modelsError: z.boolean().catch(false),
  extensions: list(z.object({ name: label, enabled: z.boolean() })),
  mcpServers: list(z.object({ name: label, status: z.enum(["enabled", "idle", "disabled"]), toolCount: z.int().nonnegative() })),
});

export const providerSettings = z.strictObject({
  steeringMode: delivery.optional(),
  followUpMode: delivery.optional(),
  autoRetry: z.boolean().optional(),
  askBeforeTools: z.boolean().optional(),
  mode: piMode.optional(),
  activeTools: z.array(label).max(2048).optional(),
}).refine(value => value.activeTools === undefined || value.mode === undefined || value.mode === "standard");

export const providerControl = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("bookmark"), targetId: entryId, expectedLeafId: entryId.nullable(), label: bookmarkText.nullable() }),
  z.strictObject({ action: z.literal("cycleModel") }),
  z.strictObject({ action: z.literal("cycleThinking") }),
  z.strictObject({ action: z.literal("abortRetry") }),
  z.strictObject({ action: z.literal("reload") }),
  z.strictObject({ action: z.literal("exportHtml") }),
  z.strictObject({
    action: z.literal("bash"), command: z.string().min(1).max(8192).refine(value =>
      value.trim().length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)),
    cwd, confirm: z.literal(true), excludeFromContext: z.boolean(), clientMessageId: z.uuid(),
  }),
  z.strictObject({ action: z.literal("abortBash"), cwd, id: z.uuid() }),
]);
export type ProviderAction = z.infer<typeof providerControl>;
