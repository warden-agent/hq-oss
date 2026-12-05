// Types for conncap.mjs (Bug 551: a cap on the connections one source holds open at once).
import type net from 'node:net'
export declare const sourceOf: (sock: net.Socket) => string
export declare function capConnections(server: net.Server, o: { perSource: number; total?: number; why: string }): { open: () => number; refused: () => number }
