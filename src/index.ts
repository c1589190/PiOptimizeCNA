import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { installTavily } from './tavily.ts'
import { installBtw } from './btw.ts'
import { installFast } from './fast.ts'
import { installTimer } from './timer.ts'
import { installRecovery } from './recovery.ts'

export default function optimize(pi: ExtensionAPI) {
  const applyFast = installFast(pi)
  installBtw(pi, applyFast)
  installTimer(pi)
  installRecovery(pi)
  installTavily(pi)
}
