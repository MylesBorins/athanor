import { useCallback, useRef } from "react"
import { listModels } from "../registry/index.js"
import { sortModelsByRunningThenSlug } from "../registry/sort.js"
import { loadPersistedInstances, pidAlive } from "../supervisor/state.js"
import {
  deleteModelFromDisk,
  restartModel,
  scanModelsAndReport,
  setPublished,
  startModel,
  stopModel
} from "../app/models.js"
import type { ActiveInstance, ModelEntry } from "../types/index.js"

function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

export interface ModelActionDeps {
  selected: ModelEntry | undefined
  instMap: Map<string, ActiveInstance>
  setMessage: (message: string) => void
  setInstances: (instances: ActiveInstance[]) => void
  setModels: (models: ModelEntry[]) => void
}

export interface ModelActions {
  toggleStartStop: () => Promise<void>
  restart: () => Promise<void>
  toggleExpose: () => void
  deleteEntry: (target?: ModelEntry) => void
  rescan: () => void
  killSelected: () => Promise<void>
}

function liveInstances(): ActiveInstance[] {
  return loadPersistedInstances().filter(inst => pidAlive(inst.pid)).map(inst => ({ ...inst, status: "running" }))
}

function sortedModels(): ModelEntry[] {
  return sortModelsByRunningThenSlug(listModels(), liveInstances())
}

export function useModelActions(deps: ModelActionDeps): ModelActions {
  const { selected, instMap, setMessage, setInstances, setModels } = deps
  const busyIdsRef = useRef<Set<string>>(new Set())

  const toggleStartStop = useCallback(async () => {
    if (!selected) return
    if (busyIdsRef.current.has(selected.id)) return
    busyIdsRef.current.add(selected.id)
    const inst = instMap.get(selected.id)
    try {
      if (inst) {
        setMessage(`stopping ${selected.slug}…`)
        await stopModel(selected.id, { drain: false })
        setMessage(`stopped ${selected.slug}`)
      } else {
        setMessage(`starting ${selected.slug}…`)
        const res = await startModel(selected.id, { confirm: true })
        if (!res.instance) throw new Error(`failed to start ${selected.slug}`)
        setMessage(`${selected.slug} ready on :${res.instance.port}`)
      }
      setInstances(liveInstances())
    } catch (err) {
      setMessage(`error: ${errMsg(err)}`)
    } finally {
      busyIdsRef.current.delete(selected.id)
    }
  }, [selected, instMap, setMessage, setInstances])

  const restart = useCallback(async () => {
    if (!selected) return
    if (busyIdsRef.current.has(selected.id)) return
    busyIdsRef.current.add(selected.id)
    try {
      setMessage(`restarting ${selected.slug}…`)
      const res = await restartModel(selected.id, { confirm: true })
      if (!res.instance) throw new Error(`failed to restart ${selected.slug}`)
      setInstances(liveInstances())
      setMessage(`${selected.slug} ready on :${res.instance.port}`)
    } catch (err) {
      setMessage(`error: ${errMsg(err)}`)
    } finally {
      busyIdsRef.current.delete(selected.id)
    }
  }, [selected, setInstances, setMessage])

  const toggleExpose = useCallback(() => {
    if (!selected) return
    const next = !selected.publish
    try {
      setPublished(selected.id, next)
      setModels(sortedModels())
      setMessage(`${selected.slug} ${next ? "exposed" : "hidden"}`)
    } catch (err) {
      setMessage(`error: ${errMsg(err)}`)
    }
  }, [selected, setModels, setMessage])

  const deleteEntry = useCallback((target?: ModelEntry) => {
    const entry = target ?? selected
    if (!entry) return
    if (instMap.get(entry.id)) { setMessage("stop it first before deleting"); return }
    try {
      deleteModelFromDisk(entry.id)
      setModels(sortedModels())
      setMessage(`deleted ${entry.slug} from disk`)
    } catch (err) {
      setModels(sortedModels())
      setMessage(`error: ${errMsg(err)}`)
    }
  }, [selected, instMap, setModels, setMessage])

  const rescan = useCallback(() => {
    try {
      const rep = scanModelsAndReport()
      setModels(sortedModels())
      setMessage(`scan: +${rep.added.length} new`)
    } catch (err) {
      setMessage(`error: ${errMsg(err)}`)
    }
  }, [setModels, setMessage])

  const killSelected = useCallback(async () => {
    if (!selected || !instMap.get(selected.id)) return
    if (busyIdsRef.current.has(selected.id)) return
    busyIdsRef.current.add(selected.id)
    try {
      await stopModel(selected.id, { drain: false })
      setInstances(liveInstances())
    } catch (err) {
      setMessage(`error: ${errMsg(err)}`)
    } finally {
      busyIdsRef.current.delete(selected.id)
    }
  }, [selected, instMap, setInstances, setMessage])

  return { toggleStartStop, restart, toggleExpose, deleteEntry, rescan, killSelected }
}
