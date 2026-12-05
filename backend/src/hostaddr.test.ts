// Bug 535: a host the user allows for a project's agents is looked up first, and one that points at this computer or the user's own network is refused
// (Claude Code's sandbox proxy connects to whatever an allowed name resolves to). What must still pass: public addresses, names that don't resolve,
// a resolver that answers too late, NAT64 spellings of public addresses (an IPv6-only network's resolver gives every name one).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-hostaddr-'))
const { migrate, run } = await import('./db.ts')
migrate()
const { addressProblem, localAddress } = await import('./hostaddr.ts')
const { allowHost, HostRefused } = await import('./allowhosts.ts')
const { getRepo } = await import('./records.ts')

test('Bug 535: addresses on this computer or its networks count as local, in IPv4, IPv6, IPv4-mapped and NAT64 spellings; public ones don\'t', () => {
  for (const ip of ['127.0.0.1', '127.8.9.10', '10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.1',
    '0.0.0.0', '224.0.0.251', '255.255.255.255', '198.18.0.1', '::1', '::', 'fd00::1', 'fc12:3456::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:192.168.1.1', '::ffff:a9fe:a9fe', '64:ff9b::10.0.0.1', '64:ff9b::c0a8:101']) assert.ok(localAddress(ip), ip)
  for (const ip of ['8.8.8.8', '104.16.0.1', '172.15.255.255', '172.32.0.1', '192.169.0.1', '100.63.255.255', '100.128.0.1', '1.1.1.1', '2606:4700::1111',
    '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::8.8.8.8', '64:ff9b::6810:1', 'not-an-address', '']) assert.ok(!localAddress(ip), ip)
})

test('Bug 535: a host whose lookup gives a local address is refused in words; public, unresolvable and late answers are allowed as before', async () => {
  const answers = (xs: string[]) => async () => xs
  assert.match(await addressProblem('192.168.1.1.nip.io', answers(['192.168.1.1'])) ?? 'allowed',
    /^192\.168\.1\.1\.nip\.io points at 192\.168\.1\.1, an address on this computer or your own network: HQ keeps agents off your network\.$/)
  assert.match(await addressProblem('meta.example.com', answers(['8.8.8.8', '169.254.169.254'])) ?? 'allowed', /points at 169\.254\.169\.254/) // any answer
  assert.match(await addressProblem('v6.example.com', answers(['fd12::5'])) ?? 'allowed', /points at fd12::5/)
  assert.equal(await addressProblem('github.com', answers(['140.82.112.3', '2606:50c0:8000::153'])), null)
  assert.equal(await addressProblem('nat64.example.com', answers(['64:ff9b::8c52:7003'])), null)
  assert.equal(await addressProblem('nowhere.example', async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) }), null)
  assert.equal(await addressProblem('slow.example', () => new Promise<string[]>(() => {}), 50), null) // a resolver that never answers: allowed after the wait
  // The system's own resolver, on a name every machine resolves locally (no network needed)
  assert.match(await addressProblem('localhost') ?? 'allowed', /^localhost points at (?:::1|127\.0\.0\.1), an address on this computer/)
})

test('Bug 535: the page\'s Allow refuses a host that points at the local network and saves nothing; others save as before, removing looks nothing up', async () => {
  run("INSERT INTO repos(id, name, path, kind, created_at) VALUES ('r535', 'b535', '/tmp/b535-none', 'local', ?)", Date.now())
  const looked: string[] = []
  const lookup = async (h: string) => { looked.push(h); return h.endsWith('.nip.io') ? ['10.1.2.3'] : ['93.184.215.14'] }
  await assert.rejects(allowHost('r535', '10.1.2.3.nip.io', true, lookup), (e: Error) => e instanceof HostRefused && /points at 10\.1\.2\.3/.test(e.message))
  assert.equal(getRepo('r535')?.network_allowlist, '[]')
  assert.deepEqual(await allowHost('r535', ' Downloads.Example.com ', true, lookup), { hosts: ['downloads.example.com'] })
  // HQ's name rules come first, with no lookup; taking a host off looks nothing up either
  await assert.rejects(allowHost('r535', '192.168.1.1', true, lookup), /not IP addresses/)
  assert.deepEqual(await allowHost('r535', 'downloads.example.com', false, lookup), { hosts: [] })
  assert.deepEqual(looked, ['10.1.2.3.nip.io', 'downloads.example.com'])
})
