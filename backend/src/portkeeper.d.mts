// Types for portkeeper.mjs (Bug 543: the process that holds HQ's hooks port across the backend's restarts).
import type net from 'node:net'
export declare const TAKEN: number
export declare function relay(client: net.Socket, sock: string): void
export declare const backendThere: (sock: string) => Promise<boolean>
export declare function liveAgents(names: string[], agentsDir: string): string[]
export declare const sessionNames: (tmuxSock: string) => Promise<string[] | null>
export declare function main(argv: string[]): Promise<void>
export declare function nothingLeft(sock: string, tmuxSock: string, agentsDir: string): Promise<boolean>
