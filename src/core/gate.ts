/**
 * PromptGate —— 全项目唯一的交互入口。
 *
 * 不变量（这是整个非交互化改造的支点）：
 * 1. 非交互模式下，没有 default 的确认 → 抛 CONFIRMATION_REQUIRED。
 *    **绝不静默取默认值硬跑。** 旧实现正是在这里静默 exit 0。
 * 2. 有 default 的确认 → 取默认值，并记一条 warning（进 --json 的 warnings[]）。
 * 3. --yes 只影响"没有 default"的场景，且永远取**保守值**（写操作为 false）。
 *
 * 所有 inquirer 调用都必须走这里，业务代码不允许直接 import inquirer。
 */

import type { WriteStream } from 'node:tty'
import type { PlanErrorCode } from './plan.js'
import inquirer from 'inquirer'
import autocompletePrompt from 'inquirer-autocomplete-prompt'

export interface GateOptions {
  interactive?: boolean
  yes?: boolean
  output?: WriteStream
}

export interface Choice<T> {
  label: string
  value: T
  hint?: string
}

export interface ResolveInteractivityInput {
  stdin: boolean
  stdout: boolean
  env: Record<string, string | undefined>
}

/**
 * 判定是否处于可交互环境。抽成纯函数便于测试。
 */
export function resolveInteractivity(input: ResolveInteractivityInput): boolean {
  const { stdin, stdout, env } = input
  if (env.QKPR_FORCE_INTERACTIVE)
    return true
  if (env.QKPR_NON_INTERACTIVE)
    return false
  if (env.CI)
    return false
  return stdin && stdout
}

export class GateError extends Error {
  readonly code: PlanErrorCode
  readonly hint?: string

  constructor(code: PlanErrorCode, message: string, hint?: string) {
    super(message)
    this.name = 'GateError'
    this.code = code
    this.hint = hint
  }

  toPlanError(): { ok: false, code: PlanErrorCode, message: string, hint?: string } {
    return { ok: false, code: this.code, message: this.message, hint: this.hint }
  }
}

export class PromptGate {
  readonly interactive: boolean
  readonly yes: boolean
  readonly warnings: string[] = []
  private readonly prompt: typeof inquirer.prompt

  constructor(options: GateOptions = {}) {
    this.interactive = options.interactive ?? resolveInteractivity({
      stdin: process.stdin.isTTY === true,
      stdout: process.stdout.isTTY === true,
      env: process.env,
    })
    this.yes = options.yes ?? false
    this.prompt = inquirer.createPromptModule({ output: options.output })
    this.prompt.registerPrompt('autocomplete', autocompletePrompt)
  }

  warn(message: string): void {
    this.warnings.push(message)
  }

  private autoAnswer(message: string, value: unknown): void {
    this.warn(`auto-answered "${message}" → ${String(value)}`)
  }

  /**
   * 布尔确认。
   *
   * `defaultValue` 同时是"交互模式下的默认选项"和"非交互模式下直接采用的值"。
   * 不传 = 必须由用户决定，非交互下抛 CONFIRMATION_REQUIRED。
   */
  async confirm(message: string, defaultValue?: boolean): Promise<boolean> {
    if (!this.interactive) {
      if (defaultValue !== undefined) {
        this.autoAnswer(message, defaultValue)
        return defaultValue
      }
      // --yes 也不能把写操作变成 true
      if (this.yes) {
        this.autoAnswer(message, false)
        return false
      }
      throw new GateError(
        'CONFIRMATION_REQUIRED',
        `Confirmation required but running non-interactively: ${message}`,
        'Pass an explicit flag (e.g. --push/--no-push, --yes) or run in a TTY.',
      )
    }

    const { value } = await this.prompt<{ value: boolean }>([
      { type: 'confirm', name: 'value', message, default: defaultValue },
    ])
    return value
  }

  /** 单选，支持输入关键词筛选。 */
  async select<T>(message: string, choices: Choice<T>[], defaultValue?: T): Promise<T> {
    if (!this.interactive) {
      if (defaultValue !== undefined) {
        this.autoAnswer(message, defaultValue)
        return defaultValue
      }
      if (this.yes && choices.length > 0) {
        this.autoAnswer(message, choices[0].value)
        return choices[0].value
      }
      throw new GateError(
        'CONFIRMATION_REQUIRED',
        `Selection required but running non-interactively: ${message}`,
        'Provide the value as a CLI argument or flag.',
      )
    }

    const { value } = await this.prompt<{ value: T }>([
      {
        type: 'autocomplete',
        name: 'value',
        message,
        default: defaultValue,
        source: async (_answers: unknown, input = '') => {
          const query = input.toLowerCase()
          return choices.filter(c => c.label.toLowerCase().includes(query)).map(c => ({
            name: c.hint ? `${c.label} ${c.hint}` : c.label,
            value: c.value,
          }))
        },
      },
    ])
    return value
  }

  /**
   * 文本输入。
   */
  async input(message: string, defaultValue?: string): Promise<string> {
    if (!this.interactive) {
      if (defaultValue !== undefined) {
        this.autoAnswer(message, defaultValue)
        return defaultValue
      }
      // 可选输入在非交互下视为"用户跳过"
      return ''
    }

    const { value } = await this.prompt<{ value: string }>([
      { type: 'input', name: 'value', message, default: defaultValue },
    ])
    return value
  }

  /**
   * 多选。非交互下必须给出默认值。
   */
  async multiSelect<T>(message: string, choices: Choice<T>[], defaultValues: T[] = []): Promise<T[]> {
    if (!this.interactive) {
      if (defaultValues.length > 0) {
        this.autoAnswer(message, defaultValues.join(','))
        return defaultValues
      }
      throw new GateError(
        'CONFIRMATION_REQUIRED',
        `Selection required but running non-interactively: ${message}`,
        'Provide the values as CLI arguments.',
      )
    }

    const { values } = await this.prompt<{ values: T[] }>([
      {
        type: 'checkbox',
        name: 'values',
        message,
        choices: choices.map(c => ({ name: c.label, value: c.value, checked: defaultValues.includes(c.value) })),
      },
    ])
    return values
  }
}
