// Bug 548: runs first in a Linux install step's sandbox, which has a network of its own (only its own 127.0.0.1). It offers HQ's proxy (runproxy.ts),
// mounted at the Unix socket named first, as an HTTP proxy on that 127.0.0.1, and only once it listens starts the command (the rest of its arguments) with
// the proxy in the variables package tools read: npm, pnpm, Yarn 1 and 4, Bun, pip, uv, cargo, Go, git, curl, and Node's own http and fetch
// (NODE_USE_ENV_PROXY). The install's own local servers stay its own (NO_PROXY). It ends as the command ends, with its exit code.
import net from 'node:net'
import os from 'node:os'
import { spawn } from 'node:child_process'

const [sock, bin, ...args] = process.argv.slice(2)
const server = net.createServer((c) => {
  const up = net.connect(sock), end = () => { c.destroy(); up.destroy() }
  c.on('error', end); up.on('error', end); c.on('close', end); up.on('close', end); c.pipe(up); up.pipe(c)
})
server.on('error', (e) => { console.error(`HQ's proxy for the install couldn't start: ${e.message}`); process.exit(127) })
server.listen(0, '127.0.0.1', () => {
  const at = `http://127.0.0.1:${server.address().port}`, local = 'localhost,127.0.0.1,::1'
  const env = { ...process.env, HTTP_PROXY: at, HTTPS_PROXY: at, http_proxy: at, https_proxy: at, npm_config_proxy: at, npm_config_https_proxy: at,
    YARN_HTTP_PROXY: at, YARN_HTTPS_PROXY: at, NO_PROXY: local, no_proxy: local, npm_config_noproxy: local, NODE_USE_ENV_PROXY: '1' }
  const p = spawn(bin, args, { stdio: 'inherit', env })
  p.on('error', (e) => { console.error(`${bin}: ${e.message}`); process.exit(127) })
  p.on('exit', (code, signal) => process.exit(code ?? 128 + (os.constants.signals[signal] ?? 0)))
})
