import { spawn } from "child_process"
import { loadConfig } from "../config/index.js"
import { listModels } from "../registry/index.js"
import { recoverLiveInstances } from "../supervisor/reconcile.js"
import {
  clearPersistedRouter,
  getPersistedRouter,
  pidAlive,
  savePersistedRouter,
  type PersistedRouter
} from "../supervisor/state.js"

function shouldManageIngress(): boolean {
  return loadConfig().router.enabled
}

export async function routerHealthy(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(Math.max(1, timeoutMs))
    })
    if (!res.ok) return false
    if (typeof res.headers?.get === "function" && res.headers.get("x-athanor-router") !== "1") {
      return false
    }
    return true
  } catch {
    return false
  }
}

async function stopRouterPid(pid: number, waitMs = 500): Promise<void> {
  if (!pidAlive(pid)) return
  try { process.kill(pid, "SIGTERM") } catch { /* already gone */ }
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function currentRouterProcess(): Promise<PersistedRouter | undefined> {
  const persisted = getPersistedRouter()
  if (!persisted) return undefined
  if (!pidAlive(persisted.pid)) {
    clearPersistedRouter()
    return undefined
  }
  const cfg = loadConfig().router
  if (persisted.host !== cfg.host || persisted.port !== cfg.port) {
    await stopRouterPid(persisted.pid)
    clearPersistedRouter()
    return undefined
  }
  if (!(await routerHealthy(persisted.host, persisted.port))) {
    await stopRouterPid(persisted.pid)
    clearPersistedRouter()
    return undefined
  }
  return persisted
}

async function waitForRouterHealthy(host: string, port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    if (await routerHealthy(host, port, Math.min(1500, remaining))) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`router did not become healthy on http://${host}:${port} within ${timeoutMs}ms`)
}

function currentEntrypoint(): { cmd: string; args: string[] } {
  const script = process.argv[1]
  if (!script) throw new Error("cannot determine current athanor entrypoint")
  return {
    cmd: process.execPath,
    args: [...process.execArgv, script, "__router_service"]
  }
}

export async function ensureIngress(): Promise<PersistedRouter | undefined> {
  if (!shouldManageIngress()) return undefined

  const existing = await currentRouterProcess()
  if (existing) return existing

  const cfg = loadConfig().router
  const { cmd, args } = currentEntrypoint()
  const child = spawn(cmd, args, {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ATHANOR_ROUTER_SERVICE: "1" }
  })
  if (!child.pid) throw new Error("failed to start detached router service")
  child.unref()

  const router = {
    pid: child.pid,
    host: cfg.host,
    port: cfg.port,
    startedAt: Date.now()
  }
  try {
    await waitForRouterHealthy(router.host, router.port)
  } catch (err) {
    await stopRouterPid(child.pid)
    throw err
  }
  savePersistedRouter(router)
  return router
}

export async function stopIngressIfIdle(stopInProcess: () => Promise<void>): Promise<void> {
  if (!shouldManageIngress()) return
  if (process.env.ATHANOR_TUI_ACTIVE === "1") return
  const recovered = await recoverLiveInstances(listModels(), [])
  if (recovered.length > 0) return

  const persisted = await currentRouterProcess()
  if (!persisted) {
    await stopInProcess()
    return
  }

  await stopRouterPid(persisted.pid)
  clearPersistedRouter()
}

export async function reconcileIngressForCurrentState(): Promise<void> {
  const persisted = getPersistedRouter()
  if (!shouldManageIngress()) {
    if (persisted && pidAlive(persisted.pid) && await routerHealthy(persisted.host, persisted.port)) {
      await stopRouterPid(persisted.pid)
    }
    clearPersistedRouter()
    return
  }
  // Ingress is part of normal athanor operation: keep it available
  // while the app is active, and leave the detached companion running
  // across UI exits when models remain active.
  await ensureIngress()
  if (persisted && !(await currentRouterProcess())) clearPersistedRouter()
}
