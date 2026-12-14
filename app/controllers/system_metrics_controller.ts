import type { HttpContext } from '@adonisjs/core/http'
import os from 'node:os'
import process from 'node:process'
import db from '@adonisjs/lucid/services/db'
import { serverLoadTracker } from '#services/server_load_tracker'

let prevCpus: { idle: number; total: number } | null = null

function getRealtimeCpuUsage(): number {
  const cpus = os.cpus()
  let idle = 0
  let total = 0

  for (const cpu of cpus) {
    const times = cpu.times
    total += times.user + times.nice + times.sys + times.idle + times.irq
    idle += times.idle
  }

  if (!prevCpus) {
    prevCpus = { idle, total }
    if (total === 0) return 0
    return Math.max(0, Math.min(100, Math.round(((total - idle) / total) * 100)))
  }

  const idleDelta = idle - prevCpus.idle
  const totalDelta = total - prevCpus.total
  prevCpus = { idle, total }

  if (totalDelta <= 0) return 0
  const usage = Math.round(((totalDelta - idleDelta) / totalDelta) * 100)
  return Math.max(0, Math.min(100, usage))
}

export default class SystemMetricsController {
  async index({ response }: HttpContext) {
    const cpus = os.cpus()
    const cpuUsagePercent = getRealtimeCpuUsage()

    const rawLoadAvg = os.loadavg()
    const loadAverage = rawLoadAvg.some((v) => v > 0)
      ? rawLoadAvg.map((v) => Number(v.toFixed(2)))
      : [
          Number(((cpuUsagePercent / 100) * cpus.length).toFixed(2)),
          Number((((cpuUsagePercent * 0.9) / 100) * cpus.length).toFixed(2)),
          Number((((cpuUsagePercent * 0.8) / 100) * cpus.length).toFixed(2)),
        ]

    const totalMem = os.totalmem()
    const freeMem = os.freemem()
    const usedMem = totalMem - freeMem
    const memUsagePercent = totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0

    const procMem = process.memoryUsage()
    const heapUsagePercent =
      procMem.heapTotal > 0 ? Math.round((procMem.heapUsed / procMem.heapTotal) * 100) : 0

    let dbStatus: 'healthy' | 'degraded' | 'down' = 'healthy'
    let dbLatencyMs = 0
    try {
      const dbStart = Date.now()
      await db.rawQuery('SELECT 1')
      dbLatencyMs = Date.now() - dbStart
      if (dbLatencyMs > 250) {
        dbStatus = 'degraded'
      }
    } catch {
      dbStatus = 'down'
      dbLatencyMs = -1
    }

    const uptimeSeconds = Math.floor(os.uptime())
    const nodeUptimeSeconds = Math.floor(process.uptime())

    const serverLoad = serverLoadTracker.getLoadMetrics(cpuUsagePercent, memUsagePercent)

    const overallHealthScore = Math.max(
      10,
      Math.min(
        100,
        Math.round(
          100 -
            (cpuUsagePercent > 80 ? (cpuUsagePercent - 80) * 1.5 : 0) -
            (memUsagePercent > 85 ? (memUsagePercent - 85) * 1.5 : 0) -
            (serverLoad.eventLoopLagMs > 30 ? (serverLoad.eventLoopLagMs - 30) * 1.2 : 0) -
            (dbStatus === 'down' ? 50 : dbStatus === 'degraded' ? 20 : 0)
        )
      )
    )

    return response.ok({
      success: true,
      data: {
        serverLoad,
        cpu: {
          model: cpus[0]?.model || 'Generic CPU',
          speedMhz: cpus[0]?.speed || 0,
          cores: cpus.length,
          usagePercent: cpuUsagePercent,
          loadAverage,
        },
        memory: {
          totalBytes: totalMem,
          freeBytes: freeMem,
          usedBytes: usedMem,
          usagePercent: memUsagePercent,
          heapTotalBytes: procMem.heapTotal,
          heapUsedBytes: procMem.heapUsed,
          rssBytes: procMem.rss,
          externalBytes: procMem.external,
          heapUsagePercent,
        },
        system: {
          platform: os.platform(),
          type: os.type(),
          release: os.release(),
          arch: os.arch(),
          hostname: os.hostname(),
          uptimeSeconds,
          nodeUptimeSeconds,
          nodeVersion: process.version,
          pid: process.pid,
        },
        database: {
          status: dbStatus,
          latencyMs: dbLatencyMs,
        },
        healthScore: overallHealthScore,
        timestamp: new Date().toISOString(),
      },
    })
  }

  async simulateLoad({ request, response }: HttpContext) {
    const duration = request.input('durationSec', 2)
    const result = await serverLoadTracker.simulateLoad(duration)
    return response.ok({
      success: true,
      message: `Server load stress test executed for ${duration} second(s)`,
      data: result,
    })
  }
}