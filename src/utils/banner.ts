import { bold, cyan } from 'kolorist'

/** PR 命令的 banner。抽出来是为了让 --json 模式能干净地跳过它。 */
export function printPRBanner(): void {
  console.log(bold(cyan('\n╔══════════════════════════════════════════════════════════════╗')))
  console.log(bold(cyan('║                     🔧  Quick PR Creator                     ║')))
  console.log(bold(cyan('║                                                              ║')))
  console.log(bold(cyan('║              Interactive PR Creation Tool                    ║')))
  console.log(bold(cyan('╚══════════════════════════════════════════════════════════════╝')))
}
