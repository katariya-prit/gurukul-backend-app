import type { HttpContext } from '@adonisjs/core/http'
import type { NextFn } from '@adonisjs/core/types/http'
import { serverLoadTracker } from '#services/server_load_tracker'

export default class ServerLoadMiddleware {
  async handle(_ctx: HttpContext, next: NextFn) {
    const start = serverLoadTracker.recordRequestStart()
    try {
      return await next()
    } finally {
      serverLoadTracker.recordRequestEnd(start)
    }
  }
}