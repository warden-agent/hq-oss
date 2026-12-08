// Types for conncap.mjs (Bug 551: a cap on the connections one source holds open at once; Bug 590: the agents' ports too).
import type net from 'node:net'
export declare const AGENT_CONN_CAP: number
export declare const IDLE_MS: number
export declare const sourceOf: (sock: net.Socket) => string
export declare function capConnections(server: net.Server, o: { perSource: number; total?: number; why: string; idleMs?: number }): { open: () => number; refused: () => number }
