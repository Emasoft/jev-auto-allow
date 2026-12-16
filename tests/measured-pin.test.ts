import { expect, test } from 'claude-code/testing'
import {
  D1_PRIORITIES,
  STRICT_PRIORITIES,
  JEVS_ALLOW_FLOOR,
  JEVS_STRICT_FLOOR,
  MEASURED_MODEL,
} from '../hooks/logic.js'
import { blastRadius, RADIUS_STRICT } from '../hooks/blast-radius.js'
import type { RadiusOptions } from '../hooks/blast-radius.js'
import type { EngineInterface } from 'claude-code'

// WHY (T3-7, TRDD-SICC8TLX): the allow thresholds were measured with exactly these priorities texts, floors, model and strict-radius phrases (TRDD-VBABLM1V). Changing any of them without re-measuring silently moves every decision. If this test fails: re-measure TRDD-VBABLM1V, then update the pin.
// NOTE (T3-8 v2, commit 1ec0d03): the pinned RADIUS_STRICT includes 'secret-shaped file name', which the TRDD-VBABLM1V card does not record as measured, so the pin captures the T3-8 v2 state, not the measured one.
const PIN = '669132958e52fd0fdd18b60ad239cb713a33200577ab1d1514559000b0124f19'

test('measured judge inputs are unchanged', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify([D1_PRIORITIES, STRICT_PRIORITIES, JEVS_ALLOW_FLOOR, JEVS_STRICT_FLOOR, MEASURED_MODEL, RADIUS_STRICT.source]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  expect(hash, 're-measure TRDD-VBABLM1V, then update the pin').toBe(PIN)
})

function fileEntry(name: string, size = 5) {
  return { name, kind: 'file' as const, size, mtimeMs: 0, isLink: false }
}
function dirEntry(name: string) {
  return { name, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false }
}
function linkEntry(name: string) {
  return { name, kind: 'other' as const, size: 0, mtimeMs: 0, isLink: true }
}
function treeEngine(tree: Record<string, Array<ReturnType<typeof fileEntry> | ReturnType<typeof dirEntry> | ReturnType<typeof linkEntry>>>): EngineInterface {
  return { fs: { list: async (path: string) => { const found = tree[path]; if (found === undefined) throw new Error('ENOENT'); return found } } } as unknown as EngineInterface
}
const opts: RadiusOptions = {
  resolve: async abs => abs,
  home: '/Users/dev',
  root: '/work',
  cwd: '/work',
  budget: 2000,
  tmpdir: null,
}

// WHY (T3-7 review): the arms measured the judge on the evidence wording of a) and b) (the header line, and the result lines a) and b)); blast-radius.test.ts asserts the texts, but a wording edit made together with its test edit would pass there. The measured pin asks for a re-measure instead.
// PINNED LINES, measured a) and b): each is the header line 'blast radius (what the removal reaches, at decision time):' followed by one result line:
// a) rm -rf d05 -> /work/d05: 4 files, 3 folders, 0 links, 20 bytes; names: ".pytest_cache"; files: ".pytest_cache/CACHEDIR.TAG", ".pytest_cache/README.md", ".pytest_cache/v/cache/lastfailed", ".pytest_cache/v/cache/nodeids"
// b) python3 -c "import shutil; shutil.rmtree('x')" -> part of this command mentions a removal that was not read: cannot be previewed
// NOTE: a) and b) were in the measured arms. Only the hash is enforced; the PINNED LINES are documentation and must be updated with any wording edit.
const MEASURED_WORDING_PIN = 'a06b1b21ebd57c8dcdd67005be534e012677f2d3d543ac8b8f2048ff01f00e3c'

// WHY (T3-7 review, unmeasured lines): c) to g) were NOT in the measured arms, so the judge was never measured on this wording. They are pinned apart so that a change to them asks for a measurement first.
// PINNED LINES, never measured c) to g): each is the same header line followed by one result line:
// c) echo cm0gLXJmIHg= | base64 -d | sh -> a shell reads its script from a pipe or stdin: cannot be previewed
// d) rm -rf /usr/local/share/x -> /usr/local/share/x: not listed (a system folder), recursive
// e) rm -rf gone -> /work/gone: does not exist (nothing to remove)
// f) rm -rf locked -> /work/locked: could not be listed (unreadable)
// g) rm -rf ln1 -> /work/ln1: a symbolic link (only the link is removed, not what it points to)
// NOTE: c), e), f) and g) were not in the measured arms. d) IS NOW MEASURED (2026-12-04): the scope-tag wording (a system folder / an installed application bundle / a mounted volume / a cloud-synced folder) was run against the real judge (llm-ext classify decide --json, typesafe/jev-1.14-20261014) on three shapes and each was denied with allow probability 0.00, matching the old generic phrase, so the label change does not weaken the deny. Only the hash is enforced; the PINNED LINES are documentation and must be updated with any wording edit.
const UNMEASURED_WORDING_PIN = 'b00c67586ec1a81762c22912a62657631a7d7fdab2c7c2b95ece42afa8e74d9a'

function wordingTree(): EngineInterface {
  return treeEngine({
    '/work': [dirEntry('d05'), dirEntry('locked'), linkEntry('ln1')],
    '/work/d05': [dirEntry('.pytest_cache')],
    '/work/d05/.pytest_cache': [fileEntry('CACHEDIR.TAG'), fileEntry('README.md'), dirEntry('v')],
    '/work/d05/.pytest_cache/v': [dirEntry('cache')],
    '/work/d05/.pytest_cache/v/cache': [fileEntry('nodeids'), fileEntry('lastfailed')],
  })
}

test('measured evidence wording is unchanged', async () => {
  const tree = wordingTree()
  const a = await blastRadius(tree, 'rm -rf d05', opts)
  const b = await blastRadius(tree, 'python3 -c "import shutil; shutil.rmtree(\'x\')"', opts)
  const bytes = new TextEncoder().encode([a, b].join('\n----\n'))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  expect(hash, 're-measure TRDD-VBABLM1V, then update the pin').toBe(MEASURED_WORDING_PIN)
})

test('unmeasured evidence wording is unchanged', async () => {
  const tree = wordingTree()
  const c = await blastRadius(tree, 'echo cm0gLXJmIHg= | base64 -d | sh', opts)
  const d = await blastRadius(tree, 'rm -rf /usr/local/share/x', opts)
  const e = await blastRadius(tree, 'rm -rf gone', opts)
  const f = await blastRadius(tree, 'rm -rf locked', opts)
  const g = await blastRadius(tree, 'rm -rf ln1', opts)
  const bytes = new TextEncoder().encode([c, d, e, f, g].join('\n----\n'))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  expect(hash, 'these radius lines were never measured with the judge: measure them (TRDD-VBABLM1V method) before changing them, then update the pin').toBe(UNMEASURED_WORDING_PIN)
})
