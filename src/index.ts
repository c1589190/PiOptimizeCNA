import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { installTavily } from './tavily.ts'
import { installTimer } from './timer.ts'
import { installRecovery } from './recovery.ts'

export default function optimize(pi: ExtensionAPI) {
  installTimer(pi)
  installRecovery(pi)
  installTavily(pi)
}
