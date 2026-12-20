import { expect, mock, test } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'
import { installLibrary, redactInstalled, redactWithLibrary } from '../hooks/shield-runtime.js'
import { OUTPUT_MAX_CHARS, redactOutput, writeGuard } from '../hooks/output-redaction.js'

// Output redaction (TRDD-SI80L1C3): while the mod is on, a tool result goes through the installed secrets library before the model reads it; no Edit, Write or NotebookEdit may add a redaction mark to a file; the library is installed at session start, never on a tool call.
// Synthetic secret and mark, assembled at run time so no secret-shaped literal or mark sits in this file (the write guard would refuse to add a mark to it).
const TOKEN = 'gh' + 'p_' + 'A1b2'.repeat(9)
const MARK = '[JANITOR-' + 'REDACTED:github-token]'
// A looser mark shape (the write guard refuses it only once this load delivered it).
const LOOSE = '[REDACTED:' + 'loose-kind]'
const DATA = '/data'
const BRIDGE = `${DATA}/ssc/redact_bridge.mjs`
const API = 'https://api.github.com/repos/Emasoft/secrets-shield-core/releases/latest'

// The bridge's protocol for op "jsonl": one request line in, one {t, h} line out. This stand-in hides the token shape as v0.2.1 does (checked against the real bridge).
function fakeBridge(stdin: string, mode: 'ok' | 'no-mark' | 'loose' = 'ok'): string {
  const request = JSON.parse(stdin.split('\n')[0] ?? '') as { op: string; t: string }
  let hits = 0
  // As the real bridge does: op "jsonl" decodes each string first; any other op scans the raw JSON text. A token right after a letter or digit is not seen (measured on v0.3.0: the closing letter of a color code hides it).
  const shape = /(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{36}/g
  const hide = (text: string) =>
    text.replace(shape, () => {
      hits += 1
      return mode === 'ok' ? MARK : mode === 'loose' ? LOOSE : 'hidden'
    })
  const t = request.op === 'jsonl' ? JSON.stringify(JSON.parse(request.t), (_key, value: unknown) => (typeof value === 'string' ? hide(value) : value)) : hide(request.t)
  return JSON.stringify({ t, h: { 'github-token': hits } }) + '\n'
}

const ranOk = (stdout: string) => ({ exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })

// ===== the library functions, on a hand-built `$` (the style of shield-runtime.test.ts: dependent calls a one-shot stub cannot follow) =====

type World = { files: Map<string, string>; node: 'ok' | 'slow' | 'no-mark' | 'loose'; bun: 'ok' | 'slow'; offline: boolean; latest: string; fetched: string[]; streamed: string[]; runs: string[]; stdins: string[]; time: number }

let nextBase = 1_000_000_000
const makeWorld = (init: Partial<World> = {}): World => ({ files: new Map(), node: 'ok', bun: 'ok', offline: false, latest: 'v0.2.1', fetched: [], streamed: [], runs: [], stdins: [], time: (nextBase += 100_000), ...init })
const installed = (world: World, version = 'v0.2.1'): void => {
  world.files.set(BRIDGE, 'library')
  world.files.set(`${DATA}/ssc/VERSION`, version)
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function fakeEngine(world: World): EngineInterface {
  const engine = {
    process: {
      hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: DATA }),
      run: async (argv: readonly string[], opts?: { stdin?: string }) => {
        const cmd = String(argv[0])
        world.runs.push(cmd)
        const mode = cmd === 'node' ? world.node : world.bun
        if (mode === 'slow') {
          // a child still running at its timeout: the run rejects after the timeout has passed
          world.time += 21_000
          throw new Error('timed out')
        }
        world.stdins.push(opts?.stdin ?? '')
        return ranOk(fakeBridge(opts?.stdin ?? '', mode))
      },
    },
    http: {
      fetch: async (url: string) => {
        world.fetched.push(url)
        if (world.offline) throw new Error('offline')
        if (url === API) return { status: 200, ok: true, headers: {}, text: JSON.stringify({ tag_name: world.latest }) }
        return { status: 200, ok: true, headers: {}, text: `${await sha256Hex('library')}  redact_bridge.mjs\n` }
      },
      stream: (url: string) => {
        world.streamed.push(url)
        const feed = (async function* () {
          yield { base64: btoa('library') }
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

// A stand-in reply with the given hit kinds, for the two cases the token fake cannot produce.
function replying(world: World, t: (sent: string) => string, h: Record<string, number>): EngineInterface {
  const base = fakeEngine(world)
  return { ...base, process: { ...base.process, run: async (_argv: readonly string[], opts?: { stdin?: string }) => {
    world.stdins.push(opts?.stdin ?? '')
    return ranOk(JSON.stringify({ t: t((JSON.parse((opts?.stdin ?? '').split('\n')[0] ?? '') as { t: string }).t), h }) + '\n')
  } } } as unknown as EngineInterface
}

test('a reply that only rewrote home paths leaves the result as it is and is not reported', async () => {
  const world = makeWorld()
  installed(world)
  const $ = replying(world, (sent) => sent.replace('/Users/someone', '~'), { 'home-path': 1 })
  expect(await redactOutput($, { stdout: 'see /Users/someone/file.txt' }, () => world.time)).toEqual({ kind: 'same' })
})

test('a secret at the start of a second line is still hidden, and the request keeps the op that decodes each string', async () => {
  const world = makeWorld()
  installed(world)
  const out = await redactOutput(fakeEngine(world), { stdout: 'first line\n' + TOKEN }, () => world.time)
  expect(out).toEqual({ kind: 'redacted', value: { stdout: 'first line\n' + MARK }, marks: [MARK] })
  expect((JSON.parse(world.stdins[0] ?? '') as { op: string }).op).toBe('jsonl')
})

const esc = String.fromCharCode(27)
// What one tool result becomes through the stand-in bridge.
const redacted = (stdout: string) => {
  const world = makeWorld()
  installed(world)
  return redactOutput(fakeEngine(world), { stdout }, () => world.time)
}
const hidden = (stdout: string) => ({ kind: 'redacted', value: { stdout }, marks: [MARK] })

test('a token split by a link code that ends in BEL is hidden (issue #16)', async () => {
  const link = esc + ']8;;u' + String.fromCharCode(7)
  expect(await redacted(TOKEN.slice(0, 10) + link + TOKEN.slice(10))).toEqual(hidden(MARK))
})

test('a token split by a color code is hidden, and the codes go (issue #9)', async () => {
  const text = esc + '[31m' + TOKEN.slice(0, 10) + esc + '[1m' + TOKEN.slice(10) + esc + '[0m kept'
  expect(await redacted(text)).toEqual(hidden(MARK + ' kept'))
})

test('a whole token right after a color code is hidden (issue #9)', async () => {
  expect(await redacted(esc + '[31m' + TOKEN)).toEqual(hidden(MARK))
})

test('a token after the charset switch that a terminal reset writes is hidden (issue #9)', async () => {
  expect(await redacted(esc + '(B' + esc + '[m' + TOKEN)).toEqual(hidden(MARK))
})

test('a token after the one-character CSI is hidden (issue #9)', async () => {
  expect(await redacted(String.fromCharCode(0x9b) + '31m' + TOKEN)).toEqual(hidden(MARK))
})

test('a string code goes with its text, so none of it is glued to the token after it (issue #9)', async () => {
  for (const introducer of [']', 'P', 'X', '^', '_']) {
    // the color code after the string code makes the first reading miss the token; text left behind would be glued to it
    expect(await redacted(esc + introducer + 'text' + esc + String.fromCharCode(92) + esc + '[31m' + TOKEN)).toEqual(hidden(MARK))
  }
})

test('the Jev evidence path reads through color codes too (issue #9)', async () => {
  const world = makeWorld()
  installed(world)
  const evidence = await redactWithLibrary(fakeEngine(world), { command: esc + '[31m' + TOKEN }, () => world.time)
  expect(evidence.ok && evidence.value).toEqual({ command: MARK })
})

test('a result the first reading already hides keeps its colors', async () => {
  expect(await redacted(esc + '[31m ' + TOKEN)).toEqual(hidden(esc + '[31m ' + MARK))
})

test('colored output with nothing to hide is left as it is', async () => {
  expect(await redacted(esc + '[31m' + 'red' + esc + '[0m text')).toEqual({ kind: 'same' })
})

test('a tool result is redacted with the installed copy and no release lookup or download', async () => {
  const world = makeWorld()
  installed(world)
  const out = await redactInstalled(fakeEngine(world), { stdout: `T=${TOKEN}` }, () => world.time)
  expect(out.ok && JSON.stringify(out.value)).toBe(JSON.stringify({ stdout: `T=${MARK}` }))
  expect([world.fetched, world.streamed, world.runs]).toEqual([[], [], ['node']])
})

test('with no installed copy the output path fails, runs nothing and makes no network call', async () => {
  const world = makeWorld()
  const out = await redactInstalled(fakeEngine(world), { stdout: TOKEN }, () => world.time)
  expect(out.ok).toBe(false)
  expect([world.fetched, world.streamed, world.runs]).toEqual([[], [], []])
})

test('a runner that times out is not followed by another, so one result costs one timeout', async () => {
  const world = makeWorld({ node: 'slow', bun: 'slow' })
  installed(world)
  const out = await redactInstalled(fakeEngine(world), { stdout: TOKEN }, () => world.time)
  expect([out.ok, out.ok ? '' : out.reason]).toEqual([false, 'the library gave no answer within 20 s'])
  expect(world.runs.length).toBe(1)
})

test('the session-start install downloads a missing copy, skips a current one, and keeps an old one when offline', async () => {
  const fresh = makeWorld()
  expect(await installLibrary(fakeEngine(fresh))).toEqual({ ok: true, version: 'v0.2.1' })
  expect([fresh.streamed.length, fresh.files.get(BRIDGE), fresh.files.get(`${DATA}/ssc/VERSION`)]).toEqual([1, 'library', 'v0.2.1'])
  const current = makeWorld()
  installed(current)
  expect((await installLibrary(fakeEngine(current))).ok).toBe(true)
  expect([current.fetched, current.streamed]).toEqual([[API], []])
  const offlineOld = makeWorld({ offline: true })
  installed(offlineOld, 'v0.2.0')
  expect(await installLibrary(fakeEngine(offlineOld))).toEqual({ ok: false, reason: 'offline', hasCopy: true })
  const offlineNone = makeWorld({ offline: true })
  expect(await installLibrary(fakeEngine(offlineNone))).toEqual({ ok: false, reason: 'offline', hasCopy: false })
})

test('image bytes never reach the library and come back untouched beside the redacted text', async () => {
  const world = makeWorld()
  installed(world)
  const bytes = btoa('fixture image bytes')
  const result = { content: [{ type: 'image', data: bytes, mimeType: 'image/png' }, { type: 'text', text: `key ${TOKEN}` }] }
  const verdict = await redactOutput(fakeEngine(world), result, () => world.time)
  expect(verdict).toEqual({ kind: 'redacted', value: { content: [{ type: 'image', data: bytes, mimeType: 'image/png' }, { type: 'text', text: `key ${MARK}` }] }, marks: [MARK] })
  expect(world.stdins.join('').includes(bytes)).toBe(false)
})

test('a result over the size bound goes on unredacted without running the library', async () => {
  const world = makeWorld()
  installed(world)
  const verdict = await redactOutput(fakeEngine(world), { stdout: TOKEN + 'x'.repeat(OUTPUT_MAX_CHARS) }, () => world.time)
  expect(verdict.kind === 'passed' && verdict.cause).toBe('size')
  expect(world.runs).toEqual([])
})

test('a change the write guard could not recognise goes on unredacted', async () => {
  const world = makeWorld({ node: 'no-mark' })
  installed(world)
  const verdict = await redactOutput(fakeEngine(world), { stdout: TOKEN }, () => world.time)
  expect(verdict.kind === 'passed' && verdict.cause).toBe('mark')
})

test('a looser mark the library delivered is refused like its own; a looser one never delivered is not', async () => {
  const world = makeWorld({ node: 'loose' })
  installed(world)
  const $ = fakeEngine(world)
  const verdict = await redactOutput($, { stdout: TOKEN }, () => world.time)
  expect(verdict.kind).toBe('redacted')
  expect(await writeGuard($, { tool: 'Write', file_path: '/work/b.env', content: `T=${LOOSE}` })).toContain('refused this write')
  expect(await writeGuard($, { tool: 'Write', file_path: '/work/c.ts', content: 'log("[REDACTED:other-kind]")' })).toBeNull()
})

test('the write guard refuses an Edit, a Write or a NotebookEdit that adds a mark, and lets one that keeps a mark already there go on', async () => {
  const world = makeWorld()
  world.files.set('/work/has-mark.md', `a ${MARK} b`)
  const $ = fakeEngine(world)
  const guard = (input: object) => writeGuard($, input)
  expect(await guard({ tool: 'Edit', file_path: '/work/a.env', old_string: 'T=1', new_string: `T=${MARK}` })).toContain('refused this write')
  expect(await guard({ tool: 'Edit', file_path: '/work/a.env', old_string: `T=${MARK}\nA=1`, new_string: `T=${MARK}\nA=2` })).toBeNull()
  expect(await guard({ tool: 'Write', file_path: '/work/a.env', content: `T=${MARK}` })).toContain('refused this write')
  expect(await guard({ tool: 'Write', file_path: '/work/has-mark.md', content: `a ${MARK} c` })).toBeNull()
  expect(await guard({ tool: 'NotebookEdit', notebook_path: '/work/n.ipynb', new_source: `t = "${MARK}"` })).toContain('refused this write')
  expect(await guard({ tool: 'Write', file_path: '/work/plain.md', content: 'no mark here' })).toBeNull()
})

// ===== through the mod's own hooks =====

const slash = (args: string) => ({ command: 'jev-auto-allow', args, origin: { kind: 'composer' } as const, presentation: { isFullscreen: false, columns: 120 } })

type Kit = { library: 'ok' | 'missing'; below: Record<string, unknown>; runs: string[]; logs: string[]; files: Map<string, string>; ran: string[]; hangFetch: boolean; fetches: number }

// The engine stubs a session needs, the library installed and current by default (library 'missing': no copy and no network).
function kit(on: On, init: Partial<Kit> = {}): Kit {
  const world: Kit = { library: 'ok', below: {}, runs: [], logs: [], files: new Map(), ran: [], hangFetch: false, fetches: 0, ...init }
  const saved = new Map<string, unknown>([['jev', 'off']])
  on('store.get', (_$, e) => ({ value: saved.get(e.key) }))
  on('store.set', (_$, e) => {
    saved.set(e.key, e.value)
    return { value: undefined }
  })
  on('command.run', () => ({ text: '' }))
  on('command.register', () => ({ value: { command: 'jev-auto-allow' } }))
  on('session.start', () => ({ cwd: '/work' }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', (_$, e) => {
    world.logs.push(e.text)
    return { value: undefined }
  })
  on('classic.PostToolUse', () => world.below)
  on('classic.PostToolUseFailure', () => ({}))
  on('tool.check', () => ({ decision: 'allow', reason: 'no rule' }))
  on('tool.call', (_$, e) => {
    world.ran.push(String(e.tool))
    const command = String((e as { command?: unknown }).command ?? '')
    const failed = `Exit code 1\nexport T=${TOKEN}`
    if (command === 'fail core') return { isError: true, result: failed, text: failed }
    if (command === 'fail hook') return { deny: failed }
    return { result: 'ran' }
  })
  on('session.cwd', () => ({ value: '/work' }))
  on('session.root', () => ({ value: '/work' }))
  on('env.get', () => ({ value: undefined }))
  mock.clock(on)
  on('fs.stat', () => ({ value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false, realPath: '/work' } }))
  on('fs.list', () => ({ deny: 'no listing' }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA } }))
  on('http.fetch', () => {
    world.fetches += 1
    return world.hangFetch ? new Promise<never>(() => undefined) : { deny: 'no network in the tests' }
  })
  on('fs.exists', (_$, e) => ({ value: world.library === 'ok' && e.path === BRIDGE }))
  on('fs.read', (_$, e) => {
    if (world.library === 'ok' && e.path === `${DATA}/ssc/VERSION`) return { value: 'v0.2.1' }
    const text = world.files.get(e.path)
    return text === undefined ? { deny: 'no file' } : { value: text }
  })
  on('process.run', (_$, e) => {
    const argv = [...e.argv]
    world.runs.push(String(argv[0]))
    const answer = (stdout = '', exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (argv[0] === 'node' || argv[0] === 'bun') return answer(fakeBridge(e.init?.stdin ?? ''))
    // the git snapshot before a Bash command: a working folder that is no git repository
    if (argv[0] === 'git') return answer('', 128)
    return answer()
  })
  return world
}

const bashResult = (stdout: string) => ({ tool_name: 'Bash', tool_input: { command: 'cat .env' }, tool_response: { stdout, stderr: '', interrupted: false, isImage: false }, tool_use_id: 'u1' })

test('with the mod on, a Bash result holding a token reaches the model with the mark, every other field as it was', async ($, on) => {
  kit(on)
  await $.command.run(slash('on'))
  const answer = await $.classic.PostToolUse(bashResult(`export T=${TOKEN}\n`))
  expect(answer.updatedToolOutput).toEqual({ stdout: `export T=${MARK}\n`, stderr: '', interrupted: false, isImage: false })
})

test('a result with no secret goes on exactly as the hooks beneath answered, with no rewrite', async ($, on) => {
  const world = kit(on, { below: { additionalContext: ['a note'] } })
  await $.command.run(slash('on'))
  const answer = await $.classic.PostToolUse(bashResult('hello\n'))
  expect(JSON.stringify(answer)).toBe(JSON.stringify({ additionalContext: ['a note'] }))
  expect(world.runs).toEqual(['node'])
})

test('with the mod off, no result is redacted and the library never runs', async ($, on) => {
  const world = kit(on)
  const answer = await $.classic.PostToolUse(bashResult(`export T=${TOKEN}\n`))
  expect(answer.updatedToolOutput).toBeUndefined()
  expect(world.runs).toEqual([])
})

test('a rewrite made by a settings hook beneath is the one redacted', async ($, on) => {
  kit(on, { below: { updatedToolOutput: { stdout: `shown ${TOKEN}`, stderr: '', interrupted: false, isImage: false } } })
  await $.command.run(slash('on'))
  const answer = await $.classic.PostToolUse(bashResult('original\n'))
  expect(answer.updatedToolOutput).toEqual({ stdout: `shown ${MARK}`, stderr: '', interrupted: false, isImage: false })
})

test('with the library missing, results go on unchanged and one log line names the cause', async ($, on) => {
  const world = kit(on, { library: 'missing' })
  await $.command.run(slash('on'))
  for (const id of ['a', 'b']) {
    const answer = await $.classic.PostToolUse({ ...bashResult(`export T=${TOKEN}\n`), tool_use_id: id })
    expect(answer.updatedToolOutput).toBeUndefined()
  }
  expect(world.logs.filter((line) => line.includes('went to the model unredacted'))).toEqual([expect.stringContaining('library is not installed')])
})

// Core answers a failed command as { isError, text }; a hook beneath answers with { deny }. The model reads either text.
test('the output of a failed Bash command reaches the model with the mark, from core or from a hook beneath', async ($, on) => {
  kit(on)
  await $.command.run(slash('on'))
  for (const command of ['fail core', 'fail hook']) {
    const result = (await $.tool.call({ tool: 'Bash', command })) as { isError?: boolean; text?: string; deny?: string }
    const text = result.text ?? result.deny ?? ''
    expect([command, text.includes(MARK), text.includes(TOKEN)]).toEqual([command, true, false])
  }
})

test('an Edit or a Write that adds a library mark is refused even with the mod off; one that keeps the file\'s marks, or holds a plain [REDACTED] never shown to Claude, runs', async ($, on) => {
  const world = kit(on, { files: new Map([['/work/has-mark.md', `a ${MARK} b`]]) })
  const write = (await $.tool.call({ tool: 'Write', file_path: '/work/a.env', content: `T=${MARK}` })) as { deny?: string; isError?: boolean; text?: string }
  expect(write.deny ?? write.text ?? '').toContain('refused this write')
  const edit = (await $.tool.call({ tool: 'Edit', file_path: '/work/a.env', old_string: 'T=1', new_string: `T=${MARK}` })) as { deny?: string; text?: string }
  expect(edit.deny ?? edit.text ?? '').toContain('refused this write')
  await $.tool.call({ tool: 'Write', file_path: '/work/has-mark.md', content: `a ${MARK} c` })
  await $.tool.call({ tool: 'Edit', file_path: '/work/has-mark.md', old_string: `${MARK} b`, new_string: `${MARK} c` })
  // A common placeholder in code, not one this load put in a result: the guard leaves it alone.
  await $.tool.call({ tool: 'Write', file_path: '/work/log.ts', content: 'log("[REDACTED]")' })
  expect(world.ran).toEqual(['Write', 'Edit', 'Write'])
})

test('session start returns while the library install is still waiting on the network', async ($, on) => {
  const world = kit(on, { hangFetch: true })
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  // The install started (one release lookup, never answered) and the start did not wait for it.
  expect(world.fetches).toBe(1)
})

test('a failed install is logged once, with the first unredacted result, and tried again at the next session start', async ($, on) => {
  const world = kit(on, { library: 'missing' })
  const start = () => $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await start()
  await $.command.run(slash('on'))
  for (const id of ['a', 'b']) await $.classic.PostToolUse({ ...bashResult(`export T=${TOKEN}\n`), tool_use_id: id })
  await start()
  await $.classic.PostToolUse({ ...bashResult(`export T=${TOKEN}\n`), tool_use_id: 'c' })
  expect(world.fetches).toBe(2)
  expect(world.logs.filter((line) => line.includes('went to the model unredacted'))).toEqual([expect.stringContaining('the install at session start failed')])
})
