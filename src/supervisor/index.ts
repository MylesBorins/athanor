import { spawn } from "child_process"
import { EventEmitter } from "events"
import * as fs from "fs"
import type { ActiveInstance, ModelEntry } from "../types/index.js"
import { buildCommandFor, getAdapter } from "../adapters/index.js"
import { waitForHealthy, probeHealth, probeRuntimeModelId } from "../adapters/health.js"
import { loadConfig } from "../config/index.js"
import { openLogFile, logFilePath } from "./logs.js"
import { decide } from "./policies.js"
import {
  loadPersistedInstances,
  pidAlive,
  savePersistedInstances
} from "./state.js"
import { listModels, touchModelLastUsed } from "../registry/index.js"
import { awaitIdle } from "./inflight.js"
import { recoverLiveInstances } from "./reconcile.js"

export interface SupervisorEventMap {
  starting: (entry: ModelEntry) => void
  running: (instance: ActiveInstance) => void
  stopped: (id: string) => void
  exit: (id: string, code: number | null, signal: NodeJS.Signals | null) => void
  error: (id: string, error: Error) => void
  evicted: (evictedId: string, triggeringEntry: ModelEntry) => void
}

export class Supervisor extends EventEmitter {
  private instances = new Map<string, ActiveInstance>()
  private readyPromise: Promise<void>
  private pendingStarts = new Map<string, Promise<ActiveInstance>>()
  private startAbortControllers = new Map<string, AbortController>()
  private startQueue: Promise<void> = Promise.resolve()
  private ownedPids = new Set<number>()

  constructor() {
    super()
    // Default no-op error handler prevents unhandled 'error' event exceptions
    // when consumers haven't registered an explicit error listener.
    this.on("error", () => {})
    this.readyPromise = this.reattach()
  }

  override emit<K extends keyof SupervisorEventMap>(event: K, ...args: Parameters<SupervisorEventMap[K]>): boolean
  override emit(event: string | symbol, ...args: any[]): boolean {
    return super.emit(event, ...args)
  }

  override on<K extends keyof SupervisorEventMap>(event: K, listener: SupervisorEventMap[K]): this
  override on(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.on(event, listener)
  }

  override once<K extends keyof SupervisorEventMap>(event: K, listener: SupervisorEventMap[K]): this
  override once(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.once(event, listener)
  }

  override off<K extends keyof SupervisorEventMap>(event: K, listener: SupervisorEventMap[K]): this
  override off(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.off(event, listener)
  }

  override removeListener<K extends keyof SupervisorEventMap>(event: K, listener: SupervisorEventMap[K]): this
  override removeListener(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.removeListener(event, listener)
  }

  async ready(): Promise<void> {
    await this.readyPromise
  }

  private async reattach(): Promise<void> {
    const persisted = loadPersistedInstances()
    const entries = listModels()
    const validPersisted = await this.recoverPersistedInstances(entries, persisted)
    this.instances = new Map(validPersisted.map(inst => [inst.id, inst]))
    this.persist()
    const recovered = await recoverLiveInstances(entries, validPersisted)
    this.instances = new Map(recovered.map(inst => [inst.id, inst]))
    this.persist()
  }

  private unmanagedInstanceError(entry: Pick<ModelEntry, "slug" | "port">): Error {
    return new Error(
      `cannot manage ${entry.slug}: model is serving on :${entry.port} but athanor does not know its PID`
    )
  }

  private async ensureStartable(entry: ModelEntry, abortSignal?: AbortSignal): Promise<ActiveInstance | undefined> {
    const existing = this.instances.get(entry.id)
    if (!existing) return undefined
    if (existing.status === "running" && pidAlive(existing.pid)) return existing
    if (existing.status === "starting" && pidAlive(existing.pid)) {
      const cfg = loadConfig()
      await waitForHealthy(entry.runtime, entry.port, {
        timeoutMs: cfg.supervisor.startupTimeoutMs,
        intervalMs: cfg.supervisor.healthPollIntervalMs,
        abort: abortSignal
      })
      const refreshed = this.get(entry.id)
      return refreshed ?? { ...existing, status: "running" }
    }
    if (await probeHealth(entry.runtime, entry.port, 400)) {
      throw this.unmanagedInstanceError(entry)
    }
    this.instances.delete(entry.id)
    this.persist()
  }

  private async recoverPersistedInstances(
    entries: ModelEntry[],
    persisted: ActiveInstance[]
  ): Promise<ActiveInstance[]> {
    const byId = new Map(entries.map(entry => [entry.id, entry]))
    const recovered: ActiveInstance[] = []
    for (const inst of persisted) {
      if (!pidAlive(inst.pid)) continue
      const entry = byId.get(inst.id)
      if (!entry) continue
      if (!(await probeHealth(entry.runtime, entry.port, 400))) continue
      if (!(await probeRuntimeModelId(entry, 800))) continue
      recovered.push({ ...inst, status: "running" })
    }
    return recovered
  }

  private syncWithPersistedState(): void {
    const persisted = loadPersistedInstances()
    const persistedMap = new Map(persisted.map(inst => [inst.id, inst]))
    
    // Remove any memory instances that are no longer in persisted state
    for (const id of this.instances.keys()) {
      if (!persistedMap.has(id)) {
        this.instances.delete(id)
      }
    }
    
    // Add or update instances from persisted state
    for (const inst of persisted) {
      this.instances.set(inst.id, inst)
    }
  }

  private persist(): void {
    savePersistedInstances([...this.instances.values()])
  }

  list(): ActiveInstance[] {
    this.syncWithPersistedState()
    return [...this.instances.values()]
  }

  get(id: string): ActiveInstance | undefined {
    this.syncWithPersistedState()
    return this.instances.get(id)
  }

  touch(id: string, at = Date.now()): void {
    const inst = this.instances.get(id)
    if (!inst) return
    inst.lastUsedAt = at
    this.persist()
  }

  async start(entry: ModelEntry): Promise<ActiveInstance> {
    await this.ready()
    const pending = this.pendingStarts.get(entry.id)
    if (pending) return pending

    const controller = new AbortController()
    this.startAbortControllers.set(entry.id, controller)

    const prev = this.startQueue
    let release!: () => void
    this.startQueue = new Promise<void>(resolve => { release = resolve })

    const run = (async (): Promise<ActiveInstance> => {
      await prev
      try {
        if (controller.signal.aborted) {
          throw new Error(`Startup of ${entry.slug} aborted`)
        }
        this.syncWithPersistedState()
        const existing = await this.ensureStartable(entry, controller.signal)
        if (existing) return existing
        return await this.startInternal(entry, controller.signal)
      } finally {
        release()
      }
    })()

    this.pendingStarts.set(entry.id, run)
    try {
      return await run
    } finally {
      if (this.pendingStarts.get(entry.id) === run) {
        this.pendingStarts.delete(entry.id)
        this.startAbortControllers.delete(entry.id)
      }
    }
  }

  private async startInternal(entry: ModelEntry, abortSignal: AbortSignal): Promise<ActiveInstance> {
    const cfg = loadConfig()
    const { stopBeforeStart } = decide(
      cfg.supervisor.policy,
      cfg.supervisor.maxConcurrent,
      this.list(),
      entry
    )
    for (const id of stopBeforeStart) {
      this.emit("evicted", id, entry)
      await this.stop(id)
    }

    if (await probeHealth(entry.runtime, entry.port, 500)) {
      const err = new Error(
        `Port ${entry.port} already in use by another process; stop it or reassign the model's port.`
      )
      this.emit("error", entry.id, err)
      throw err
    }

    if (abortSignal.aborted) {
      throw new Error(`Startup of ${entry.slug} aborted`)
    }

    this.emit("starting", entry)
    const { cmd, args, env: adapterEnv } = buildCommandFor(entry)
    const stdoutLog = openLogFile(entry.slug, process.pid)
    let logFdClosed = false
    try {
      const proc = spawn(cmd, args, {
        detached: true,
        stdio: ["ignore", stdoutLog.fd, stdoutLog.fd],
        // Adapter env is layered onto the parent env so runtime-specific
        // switches (HF_HUB_OFFLINE for MLX, etc.) take effect without
        // dropping PATH or other inherited vars the binaries need.
        env: adapterEnv ? { ...process.env, ...adapterEnv } : process.env
      })
      fs.closeSync(stdoutLog.fd)
      logFdClosed = true

      let spawnError: Error | null = null
      proc.on("error", err => {
        spawnError = err
      })

      if (!proc.pid) {
        const detail = spawnError ? `: ${(spawnError as Error).message}` : ""
        throw new Error(`Failed to execute '${cmd}'${detail}`)
      }
      const childPid = proc.pid
      this.ownedPids.add(childPid)
      proc.unref()

      proc.on("exit", (code, signal) => {
        const tracked = this.instances.get(entry.id)
        if (tracked && tracked.pid === childPid) {
          this.instances.delete(entry.id)
          this.persist()
        }
        this.ownedPids.delete(childPid)
        this.emit("exit", entry.id, code, signal)
      })

      const now = Date.now()
      const instance: ActiveInstance = {
        id: entry.id,
        slug: entry.slug,
        runtime: entry.runtime,
        port: entry.port,
        pid: childPid,
        startedAt: now,
        lastUsedAt: now,
        status: "starting",
        logFile: logFilePath(entry.slug, childPid),
        spawnStartedAt: now,
        spawnedAt: now
      }
      try {
        fs.renameSync(stdoutLog.path, instance.logFile)
      } catch {
        instance.logFile = stdoutLog.path
      }
      this.instances.set(entry.id, instance)
      this.persist()

      const startupAbort = new AbortController()
      const onParentAbort = (): void => startupAbort.abort()
      if (abortSignal.aborted) {
        startupAbort.abort()
      } else {
        abortSignal.addEventListener("abort", onParentAbort, { once: true })
      }

      let startupErrorHandler: ((err: Error) => void) | null = null
      let startupExitHandler: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null
      const detachStartupListeners = (): void => {
        if (startupErrorHandler) {
          proc.off("error", startupErrorHandler)
          startupErrorHandler = null
        }
        if (startupExitHandler) {
          proc.off("exit", startupExitHandler)
          startupExitHandler = null
        }
      }

      const spawnPromise = new Promise<never>((_, reject) => {
        if (spawnError) {
          reject(new Error(`Failed to execute '${cmd}': ${(spawnError as Error).message}`))
          return
        }
        if (proc.exitCode !== null || proc.signalCode !== null) {
          if (abortSignal.aborted) {
            reject(new Error(`Startup of ${entry.slug} aborted`))
          } else {
            const reason = proc.signalCode ? `signal ${proc.signalCode}` : `code ${proc.exitCode}`
            reject(new Error(`${entry.slug} exited prematurely during startup (${reason})`))
          }
          return
        }
        startupErrorHandler = (err: Error) => {
          reject(new Error(`Failed to execute '${cmd}': ${err.message}`))
        }
        startupExitHandler = (code: number | null, signal: NodeJS.Signals | null) => {
          if (abortSignal.aborted) {
            reject(new Error(`Startup of ${entry.slug} aborted`))
            return
          }
          const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`
          reject(new Error(`${entry.slug} exited prematurely during startup (${reason})`))
        }
        proc.once("error", startupErrorHandler)
        proc.once("exit", startupExitHandler)
      })

      try {
        await Promise.race([
          waitForHealthy(entry.runtime, entry.port, {
            timeoutMs: cfg.supervisor.startupTimeoutMs,
            intervalMs: cfg.supervisor.healthPollIntervalMs,
            abort: startupAbort.signal
          }),
          spawnPromise
        ])
        detachStartupListeners()
        const healthyNow = Date.now()
        instance.status = "running"
        instance.healthyAt = healthyNow
        instance.lastUsedAt = healthyNow
        this.persist()
        touchModelLastUsed(entry.id, healthyNow)
        this.emit("running", instance)
        return instance
      } catch (err) {
        detachStartupListeners()
        startupAbort.abort()
        await this.killPid(childPid)
        if (this.instances.get(entry.id)?.pid === childPid) {
          this.instances.delete(entry.id)
          this.persist()
        }
        throw err
      } finally {
        abortSignal.removeEventListener("abort", onParentAbort)
      }
    } catch (err) {
      if (!logFdClosed) {
        try { fs.closeSync(stdoutLog.fd) } catch { /* already closed */ }
      }
      const error = err instanceof Error ? err : new Error(String(err))
      this.emit("error", entry.id, error)
      throw err
    }
  }

  async stop(id: string, opts?: { drain?: boolean }): Promise<boolean> {
    await this.ready()
    this.syncWithPersistedState()
    const abortCtrl = this.startAbortControllers.get(id)
    if (abortCtrl) {
      abortCtrl.abort()
    }
    const inst = this.instances.get(id)
    if (!inst) return false
    if (!pidAlive(inst.pid)) {
      if (await probeHealth(inst.runtime, inst.port, 400)) {
        // Port is still responding but we have no valid PID — athanor lost
        // track of the process (e.g. pid:-1 persisted after a crash). Evict
        // the entry so stop/restart can proceed; the orphaned process will
        // either exit on its own or the user can kill it manually.
        console.error(
          `warning: ${inst.slug} appears to be serving on :${inst.port} but athanor lost its PID — evicting from state`
        )
      }
      this.instances.delete(id)
      this.persist()
      this.emit("stopped", id)
      return true
    }
    // For PIDs loaded from persisted state that this Supervisor did not
    // spawn, confirm the runtime is still answering on its port before
    // signaling so we do not kill a recycled PID.
    if (!this.ownedPids.has(inst.pid)) {
      if (!(await probeHealth(inst.runtime, inst.port, 400))) {
        this.instances.delete(id)
        this.persist()
        this.emit("stopped", id)
        return true
      }
    }
    // Wait briefly for any router-proxied streams targeting this model
    // to finish, so SSE clients aren't cut mid-token. Bounded by
    // config.router.drainTimeoutMs (0 disables). No-op when the router
    // is idle or not running.
    const cfg = loadConfig()
    if (opts?.drain !== false && cfg.router.drainTimeoutMs > 0) {
      await awaitIdle(id, cfg.router.drainTimeoutMs)
    }
    await this.killPid(inst.pid)
    this.instances.delete(id)
    this.persist()
    this.emit("stopped", id)
    return true
  }

  async stopAll(opts?: { drain?: boolean }): Promise<boolean> {
    await this.ready()
    this.syncWithPersistedState()
    const ids = [...this.instances.keys()]
    if (ids.length === 0) return false
    for (const id of ids) await this.stop(id, opts)
    return true
  }

  async restart(entry: ModelEntry): Promise<ActiveInstance> {
    await this.ready()
    await this.stop(entry.id)
    return this.start(entry)
  }

  private signalProcess(pid: number, signal: NodeJS.Signals): void {
    try {
      process.kill(-pid, signal)
    } catch {
      try {
        process.kill(pid, signal)
      } catch {
        /* already gone */
      }
    }
  }

  private async killPid(pid: number, timeoutMs = 5000): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 0) return
    if (!pidAlive(pid)) {
      this.ownedPids.delete(pid)
      return
    }
    this.signalProcess(pid, "SIGTERM")
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 100))
      if (!pidAlive(pid)) {
        this.ownedPids.delete(pid)
        return
      }
    }
    this.signalProcess(pid, "SIGKILL")
    const killDeadline = Date.now() + 500
    while (Date.now() < killDeadline) {
      if (!pidAlive(pid)) break
      await new Promise(r => setTimeout(r, 50))
    }
    this.ownedPids.delete(pid)
  }
}

export const supervisor = new Supervisor()

export { getAdapter }
