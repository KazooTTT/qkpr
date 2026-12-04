import type { PlanError, PlanResult } from './plan.js'

import { dim, green, red, yellow } from 'kolorist'
import { exitCodeFor } from './plan.js'

/**
 * 输出通道管理。
 *
 * 约定（这是 AI 能消费输出的前提）：
 * - --json 模式：stdout **只有** JSON，人类日志全部走 stderr。
 * - 默认模式：人类日志走 stdout。
 * - 非 TTY：自动关色 + 关 spinner，避免 ANSI 污染。
 */

export interface OutputOptions {
  json?: boolean
  quiet?: boolean
}

export class Output {
  readonly json: boolean
  readonly quiet: boolean
  private readonly humanToStderr: boolean

  constructor(options: OutputOptions = {}) {
    this.json = options.json ?? false
    this.quiet = options.quiet ?? false
    // --json 时人类日志必须让位给 stdout 上的 JSON
    this.humanToStderr = this.json

    if (this.json || this.quiet || process.stdout.isTTY !== true)
      disableColor()
  }

  /** 人类可读日志 */
  log(message: string): void {
    if (this.quiet && !this.json)
      return
    if (this.humanToStderr)
      process.stderr.write(`${message}\n`)
    else
      process.stdout.write(`${message}\n`)
  }

  /** 警告 */
  warn(message: string): void {
    if (this.quiet && !this.json)
      return
    const line = this.json ? message : yellow(message)
    process.stderr.write(`${line}\n`)
  }

  /** 错误 */
  error(message: string, hint?: string): void {
    const line = this.json ? message : red(`❌  ${message}`)
    process.stderr.write(`${line}\n`)
    if (hint)
      process.stderr.write(`${this.json ? hint : dim(`   ${hint}`)}\n`)
  }

  /** 成功 */
  success(message: string): void {
    this.log(this.json ? message : green(message))
  }

  /** 成功结果（--json 时写 stdout） */
  result(payload: PlanResult | PlanError): void {
    if (this.json || this.quiet) {
      process.stdout.write(`${JSON.stringify(payload)}\n`)
      return
    }

    if (!payload.ok) {
      this.error(payload.message, payload.hint)
      return
    }

    this.log('')
    this.log(payload.message)
    this.log('')
    this.log(payload.url)
    if (payload.warnings.length > 0) {
      for (const w of payload.warnings)
        this.warn(`⚠️  ${w}`)
    }
  }
}

export function disableColor(): void {
  process.env.NO_COLOR = '1'
  process.env.CLICOLOR = '0'
  process.env.FORCE_COLOR = '0'
}

/** 把任意异常规整成 PlanError，并返回对应退出码 */
export function normalizeError(error: unknown): { payload: PlanError, exitCode: number } {
  if (typeof error === 'object' && error !== null && (error as PlanError).ok === false) {
    const payload = error as PlanError
    return { payload, exitCode: exitCodeFor(payload.code) }
  }

  // GateError 携带自己的错误码（与 plan.ts 解耦，避免循环依赖）
  const gateCode = (error as { code?: string })?.code
  if (gateCode) {
    const payload: PlanError = {
      ok: false,
      code: gateCode as PlanError['code'],
      message: error instanceof Error ? error.message : String(error),
      hint: (error as { hint?: string }).hint,
    }
    return { payload, exitCode: exitCodeFor(payload.code) }
  }

  const message = error instanceof Error ? error.message : String(error)
  const payload: PlanError = { ok: false, code: 'GIT_FAILED', message }
  return { payload, exitCode: exitCodeFor('GIT_FAILED') }
}
