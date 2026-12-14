import { performance } from 'node:perf_hooks'

class ServerLoadTracker {
  private activeRequests = 0
  private peakConcurrentRequests = 0
  private totalRequests = 0
  private responseTimes: number[] = []
  private requestTimestamps: number[] = []
  private eventLoopLagMs = 0
  private lastLagCheck = performance.now()
  private lagTimer: NodeJS.Timeout | null = null

  constructor() {
    this.startEventLoopMonitor()
  }

  private startEventLoopMonitor() {
    this.lastLagCheck = performance.now()
    this.lagTimer = setInterval(() => {
      const now = performance.now()
      const delta = now - this.lastLagCheck - 200
      this.eventLoopLagMs = Math.max(0, Number(delta.toFixed(2)))
      this.lastLagCheck = now
    }, 200)

    if (this.lagTimer.unref) {
      this.lagTimer.unref()
    }
  }

  public recordRequestStart(): number {
    this.activeRequests++
    this.totalRequests++
    if (this.activeRequests > this.peakConcurrentRequests) {
      this.peakConcurrentRequests = this.activeRequests
    }
    const now = Date.now()
    this.requestTimestamps.push(now)
    this.cleanOldTimestamps(now)
    return performance.now()
  }

  public recordRequestEnd(startTime: number) {
    if (this.activeRequests > 0) {
      this.activeRequests--
    }
    const duration = performance.now() - startTime
    this.responseTimes.push(duration)
    if (this.responseTimes.length > 100) {
      this.responseTimes.shift()
    }
  }

  private cleanOldTimestamps(now: number) {
    const cutoff = now - 60000
    while (this.requestTimestamps.length > 0 && (this.requestTimestamps[0] ?? 0) < cutoff) {
      this.requestTimestamps.shift()
    }
  }

  public getLoadMetrics(cpuUsagePercent: number, memUsagePercent: number) {
    const now = Date.now()
    this.cleanOldTimestamps(now)

    const requestsLast60s = this.requestTimestamps.length
    const cutoff5s = now - 5000
    const requestsLast5s = this.requestTimestamps.filter((ts) => ts >= cutoff5s).length
    const requestsPerSecond = Number((requestsLast5s / 5).toFixed(1))
    const requestsPerMinute = requestsLast60s

    const avgResponseTimeMs =
      this.responseTimes.length > 0
        ? Number(
            (
              this.responseTimes.reduce((acc, val) => acc + val, 0) / this.responseTimes.length
            ).toFixed(1)
          )
        : 0

    const normalizedActiveLoad = Math.min(100, this.activeRequests * 10)
    const normalizedLagLoad = Math.min(100, this.eventLoopLagMs * 2)

    const rawCompositeScore =
      cpuUsagePercent * 0.4 +
      memUsagePercent * 0.25 +
      normalizedLagLoad * 0.2 +
      normalizedActiveLoad * 0.15

    const compositeScore = Math.max(1, Math.min(100, Math.round(rawCompositeScore)))

    let loadLevel: 'IDLE' | 'OPTIMAL' | 'MODERATE' | 'HIGH' | 'CRITICAL' = 'OPTIMAL'
    if (compositeScore < 20) {
      loadLevel = 'IDLE'
    } else if (compositeScore < 50) {
      loadLevel = 'OPTIMAL'
    } else if (compositeScore < 75) {
      loadLevel = 'MODERATE'
    } else if (compositeScore < 90) {
      loadLevel = 'HIGH'
    } else {
      loadLevel = 'CRITICAL'
    }

    const bottlenecks: string[] = []
    if (cpuUsagePercent > 80) {
      bottlenecks.push(`High CPU consumption detected (${cpuUsagePercent}%)`)
    } else {
      bottlenecks.push(`CPU running normally at ${cpuUsagePercent}%`)
    }

    if (memUsagePercent > 85) {
      bottlenecks.push(`Memory buffer constrained (${memUsagePercent}% utilized)`)
    } else {
      bottlenecks.push(`Memory headroom healthy (${100 - memUsagePercent}% free)`)
    }

    if (this.eventLoopLagMs > 30) {
      bottlenecks.push(`Event loop congested: ${this.eventLoopLagMs}ms delay`)
    } else {
      bottlenecks.push(`Event loop responsive: ${this.eventLoopLagMs}ms delay`)
    }

    if (this.activeRequests > 15) {
      bottlenecks.push(`High concurrency: ${this.activeRequests} active in-flight requests`)
    } else {
      bottlenecks.push(`Current traffic: ${this.activeRequests} concurrent request(s)`)
    }

    return {
      activeRequests: this.activeRequests,
      peakConcurrentRequests: this.peakConcurrentRequests,
      totalRequests: this.totalRequests,
      requestsPerSecond,
      requestsPerMinute,
      avgResponseTimeMs,
      eventLoopLagMs: this.eventLoopLagMs,
      serverLoadPercentage: compositeScore,
      loadLevel,
      bottlenecks,
    }
  }

  public async simulateLoad(durationSec: number = 2): Promise<{ iterations: number }> {
    const end = Date.now() + Math.max(1, Math.min(10, durationSec)) * 1000
    let iterations = 0

    return new Promise((resolve) => {
      const step = () => {
        const sliceEnd = Date.now() + 15
        while (Date.now() < sliceEnd) {
          for (let i = 0; i < 50000; i++) {
            iterations += Math.sqrt(i)
          }
        }
        if (Date.now() < end) {
          setImmediate(step)
        } else {
          resolve({ iterations: Math.round(iterations) })
        }
      }
      step()
    })
  }
}

export const serverLoadTracker = new ServerLoadTracker()