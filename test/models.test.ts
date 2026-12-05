import assert from "node:assert/strict"
import { applyCatalog } from "../src/models"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import { Model, Provider } from "@opencode/plugin"
import plugin, { configDirectory, readCache, readConfig, selectProviders } from "../src/server"
import type { Context } from "@opencode/plugin/promise/plugin"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

let saved: readonly Model.Info[] = []
const editor = {
  get: () => undefined,
  add: (input: { models: readonly Model.Info[] }) => { saved = input.models },
} as unknown as ProviderEditor
applyCatalog(editor, {
  id: "gateway", name: "Gateway", baseURL: "https://example.test", apiKey: "test",
  gateway: { data: [{ id: "gpt-test", context_length: 500, created: 1700000000 }, { id: "claude-test" }] },
  official: { providers: { openai: { models: { "gpt-test": { limit: { context: 100, input: 80, output: 20 } } } }, anthropic: { models: { "claude-test": { limit: { context: 300, input: 200, output: 50 } } } }, reseller: { models: { "claude-test": { limit: { context: 999 } } } } } },
})
assert.deepEqual(saved[0].limit, { context: 500, input: 80, output: 20 })
assert.equal(saved[0].time.released, Date.parse("2023-11-14"))
assert.deepEqual(saved[1].limit, { context: 300, input: 200, output: 50 })
applyCatalog(editor, {
  id: "gateway", name: "Gateway", baseURL: "https://example.test", apiKey: "test",
  gateway: { data: [{ id: "claude-sonnet-3-20241022" }, { id: "gpt-image-1" }, { id: "codex-auto-review" }] },
  official: {}, defaultModel: "missing",
})
assert.deepEqual(saved.map((model) => model.name), ["Claude Sonnet 3 (2024-10-22)", "missing"])
const existing = { ...Model.Info.default(Provider.ID.make("gateway"), Model.ID.make("gpt-existing")), variants: [{ id: Model.VariantID.make("custom"), settings: { custom: true } }] }
const updateEditor = {
  get: () => ({ models: new Map([[existing.id, existing]]) }),
  update: (_id: string, callback: (provider: object) => void) => callback({ settings: {} }),
  models: { set: (_id: string, models: readonly Model.Info[]) => { saved = models } },
} as unknown as ProviderEditor
applyCatalog(updateEditor, {
  id: "gateway", name: "Gateway", baseURL: "https://example.test", apiKey: "test",
  gateway: { data: ["gpt-effort", "gpt-null", "gpt-missing", "gpt-malformed", "gpt-existing"].map((id) => ({ id })) },
  official: { providers: { openai: { models: {
    "gpt-effort": { reasoning_options: [{ type: "effort", values: ["low", "high"] }] },
    "gpt-null": { reasoning_options: null },
    "gpt-malformed": { reasoning_options: [{ type: "effort", values: [42] }] },
  } } } },
})
assert.deepEqual(saved[0].variants, ["low", "high"].map((value) => ({ id: value, settings: { reasoningEffort: value } })))
for (const model of saved.slice(1, 4)) assert.deepEqual(model.variants, [])
assert.deepEqual(saved[4].variants, existing.variants)
const dir = await mkdtemp(path.join(process.cwd(), "test-config-"))
const previousDir = process.env.OPENCODE_CONFIG_DIR
const previousXdg = process.env.XDG_CONFIG_HOME
const previousConfig = process.env.OPENCODE_CONFIG
try {
  process.env.OPENCODE_CONFIG_DIR = dir
  process.env.XDG_CONFIG_HOME = "/ignored"
  process.env.OPENCODE_CONFIG = "/ignored/config.json"
  assert.equal(configDirectory(), dir)
  await writeFile(path.join(dir, "opencode.jsonc"), '{ // comment\n "providers": { "gateway": { "settings": { "baseURL": "https://example.test", }, }, }, }')
  assert.deepEqual(await readConfig(configDirectory()), { providers: { gateway: { settings: { baseURL: "https://example.test" } } } })
  await writeFile(path.join(dir, "opencode.json"), '{ /* comment */ "model": "gateway/test", }')
  assert.deepEqual(await readConfig(dir), { model: "gateway/test" })
  const gateway = { name: "Gateway", settings: { baseURL: "http://localhost", apiKey: "mock-only" } }
  await writeFile(path.join(dir, "opencode.json"), JSON.stringify({ providers: { gateway } }))
  assert.deepEqual(selectProviders(await readConfig(dir), undefined), [{ id: "gateway", name: "Gateway", baseURL: "http://localhost", apiKey: "mock-only" }])
  const multiple = { providers: { gateway, other: gateway, incomplete: { settings: { baseURL: "http://localhost" } } } }
  assert.deepEqual(selectProviders(multiple, undefined).map((provider) => provider.id), ["gateway", "other"])
  assert.deepEqual(selectProviders(multiple, "other").map((provider) => provider.id), ["other"])
  assert.deepEqual(selectProviders(multiple, ["other", "gateway", "other", "incomplete"]).map((provider) => provider.reason ?? provider.id), ["other", "gateway", "Missing gateway configuration"])
  assert.deepEqual(selectProviders(multiple, []), [])
  assert.deepEqual(selectProviders({ providers: { incomplete: multiple.providers.incomplete } }, undefined), [])
  await writeFile(path.join(dir, "opencode.json"), '{ invalid }')
  await assert.rejects(readConfig(dir))
  delete process.env.OPENCODE_CONFIG_DIR
  assert.equal(configDirectory(), path.join(homedir(), ".config", "opencode"))
} finally {
  if (previousDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
  else process.env.OPENCODE_CONFIG_DIR = previousDir
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = previousXdg
  if (previousConfig === undefined) delete process.env.OPENCODE_CONFIG
  else process.env.OPENCODE_CONFIG = previousConfig
  await rm(dir, { recursive: true, force: true })
}
console.log("catalog conversion passed")

const catalog = {
  providers: {
    gateway: { url: "https://gateway.test/models", gateway: { data: [{ id: "gpt-test" }] } },
    other: { url: "https://other.test/models", gateway: { data: [{ id: "other-cached" }] } },
  },
  official: { providers: { openai: {} } },
}
assert.deepEqual(readCache(JSON.parse(JSON.stringify(catalog))), { catalogs: new Map(Object.entries(catalog.providers)), official: catalog.official })
for (const invalid of [undefined, {}, { ...catalog, providers: { broken: { url: "https://broken.test/models", gateway: { data: [{ id: "gpt-image-1" }] } } } }, { ...catalog, official: [] }]) assert.equal(readCache(invalid), undefined)

const cacheDir = await mkdtemp(path.join(process.cwd(), "test-cache-"))
const oldDir = process.env.OPENCODE_CONFIG_DIR
const oldFetch = globalThis.fetch
try {
  process.env.OPENCODE_CONFIG_DIR = cacheDir
  await writeFile(path.join(cacheDir, "opencode.json"), JSON.stringify({ providers: {
    gateway: { settings: { baseURL: "https://gateway.test", apiKey: "gateway-key" } },
    other: { settings: { baseURL: "https://other.test", apiKey: "other-key" } },
  } }))
  let stored: unknown = catalog
  let transformed: Record<string, string[]> = {}
  let reloaded: (() => void) | undefined
  let refreshDone = new Promise<void>((resolve) => { reloaded = resolve })
  let officialFails = true
  let otherFails = true
  const requests: [string, string | null][] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push([String(url), new Headers(init?.headers).get("Authorization")])
    if (String(url) === catalog.providers.gateway.url) return new Response(JSON.stringify({ data: [{ id: "gpt-new" }] }))
    if (String(url) === catalog.providers.other.url) {
      if (otherFails) return new Response(null, { status: 500 })
      return new Response(JSON.stringify({ data: [{ id: "other-new" }] }))
    }
    if (officialFails) throw new Error("offline")
    return new Response(JSON.stringify({ providers: {} }))
  }) as typeof fetch
  let transform: (editor: ProviderEditor) => void
  const collect = () => {
    transformed = {}
    transform({
      get: () => undefined,
      add: ({ info, models }: { info: Provider.Info; models: readonly Model.Info[] }) => { transformed[info.id] = models.map((model) => model.id) },
    } as unknown as ProviderEditor)
  }
  const ctx = {
    options: {},
    storage: { get: async () => stored, set: async (_key: string, value: unknown) => { stored = value; reloaded?.() } },
    provider: {
      transform: async (callback: (editor: ProviderEditor) => void) => { transform = callback; collect() },
      reload: async () => collect(),
    },
  } as unknown as Context
  const cleanup = await plugin.setup(ctx)
  assert.deepEqual(transformed, { gateway: ["gpt-test"], other: ["other-cached"] })
  await refreshDone
  assert.deepEqual(transformed, { gateway: ["gpt-new"], other: ["other-cached"] })
  assert.deepEqual(requests, [[catalog.providers.gateway.url, "Bearer gateway-key"], [catalog.providers.other.url, "Bearer other-key"], ["https://models.opencode.ai/catalog.json", null]])
  assert.deepEqual((stored as typeof catalog).official, catalog.official)
  assert.equal((stored as typeof catalog).providers.gateway.gateway.data[0].id, "gpt-new")
  assert.deepEqual((stored as typeof catalog).providers.other, catalog.providers.other)
  if (cleanup) await cleanup()
  for (const invalid of [undefined, { gateway: {} }]) {
    stored = invalid
    officialFails = false
    refreshDone = new Promise<void>((resolve) => { reloaded = resolve })
    const stop = await plugin.setup(ctx)
    assert.deepEqual(transformed, {})
    await refreshDone
    assert.deepEqual(transformed, otherFails ? { gateway: ["gpt-new"] } : { gateway: ["gpt-new"], other: ["other-new"] })
    otherFails = false
    if (stop) await stop()
  }
} finally {
  globalThis.fetch = oldFetch
  if (oldDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
  else process.env.OPENCODE_CONFIG_DIR = oldDir
  await rm(cacheDir, { recursive: true, force: true })
}
console.log("catalog cache passed")
