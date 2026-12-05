import { Plugin } from "@opencode/plugin"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { parse, type ParseError } from "jsonc-parser"
import { applyCatalog } from "./models"

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown) => typeof value === "string" && value ? value : undefined
const json = async (file: string) => {
  const errors: ParseError[] = []
  const value: unknown = parse(await readFile(file, "utf8"), errors, { allowTrailingComma: true })
  if (errors.length) throw new Error(`Invalid JSONC: ${file}`)
  return object(value)
}
export async function readConfig(configDir: string) {
  const file = path.join(configDir, "opencode.json")
  const content = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return undefined
  })
  if (content === undefined) return json(path.join(configDir, "opencode.jsonc"))
  const errors: ParseError[] = []
  const value: unknown = parse(content, errors, { allowTrailingComma: true })
  if (errors.length) throw new Error(`Invalid JSONC: ${file}`)
  return object(value)
}
export function configDirectory() {
  return process.env.OPENCODE_CONFIG_DIR || path.join(homedir(), ".config", "opencode")
}
export function selectProviders(config: Record<string, unknown>, selected: unknown) {
  const providers = object(config.providers)
  const explicit = text(selected)
  const ids = Array.isArray(selected) ? [...new Set(selected.flatMap((id: unknown) => text(id) ?? []))]
    : explicit ? [explicit] : Object.entries(providers).flatMap(([id, provider]) => {
      const settings = object(object(provider).settings)
      return text(settings.baseURL) && text(settings.apiKey) ? [id] : []
    })
  const single = ids.length === 1
  return ids.map((id) => {
    const provider = object(providers[id])
    const settings = object(provider.settings)
    const baseURL = (single && process.env.OPENCODE_BASE_URL) || text(settings.baseURL)
    const apiKey = (single && process.env.OPENCODE_API_KEY) || text(settings.apiKey)
    if (!baseURL || !apiKey) return { id, reason: "Missing gateway configuration" } as const
    return { id, name: text(provider.name) || id, baseURL, apiKey }
  })
}
const request = async (url: string, key?: string, timeout = 30000): Promise<unknown> => {
  const response = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(timeout) })
  if (!response.ok) throw new Error(`Catalog HTTP ${response.status}`)
  return response.json() as Promise<unknown>
}
const validGateway = (gateway: unknown) => {
  const entries = object(gateway).data ?? object(gateway).models
  return Array.isArray(entries) && entries.some((entry) => {
    const id = object(entry).id
    return typeof id === "string" && id.length > 0 && !/^(gpt-image|codex-auto-review)/.test(id)
  })
}
export function readCache(value: unknown) {
  const cache = object(value)
  if (!cache.official || typeof cache.official !== "object" || Array.isArray(cache.official)) return undefined
  const catalogs = new Map<string, { url: string; gateway: unknown }>()
  for (const [id, value] of Object.entries(object(cache.providers))) {
    const entry = object(value)
    const url = text(entry.url)
    if (url && validGateway(entry.gateway)) catalogs.set(id, { url, gateway: entry.gateway })
  }
  if (!catalogs.size) return undefined
  return { catalogs, official: cache.official }
}
const defaultModel = (config: Record<string, unknown>, id: string, single: boolean) => {
  const selected = text(config.model)
  return (single && process.env.OPENCODE_DEFAULT_MODEL) || (selected?.startsWith(`${id}/`) ? selected.slice(id.length + 1) : undefined)
}
const catalogURL = (baseURL: string, single: boolean) => (single && process.env.OPENCODE_MODEL_CATALOG_URL) || `${baseURL.replace(/\/$/, "")}/models`
type Snapshot = Parameters<typeof applyCatalog>[1] & { url: string }

export default Plugin.define({
  id: "ronigooja.models",
  async setup(ctx) {
    const configDir = configDirectory()
    const interval = typeof ctx.options.interval === "number" && Number.isFinite(ctx.options.interval) && ctx.options.interval >= 1 && ctx.options.interval <= 2147483 ? ctx.options.interval : 86400
    let snapshots = new Map<string, Snapshot>()
    let running = false
    let stopped = false
    try {
      const cache = readCache(await ctx.storage.get("catalog"))
      if (cache) {
        const config = await readConfig(configDir)
        const providers = selectProviders(config, ctx.options.provider)
        const single = providers.length === 1
        for (const provider of providers) {
          if ("reason" in provider) continue
          const entry = cache.catalogs.get(provider.id)
          if (entry?.url !== catalogURL(provider.baseURL, single)) continue
          snapshots.set(provider.id, { ...provider, ...entry, official: cache.official, defaultModel: defaultModel(config, provider.id, single) })
        }
      }
    } catch {
    }
    const refresh = async () => {
      if (running || stopped) return
      running = true
      try {
        const config = await readConfig(configDir)
        const providers = selectProviders(config, ctx.options.provider)
        const single = providers.length === 1
        let refreshed = false
        const next = await Promise.all(providers.map(async (provider) => {
          const { id } = provider
          if ("reason" in provider) {
            console.warn(`[models] ${id}: ${provider.reason}; synchronization skipped`)
            return
          }
          const url = catalogURL(provider.baseURL, single)
          let gateway: unknown
          try {
            gateway = await request(url, provider.apiKey)
            if (!validGateway(gateway)) throw new Error("Invalid gateway catalog")
            refreshed = true
          } catch {
            console.warn(`[models] ${id}: gateway catalog refresh failed`)
            const previous = snapshots.get(id)
            if (previous?.url !== url) return
            gateway = previous.gateway
          }
          return { ...provider, url, gateway, defaultModel: defaultModel(config, id, single) }
        }))
        if (!refreshed || stopped) return
        const fallback = snapshots.values().next().value?.official ?? {}
        const official = await request(process.env.OPENCODE_OFFICIAL_CATALOG_URL || "https://models.opencode.ai/catalog.json", undefined, 60000).then(object).catch(() => fallback)
        if (stopped) return
        const previous = snapshots
        snapshots = new Map(next.flatMap((entry) => entry ? [[entry.id, { ...entry, official }]] : []))
        try {
          await ctx.provider.reload()
        } catch (error) {
          snapshots = previous
          throw error
        }
        const cached = Object.fromEntries([...snapshots].map(([id, { url, gateway }]) => [id, { url, gateway }]))
        await ctx.storage.set("catalog", { providers: cached, official } as Parameters<typeof ctx.storage.set>[1]).catch(() => {})
      } catch {
        console.warn("[models] Catalog synchronization failed")
      } finally {
        running = false
      }
    }
    await ctx.provider.transform((editor) => {
      for (const snapshot of snapshots.values()) applyCatalog(editor, snapshot)
    })
    void refresh()
    const timer = setInterval(() => void refresh(), interval * 1000)
    return () => { stopped = true; clearInterval(timer) }
  },
})
