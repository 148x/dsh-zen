/** Volatile configuration schema and defaults for dsh-zen egress. */
import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { WarpProtocol } from './warp.js'
import type { EgressMode } from './types.js'

export interface EgressConfig {
  mode: Volatile<EgressMode>
  warpProtocol: Volatile<WarpProtocol>
  warpEndpoints: Volatile<string[]>
  warpUpstreamProxy: Volatile<string>
  torBridges: Volatile<string[]>
  autoReset: Volatile<boolean>
  autoSwitch: Volatile<boolean>
  autoRotate: Volatile<boolean>
  autoContinue: Volatile<boolean>
  maxRotationsPerHour: Volatile<number>
  maxAttemptsPerWave: Volatile<number>
  retryDelayMs: Volatile<number>
  fallbackAfterLimits: Volatile<number>
  fallbackChain: Volatile<string[]>
  identityRotation: Volatile<boolean>
  fingerprintRotation: Volatile<boolean>
  rotatePoolCheck: Volatile<boolean>
  impersonateTls: Volatile<boolean>
  streamFirstByteMs: Volatile<number>
  streamIdleMs: Volatile<number>
  toolWaitMs: Volatile<number>
  opencodeZenEnabled: Volatile<boolean>
  kiloFreeEnabled: Volatile<boolean>
  opencodeZenBaseUrl: Volatile<string>
  kiloFreeBaseUrl: Volatile<string>
  catalogRefreshMinutes: Volatile<number>
}

export const Config = z.object({
  mode: z.union([z.const('direct'), z.const('warp'), z.const('tor')]).default('direct').volatile(),
  warpProtocol: z.union([z.const('masque'), z.const('wireguard')]).default('masque').volatile(),
  warpEndpoints: z.array(z.string()).default([]).volatile(),
  warpUpstreamProxy: z.string().default('').volatile(),
  torBridges: z.array(z.string()).default([]).volatile(),
  autoReset: z.boolean().default(true).volatile(),
  autoSwitch: z.boolean().default(true).volatile(),
  autoRotate: z.boolean().default(true).volatile(),
  autoContinue: z.boolean().default(true).volatile(),
  maxRotationsPerHour: z.number().min(1).max(1000).step(1).default(30).volatile(),
  maxAttemptsPerWave: z.number().min(1).max(20).step(1).default(5).volatile(),
  retryDelayMs: z.number().min(0).max(60_000).step(1).default(1_000).volatile(),
  // Consecutive free-limit failures per session before trying the next lane.
  fallbackAfterLimits: z.number().min(1).max(100).step(1).default(5).volatile(),
  // Ordered native failover lanes; direct is never used unless listed.
  fallbackChain: z.array(z.string()).default(['warp', 'tor']).volatile(),
  // LarpCode parity: fresh session/cache identity per exit is on by default;
  // stable identity carries a burned pool bucket across otherwise fresh IPs.
  identityRotation: z.boolean().default(true).volatile(),
  fingerprintRotation: z.boolean().default(true).volatile(),
  rotatePoolCheck: z.boolean().default(true).volatile(),
  impersonateTls: z.boolean().default(true).volatile(),
  streamFirstByteMs: z.number().min(1_000).max(600_000).step(1).default(90_000).volatile(),
  streamIdleMs: z.number().min(1_000).max(600_000).step(1).default(120_000).volatile(),
  toolWaitMs: z.number().min(1_000).max(600_000).step(1).default(120_000).volatile(),
  opencodeZenEnabled: z.boolean().default(true).volatile(),
  kiloFreeEnabled: z.boolean().default(true).volatile(),
  opencodeZenBaseUrl: z.string().default('https://opencode.ai/inference/openai/v1').volatile(),
  kiloFreeBaseUrl: z.string().default('https://api.kilo.ai/api/gateway').volatile(),
  catalogRefreshMinutes: z.number().min(1).max(1440).step(1).default(60).volatile(),
})
