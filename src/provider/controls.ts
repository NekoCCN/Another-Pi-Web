import { z } from "zod";
import { entryId } from "../protocol.ts";

const delivery = z.enum(["one-at-a-time", "all"]);
export const piMode = z.enum(["standard", "plan", "read", "chat"]);
const label = z.string().min(1).max(256).regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const bookmarkText = z.string().trim().min(1).max(96).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const cwd = z.string().min(1).max(4096);
const thinkingLevel = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const scopeRevision = z.string().regex(/^[a-f0-9]{64}$/u);
const mcpName = z.string().regex(/^[\w-]{1,128}$/u);
const selected = { name: mcpName, revision: scopeRevision };
const review = { ...selected, receipt: z.uuidv4(), confirmed: z.literal(true) };
const flow = { ...selected, flowId: z.uuidv4() };
export const mcpAuthControl = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("mcpAuthRead"), ...selected }),
  z.strictObject({ action: z.literal("mcpLogin"), ...review }),
  z.strictObject({ action: z.literal("mcpLogout"), ...review }),
  z.strictObject({ action: z.literal("mcpLoginPoll"), ...flow }),
  z.strictObject({ action: z.literal("mcpLoginCancel"), ...flow }),
  z.strictObject({ action: z.literal("mcpLoginSave"), ...flow, confirmed: z.literal(true) }),
]);
export type McpAuthControl = z.infer<typeof mcpAuthControl>;
const mcpExposure = z.enum(["direct", "deferred", "codemode", "hidden"]);
export const mcpView = z.strictObject({
  revision: scopeRevision, skipped: z.int().nonnegative(),
  servers: z.array(z.strictObject({ name: mcpName, transport: z.enum(["stdio", "http"]), enabled: z.boolean(),
    exposure: mcpExposure, overrides: z.int().nonnegative() })).max(512),
});
export type McpView = z.infer<typeof mcpView>;
export const trustView = z.strictObject({
  revision: scopeRevision, saved: z.boolean().nullable(), inherited: z.boolean(),
});
export const scopeView = z.strictObject({
  revision: scopeRevision, patterns: z.array(label).max(256),
});
const paletteColor = z.string().regex(/^#[0-9a-f]{6}$/u);
export const packageView = z.strictObject({
  revision: scopeRevision, partial: z.boolean(),
  preview: z.strictObject({ id: scopeRevision, palette: z.strictObject({
    accent: paletteColor, wash: paletteColor, base: paletteColor,
  }).nullable() }).optional(),
  groups: z.array(z.strictObject({
    source: label, version: label.optional(), kind: z.enum(["npm", "git", "local", "builtin", "profile"]),
    registration: z.strictObject({ id: scopeRevision, registered: z.boolean() }).optional(),
    status: z.enum(["ready", "blocked", "missing", "version", "unsupported"]), filtered: z.boolean(),
    resources: z.array(z.strictObject({
      id: scopeRevision, kind: z.enum(["extensions", "skills", "prompts", "themes"]),
      path: label, enabled: z.boolean(), editable: z.boolean(),
    })).max(1024),
  })).max(194),
});
// Numbers reference unchanged patterns in the confirmed revision. Only exact,
// currently available model identities can be added to the shared profile.
export const scopeControl = z.discriminatedUnion("action", [
  ...mcpAuthControl.options,
  z.strictObject({ action: z.literal("scopeRead") }),
  z.strictObject({ action: z.literal("packagesRead"), themeId: scopeRevision.optional() }),
  z.strictObject({ action: z.literal("trustRead"), cwd }),
  z.strictObject({ action: z.literal("trustSet"), cwd, revision: scopeRevision, receipt: z.uuidv4(),
    trusted: z.boolean(), confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal("mcpRead") }),
  z.strictObject({ action: z.literal("mcpSet"), revision: scopeRevision, name: mcpName, confirmed: z.literal(true),
    enabled: z.boolean().optional(), exposure: mcpExposure.optional() })
    .refine(row => (row.enabled === undefined) !== (row.exposure === undefined)),
  z.strictObject({ action: z.literal("mcpReconnect"), revision: scopeRevision, name: mcpName, confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal("packageSet"), revision: scopeRevision, id: scopeRevision,
    registration: z.literal(true).optional(), enabled: z.boolean(), confirmed: z.literal(true) }),
  z.strictObject({
    action: z.literal("scopeSet"), confirmed: z.literal(true), revision: scopeRevision,
    items: z.array(z.union([z.int().min(0).max(255), z.strictObject({
      provider: z.string().max(120).regex(/^[\w.-]+$/u),
      modelId: z.string().max(250).regex(/^[\w./:@+-]+$/u),
    }).refine(({ provider, modelId }) => provider.length + modelId.length < 256)])).max(256)
      .refine(items => new Set(items.map(item => typeof item === "number" ? item : item.provider + "/" + item.modelId)).size === items.length),
  }),
]);
export type ScopeControl = z.infer<typeof scopeControl>;
export type ScopeView = z.infer<typeof scopeView> | z.infer<typeof packageView> | z.infer<typeof trustView> | McpView;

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
  scopedModels: z.array(z.object({ provider: label, id: label, thinkingLevel: thinkingLevel.optional() }))
    .max(512).optional().catch(undefined),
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

const llama = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("list") }),
  z.strictObject({ operation: z.literal("sync"), revision: scopeRevision, confirmed: z.literal(true) }),
  z.strictObject({ operation: z.enum(["load", "unload"]), model: label.max(200),
    revision: scopeRevision, confirmed: z.literal(true) }),
  z.strictObject({ operation: z.literal("download"), revision: scopeRevision,
    model: z.string().max(200).regex(/^[a-z0-9][a-z0-9_-]{0,95}\/[a-z0-9][\w.-]{0,95}(?::[a-z0-9][\w.-]{0,31})?$/iu)
      .refine(value => !value.includes("..")), confirmed: z.literal(true) }),
]);
export const llamaResult = z.object({
  status: z.enum(["ready", "unconfigured", "local", "changed", "unavailable", "unconfirmed"]),
  origin: z.string().max(64).optional(), revision: scopeRevision.optional(), synced: z.boolean().optional(), submitted: z.boolean().optional(),
  models: z.array(z.object({ id: label.max(200), state: z.enum(["unloaded", "loading", "loaded", "downloading", "sleeping", "incomplete", "unloading"]),
    failed: z.boolean(), context: z.int().positive().optional(), bytes: z.int().positive().optional() })).max(512).optional(),
});

export const providerControl = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("piChildTranscript"), callId: z.string().min(1).max(256), index: z.int().min(0).max(31) }),
  z.strictObject({ action: z.literal("report"), confirmed: z.literal(true), includeDetails: z.boolean(),
    reason: z.string().trim().max(2000).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/u) }),
  z.strictObject({ action: z.literal("bookmark"), targetId: entryId, expectedLeafId: entryId.nullable(), label: bookmarkText.nullable() }),
  z.strictObject({ action: z.literal("llama"), input: llama }),
  z.strictObject({ action: z.literal("cycleModel") }),
  z.strictObject({ action: z.literal("cycleThinking") }),
  z.strictObject({ action: z.literal("abortRetry") }),
  z.strictObject({ action: z.literal("reload") }),
  z.strictObject({ action: z.literal("exportHtml") }),
  z.strictObject({ action: z.literal("journalCheck") }),
  z.strictObject({ action: z.literal("exportJsonl"), scope: z.enum(["branch", "all", "text"]), confirmed: z.literal(true) }),
  z.strictObject({
    action: z.literal("bash"), command: z.string().min(1).max(8192).refine(value =>
      value.trim().length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)),
    cwd, confirm: z.literal(true), excludeFromContext: z.boolean(), clientMessageId: z.uuid(),
  }),
  z.strictObject({ action: z.literal("abortBash"), cwd, id: z.uuid() }),
]);
export type ProviderAction = z.infer<typeof providerControl>;
