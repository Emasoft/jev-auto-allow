import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { redactWithLibrary } from '../hooks/shield-runtime.js'

// WHY a hand-built fake `$` (the repo's own style, see fakeFs in blast-radius.test.ts): `claude plugin test` runs with no fs, network or process, and the module under test makes dependent calls (fetch, stream, write, rename, node, bun) whose results depend on each other, which one-shot `on()` stubs cannot follow. The fake keeps files in a Map and answers each call from that state.
// WHY no library output bytes are pinned: a new release can change what is redacted, so these tests assert only that a redaction marker is present, the secret is gone, and the structure round-trips.

const API = 'https://api.github.com/repos/Emasoft/secrets-shield-core/releases/latest'
const ASSET = (tag: string): string => `https://github.com/Emasoft/secrets-shield-core/releases/download/${tag}/redact_bridge.mjs`
const DATA = '/data'
const BRIDGE = `${DATA}/ssc/redact_bridge.mjs`
const VERSION_FILE = `${DATA}/ssc/VERSION`
// Synthetic secrets, assembled at run time so no secret-shaped literal sits in this file.
const TOKEN = 'gh' + 'p_' + 'A1b2'.repeat(9)
const PW_KEY = 'pass' + 'word'
const PW_VALUE = 'sh' + 'ort'

type Ran = { exitCode: number; stdout: string; stderr: string; isStdoutTruncated: boolean; isStderrTruncated: boolean }
type Runner = 'ok' | 'missing' | 'broken'

type World = {
  files: Map<string, string>
  latest: string
  apiStatus: number
  offline: boolean
  // the text of the release's redact_bridge.mjs; a file holding it is "version <text>"
  asset: string
  sumOverride?: string
  node: Runner
  bun: Runner
  replyOverride?: string
  replyExit: number
  // The number of the first library run that breaks; every later one does too.
  breaksAt?: number
  fetched: string[]
  streamed: string[]
  runs: string[]
  stdins: string[]
  seenBridge: string[]
  // the fake clock the module's 5 s lookup share reads
  time: number
}

const ranOk = (stdout = ''): Ran => ({ exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

// The bridge's protocol for op "jsonl": one JSON request line in, one line {t, h} out. This stand-in redacts a token shape and a password-named key inside the decoded JSON, as the real library does (checked by hand against the real bridge, node and bun).
function fakeBridge(stdin: string): string {
  const request = JSON.parse(stdin.split('\n')[0] ?? '') as { t: string }
  const hits: Record<string, number> = {}
  const bump = (kind: string): void => {
    hits[kind] = (hits[kind] ?? 0) + 1
  }
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') {
      if (key === PW_KEY) {
        bump('assignment')
        return '[REDACTED:assignment]'
      }
      // As the real one does: a string that is one JSON document is decoded too.
      if (/^\s*[[{]/.test(value)) {
        try {
          return JSON.stringify(walk(JSON.parse(value)))
        } catch {
          // plain text
        }
      }
      return value.replace(/ghp_[A-Za-z0-9]{36}/g, () => {
        bump('github-token')
        return '[REDACTED:github-token]'
      })
    }
    if (Array.isArray(value)) return value.map((v) => walk(v))
    if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]))
    return value
  }
  return JSON.stringify({ t: JSON.stringify(walk(JSON.parse(request.t))), h: hits }) + '\n'
}

// WHY a fresh clock base per world: the lookup share is module state and may outlive a test, so each world starts 100 s after the previous one and never sees its lookup as recent.
let nextBase = 0

function makeWorld(init: Partial<World> = {}): World {
  return {
    files: new Map<string, string>(),
    latest: 'v0.2.1',
    apiStatus: 200,
    offline: false,
    asset: 'library-0.2.1',
    node: 'ok',
    bun: 'ok',
    replyExit: 0,
    fetched: [],
    streamed: [],
    runs: [],
    stdins: [],
    seenBridge: [],
    time: (nextBase += 100_000),
    ...init,
  }
}

function install(world: World, version: string): void {
  world.files.set(BRIDGE, `library-${version}`)
  world.files.set(VERSION_FILE, `v${version}`)
}

function fakeEngine(world: World): EngineInterface {
  const engine = {
    process: {
      hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: DATA }),
      run: async (argv: readonly string[], opts?: { stdin?: string }): Promise<Ran> => {
        const [cmd, file] = argv
        world.runs.push(String(cmd))
        if (cmd !== 'node' && cmd !== 'bun') throw new Error('unexpected command ' + String(cmd))
        const mode = world.breaksAt !== undefined && world.runs.length >= world.breaksAt ? 'broken' : world[cmd]
        if (mode === 'missing') throw new Error(`spawn ${cmd} ENOENT`)
        if (mode === 'broken') return { ...ranOk(), exitCode: 1 }
        world.seenBridge.push(world.files.get(file as string) ?? '<missing>')
        world.stdins.push(opts?.stdin ?? '')
        if (world.replyOverride !== undefined) return { ...ranOk(world.replyOverride), exitCode: world.replyExit }
        return { ...ranOk(fakeBridge(opts?.stdin ?? '')), exitCode: world.replyExit }
      },
    },
    http: {
      fetch: async (url: string) => {
        world.fetched.push(url)
        if (world.offline) throw new Error('offline')
        if (url === API) {
          return { status: world.apiStatus, ok: world.apiStatus === 200, headers: {}, text: JSON.stringify({ tag_name: world.latest }) }
        }
        if (url.endsWith('.sha256')) {
          const sum = world.sumOverride ?? (await sha256Hex(world.asset))
          return { status: 200, ok: true, headers: {}, text: `${sum}  redact_bridge.mjs\n` }
        }
        throw new Error('unexpected fetch ' + url)
      },
      stream: (url: string) => {
        world.streamed.push(url)
        const body = world.asset
        const half = Math.floor(body.length / 2)
        const feed = (async function* () {
          if (world.offline) throw new Error('offline')
          // two pieces, each its own padded base64, as the engine hands them over
          yield { base64: btoa(body.slice(0, half)) }
          yield { base64: btoa(body.slice(half)) }
          return { status: 200, ok: true, headers: {}, text: '' }
        })()
        return Object.assign(feed, { result: Promise.resolve({ status: 200, ok: true, headers: {}, text: '' }) })
      },
    },
    fs: {
      exists: async (path: string) => world.files.has(path),
      read: async (path: string) => {
        const text = world.files.get(path)
        if (text === undefined) throw new Error('ENOENT ' + path)
        return text
      },
      write: async (path: string, data: string | { base64: string }) => {
        world.files.set(path, typeof data === 'string' ? data : atob(data.base64))
      },
      rename: async (from: string, to: string) => {
        const text = world.files.get(from)
        if (text === undefined) throw new Error('ENOENT ' + from)
        world.files.delete(from)
        world.files.set(to, text)
      },
      remove: async (path: string) => {
        world.files.delete(path)
      },
    },
  }
  return engine as unknown as EngineInterface
}

const ask = (world: World, input: unknown): ReturnType<typeof redactWithLibrary> => redactWithLibrary(fakeEngine(world), input, () => world.time)
const apiCalls = (world: World): number => world.fetched.filter((u) => u === API).length
const leftovers = (world: World): string[] => [...world.files.keys()].filter((k) => k.includes('.tmp-'))
const SEEN_NODE_ONLY = ['node']

// TRDD-RVFFAUFD (issue 77): the library rewrites a home path and counts it, but it is no secret, so it must not void a Jev allow. The rewritten text stays, so the name does not reach Jev.
test('a reply that only rewrote home paths counts no secret and keeps the rewritten text', async () => {
  const world = makeWorld({ replyOverride: JSON.stringify({ t: JSON.stringify('ls ~/.claude/projects/-Users-USER-app'), h: { 'home-path': 1 } }) + '\n' })
  install(world, '0.2.1')
  expect(await ask(world, 'ls ~/.claude/projects/-Users-fixture-app')).toEqual({ ok: true, value: 'ls ~/.claude/projects/-Users-USER-app', hits: 0 })
})

test('a home path beside a secret still counts every hit', async () => {
  const world = makeWorld({ replyOverride: JSON.stringify({ t: JSON.stringify('-Users-USER-app [REDACTED:assignment]'), h: { 'home-path': 1, assignment: 1 } }) + '\n' })
  install(world, '0.2.1')
  expect(await ask(world, '-Users-fixture-app x')).toEqual({ ok: true, value: '-Users-USER-app [REDACTED:assignment]', hits: 2 })
})

test('an up-to-date copy is used with no download', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  expect(world.fetched).toEqual([API])
  expect(world.streamed).toEqual([])
  expect(world.seenBridge).toEqual(['library-0.2.1'])
})

test('a changed version is downloaded, checked, renamed into place and run', async () => {
  const world = makeWorld({ asset: 'library-0.2.1' })
  install(world, '0.2.0')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  expect(world.streamed).toEqual([ASSET('v0.2.1')])
  expect(world.fetched).toEqual([API, `${ASSET('v0.2.1')}.sha256`])
  expect(world.files.get(VERSION_FILE)).toBe('v0.2.1')
  expect(world.files.get(BRIDGE)).toBe('library-0.2.1')
  expect(world.seenBridge).toEqual(['library-0.2.1'])
  expect(leftovers(world)).toEqual([])
})

test('a first install with no copy downloads and runs the new library', async () => {
  const world = makeWorld()
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  expect(world.files.get(VERSION_FILE)).toBe('v0.2.1')
  expect(world.seenBridge).toEqual(['library-0.2.1'])
})

test('a checksum that does not match keeps the old copy and its version', async () => {
  const world = makeWorld({ sumOverride: '0'.repeat(64) })
  install(world, '0.2.0')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  expect(world.files.get(VERSION_FILE)).toBe('v0.2.0')
  expect(world.files.get(BRIDGE)).toBe('library-0.2.0')
  expect(world.seenBridge).toEqual(['library-0.2.0'])
  expect(leftovers(world)).toEqual([])
})

test('a checksum asset that is not a sha256 is a failed update, old copy kept', async () => {
  const world = makeWorld({ sumOverride: 'not-a-hash' })
  install(world, '0.2.0')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  expect(world.streamed).toEqual([])
  expect(world.seenBridge).toEqual(['library-0.2.0'])
})

test('a bad checksum with no copy installed fails and runs nothing', async () => {
  const world = makeWorld({ sumOverride: '0'.repeat(64) })
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(false)
  expect(world.files.has(BRIDGE)).toBe(false)
  expect(world.runs).toEqual([])
})

test('offline with an old copy uses it', async () => {
  const world = makeWorld({ offline: true })
  install(world, '0.2.0')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  expect(world.seenBridge).toEqual(['library-0.2.0'])
  expect(world.streamed).toEqual([])
})

test('a rate-limited release lookup uses the old copy', async () => {
  const world = makeWorld({ apiStatus: 403 })
  install(world, '0.2.0')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  expect(world.seenBridge).toEqual(['library-0.2.0'])
})

test('offline with no copy fails and runs nothing', async () => {
  const world = makeWorld({ offline: true })
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(false)
  if (!out.ok) expect(out.reason.includes('not installed')).toBe(true)
  expect(world.runs).toEqual([])
})

test('a tag that is not a plain version is refused before any download', async () => {
  const world = makeWorld({ latest: '../evil' })
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(false)
  expect(world.streamed).toEqual([])
  expect(world.fetched).toEqual([API])
})

test('node runs the library first and bun is not tried', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  expect(world.runs).toEqual(SEEN_NODE_ONLY)
})

test('a node that is missing falls back to bun', async () => {
  const world = makeWorld({ node: 'missing' })
  install(world, '0.2.1')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  expect(world.runs).toEqual(['node', 'bun'])
})

test('a node that dies with no reply falls back to bun', async () => {
  const world = makeWorld({ node: 'broken' })
  install(world, '0.2.1')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  expect(world.runs).toEqual(['node', 'bun'])
})

test('neither node nor bun runnable is a failure, not a throw', async () => {
  const world = makeWorld({ node: 'missing', bun: 'missing' })
  install(world, '0.2.1')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(false)
  if (!out.ok) expect(out.reason.includes('node') && out.reason.includes('bun')).toBe(true)
  // The second pair is the harmless text that tells a broken library from a text that broke it.
  expect(world.runs).toEqual(['node', 'bun', 'node', 'bun'])
})

test('an error line from the bridge is a failure and bun is not tried', async () => {
  const world = makeWorld({ replyOverride: '{"error":"request has no string field t"}\n', replyExit: 2 })
  install(world, '0.2.1')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(false)
  if (!out.ok) expect(out.reason.includes('request has no string field t')).toBe(true)
  expect(world.runs).toEqual(['node'])
})

test('a nonzero exit is a failure even when the reply parses', async () => {
  const world = makeWorld({ replyOverride: '{"t":"{}","h":{}}\n', replyExit: 1 })
  install(world, '0.2.1')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(false)
})

test('an incomplete reply is a failure', async () => {
  for (const reply of ['{"t":"{}"}\n', '{"t":5,"h":{}}\n', '{"t":"{}","h":{"x":"a"}}\n', '{"t":"not json","h":{}}\n']) {
    const world = makeWorld({ replyOverride: reply })
    install(world, '0.2.1')
    const out = await ask(world, { a: 1 })
    expect(out.ok).toBe(false)
  }
})

test('an input that is not JSON is a failure before any call', async () => {
  const world = makeWorld()
  const out = await ask(world, undefined)
  expect(out.ok).toBe(false)
  expect(world.fetched).toEqual([])
})

test('a secret in a nested value is redacted and the structure round-trips', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  const input = { tool: 'Bash', args: { list: ['plain', `token ${TOKEN} end`, 7, null, true], deep: { n: 1.5 } }, flag: false }
  const out = await ask(world, input)
  expect(out.ok).toBe(true)
  if (out.ok) {
    const value = out.value as typeof input
    const list = value.args.list
    expect(list).toHaveLength(5)
    expect(list[0]).toBe('plain')
    expect(String(list[1]).includes(TOKEN)).toBe(false)
    expect(/REDACTED/.test(String(list[1]))).toBe(true)
    expect(String(list[1]).startsWith('token ') && String(list[1]).endsWith(' end')).toBe(true)
    expect(list.slice(2)).toEqual([7, null, true])
    expect({ ...value, args: { ...value.args, list: [] } }).toEqual({ tool: 'Bash', args: { list: [], deep: { n: 1.5 } }, flag: false })
    expect(out.hits >= 1).toBe(true)
  }
  expect(JSON.stringify(input).includes(TOKEN)).toBe(true)
})

test('the request is one jsonl line holding the whole input as one JSON string', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  const input = { a: `x ${TOKEN}`, b: [1] }
  await ask(world, input)
  expect(world.stdins).toHaveLength(1)
  const line = world.stdins[0] ?? ''
  expect(line.endsWith('\n')).toBe(true)
  expect(line.split('\n')).toHaveLength(2)
  // No passes here: this text goes to Jev, where a home path must stay rewritten (TRDD-SZY4SXSY).
  expect(JSON.parse(line)).toEqual({ op: 'jsonl', t: JSON.stringify(input), homes: [] })
})

test('a value under a password-named key is redacted inside the JSON line', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  const out = await ask(world, { cmd: 'login', [PW_KEY]: PW_VALUE })
  expect(out.ok).toBe(true)
  if (out.ok) {
    const value = out.value as Record<string, string>
    expect(value.cmd).toBe('login')
    expect(value[PW_KEY]).not.toBe(PW_VALUE)
    expect(/REDACTED/.test(String(value[PW_KEY]))).toBe(true)
  }
})

// TRDD-RWJYWWZY (issue 92): this text goes to Jev, an outside service.
const inJson = `curl -d '${JSON.stringify({ note: 'a\nb', [PW_KEY]: PW_VALUE })}' https://example.com`

test('a secret in a JSON argument with an escape is hidden from Jev and counts as a hit', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  const out = await ask(world, { command: inJson })
  expect(out).toEqual({ ok: true, value: { command: inJson.replace(PW_VALUE, '[REDACTED:assignment]') }, hits: 1 })
  expect(world.runs).toEqual(['node', 'node'])
})

test('a further reading that fails makes the text unusable for Jev, for JSON and for terminal codes', async () => {
  const code = String.fromCharCode(27) + '[31m'
  for (const text of [inJson, `echo ${code}x`]) {
    const world = makeWorld({ breaksAt: 2 })
    install(world, '0.2.1')
    expect([text === inJson, await ask(world, { command: text })]).toEqual([text === inJson, { ok: false, reason: 'a further reading for secrets did not finish', unread: true }])
  }
})

test('all library runs of one text for Jev share 80 seconds', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  const base = fakeEngine(world)
  const limits: (number | undefined)[] = []
  const slow = { ...base, process: { ...base.process, run: async (argv: readonly string[], opts?: { stdin?: string; timeoutMs?: number }) => {
    limits.push(opts?.timeoutMs)
    world.time += 39_000
    return await (base.process.run as unknown as (argv: readonly string[], opts?: { stdin?: string }) => Promise<Ran>)(argv, opts)
  } } } as unknown as EngineInterface
  await redactWithLibrary(slow, { command: `${String.fromCharCode(27)}[31mx ${inJson}` }, () => world.time)
  expect(limits).toEqual([40_000, 40_000, 2_000])
})

test('hits are the sum of every count in the reply', async () => {
  const world = makeWorld({ replyOverride: '{"t":"{\\"a\\":1}","h":{"one":2,"two":3}}\n' })
  install(world, '0.2.1')
  const out = await ask(world, { a: 1 })
  expect(out.ok).toBe(true)
  if (out.ok) {
    expect(out.hits).toBe(5)
    expect(out.value).toEqual({ a: 1 })
  }
})

test('two back-to-back redactions share one release lookup', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  expect((await ask(world, { a: 1 })).ok).toBe(true)
  expect((await ask(world, { b: 2 })).ok).toBe(true)
  expect(apiCalls(world)).toBe(1)
  expect(world.fetched).toHaveLength(1)
})

test('calls 6 seconds apart each make their own lookup', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  await ask(world, { a: 1 })
  world.time += 6000
  await ask(world, { b: 2 })
  expect(apiCalls(world)).toBe(2)
})

test('the share lasts under 5 seconds and not 5 seconds', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  await ask(world, { a: 1 })
  world.time += 4999
  await ask(world, { a: 1 })
  expect(apiCalls(world)).toBe(1)
  world.time += 1
  await ask(world, { a: 1 })
  expect(apiCalls(world)).toBe(2)
})

test('a failed lookup is shared too, so a rate limit is not hammered', async () => {
  const world = makeWorld({ apiStatus: 403 })
  install(world, '0.2.0')
  const first = await ask(world, { a: 1 })
  const second = await ask(world, { a: 1 })
  expect(first.ok && second.ok).toBe(true)
  expect(apiCalls(world)).toBe(1)
})

test('a release published between two asks is picked up by the later ask', async () => {
  const world = makeWorld({ latest: 'v0.2.1' })
  install(world, '0.2.1')
  await ask(world, { a: 1 })
  world.latest = 'v0.2.2'
  world.asset = 'library-0.2.2'
  world.time += 6000
  await ask(world, { a: 1 })
  expect(world.files.get(VERSION_FILE)).toBe('v0.2.2')
  expect(world.seenBridge).toEqual(['library-0.2.1', 'library-0.2.2'])
})

test('a clock that moves backwards does not extend the share', async () => {
  const world = makeWorld()
  install(world, '0.2.1')
  await ask(world, { a: 1 })
  world.time -= 1000
  await ask(world, { a: 1 })
  expect(apiCalls(world)).toBe(2)
})
