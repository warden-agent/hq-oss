// Types for hqhello.mjs (plain Node, run by agents' scripts as children of their Claude Code).
export declare const keyFileFor: (tokenFile: string) => string
export declare const proofOf: (key: string, role: string, nonce: string) => string
export declare function whoIsThere(url: string | URL, role: string, tokenFile: string, timeoutMs?: number): Promise<'hq' | 'away' | 'other' | 'unchecked'>
