// Types for hostcall.mjs (Bug 551: calls to the UI tester's host, once it proved it is the run's).
export declare const HOST_ROLE: string
export declare const NONCE: RegExp
export declare const hostProof: (token: string, nonce: string) => string
export declare function readControl(file: string): { name: string; value: string } | null
export declare function callHost(port: number, route: string, body: string, control: { name: string; value: string } | null, timeoutMs?: number):
  Promise<{ status: number; text: string } | { refused: string }>
