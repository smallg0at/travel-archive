/**
 * smoke.mjs — prove the plugin loads and answers, without a harness restart.
 *
 * Run it with the Electron binary standing in for Node (there is no `node` on
 * PATH on this machine) and with forward slashes, because a backslash path inside
 * `-e` gets mangled by the Windows argument parser:
 *
 *   $env:ELECTRON_RUN_AS_NODE=1
 *   & 'C:\Users\small\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' `
 *       -e "(async()=>{await import('file:///C:/Code/proj/integrations/dsh/smoke.mjs')})()"
 *
 * It checks six things the plan promised: the five tools register; each one
 * answers against the live server; `textKey` still matches the real translation
 * file (a copy that drifted reads every translation as missing); a Chinese search
 * returns Chinese text; a dead server degrades to the mirror with a banner
 * instead of failing shut; and an unreadable mirror fails loudly with both
 * probed paths and the start command.
 */

import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DATA = join(HERE, '..', '..', 'pipeline', 'data')
const DEAD = 'http://127.0.0.1:18999'

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

/** Mount the plugin with a fake Cordis context and collect what it registered. */
async function mount(mod, config) {
  const tools = new Map()
  const ctx = {
    effect: (fn) => fn(),
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
  }
  mod.apply(ctx, config)
  return tools
}

/**
 * A throwaway HTTP server on a free loopback port, for the "not the archive" cases.
 * `close` drops live connections first: the client keeps them alive, and
 * `server.close()` alone would wait for them and hang the run.
 */
async function serveWith(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(resolve)
      }),
  }
}

/** Run one tool and return `{ text, ms }`; a throw comes back as `{ error, ms }`. */
async function run(tools, name, args = {}) {
  const started = Date.now()
  const definition = tools.get(name)
  if (!definition) return { error: `no tool named ${name}`, ms: 0 }
  try {
    const value = await definition.execute(args)
    const text = definition.output.render(args, value).map((block) => block.text ?? '').join('\n')
    return { text, ms: Date.now() - started }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), ms: Date.now() - started }
  }
}

const firstLine = (text) => (text ?? '').split('\n')[0]

async function main() {
  const mod = await import('./index.js')

  check(
    'plugin exports the Host plugin shape',
    typeof mod.apply === 'function' && mod.name === 'travel-archive' && Array.isArray(mod.inject) && mod.inject.includes('tools'),
    `apply/name/inject = ${typeof mod.apply}/${mod.name}/${JSON.stringify(mod.inject)}`,
  )

  let tools = await mount(mod, {})
  const expected = ['archive_jobs', 'archive_photo', 'archive_search', 'archive_status', 'archive_trip']
  check('registers exactly the five tools', [...tools.keys()].sort().join(',') === expected.join(','), [...tools.keys()].join(', '))
  const shaped = [...tools.values()].every(
    (d) => d.parameters?.type === 'object' && typeof d.output?.render === 'function' && typeof d.execute === 'function',
  )
  check('every definition declares parameters, output.render and execute', shaped)

  const status = await run(tools, 'archive_status')
  check(
    'archive_status answers the live server',
    Boolean(status.text && status.text.includes('server online') && /photos [\d,]/.test(status.text)),
    `${status.ms} ms · ${firstLine(status.text)}`,
  )

  const search = await run(tools, 'archive_search', { q: 'Dalian', limit: 5 })
  check(
    'archive_search finds the Dalian trip photos',
    Boolean(search.text && /hit\(s\)/.test(search.text) && /·\s*(p\d+|[A-Za-z0-9]+!\w+)\s*$/m.test(search.text)),
    `${search.ms} ms · ${firstLine(search.text)}`,
  )

  const listed = await run(tools, 'archive_trip', {})
  const tripId = /id=(\S+)/.exec(listed.text ?? '')?.[1]
  const trip = await run(tools, 'archive_trip', { id: tripId, days: 2 })
  check(
    'archive_trip reads one section by id',
    Boolean(tripId && trip.text && trip.text.includes(tripId)),
    `id=${tripId} · ${trip.ms} ms`,
  )

  // A month section covers the same day, and it is not what date= is asking for.
  const byDate = await run(tools, 'archive_trip', { date: '2017-07-18', days: 1 })
  check(
    'archive_trip date= picks the trip, not the month around it',
    Boolean(byDate.text && /·\s*trip\s*·/.test(byDate.text) && byDate.text.includes('from 2017-07-18')),
    firstLine(byDate.text) + ` · ${byDate.ms} ms`,
  )

  // --- paging: one day, and a big result in pages --------------------------
  // Why these exist: an agent asked for one day of a long trip got the whole trip
  // clipped at 4000 chars, and could not page the result — it guessed words
  // instead of walking the days.
  const dayView = await run(tools, 'archive_trip', { day: '2026-08-31' })
  const stopLines = (dayView.text ?? '').split('\n').filter((line) => line.startsWith('   · '))
  check(
    'archive_trip day= prints that one day in full',
    Boolean(dayView.text?.includes('Day 2026-08-31') && stopLines.length > 6),
    `${stopLines.length} stop(s) · ${dayView.ms} ms`,
  )

  const dayConflict = await run(tools, 'archive_trip', { day: '2026-08-31', offset: 2 })
  check(
    'day= refuses offset=/days= instead of ignoring one of them',
    /do not apply/.test(dayConflict.error ?? ''),
    firstLine(dayConflict.error),
  )

  const brief = await run(tools, 'archive_search', { q: 'Wien', from: '2026-08-31', to: '2026-08-31', brief: true, limit: 10, sort: 'oldest' })
  const briefRows = (brief.text ?? '').split('\n').filter((line) => /^\d{4}-\d{2}-\d{2} · /.test(line))
  check(
    'brief rows are date · place · id, with no caption',
    briefRows.length > 0 && briefRows.every((line) => line.split(' · ').length === 3 && /·\s*(p\d+|[A-Za-z0-9]+!\w+)$/.test(line)),
    `${briefRows.length} row(s) · ${brief.ms} ms`,
  )

  const page1 = await run(tools, 'archive_search', { q: 'Wien', from: '2026-08-31', to: '2026-08-31', brief: true, limit: 5, sort: 'oldest' })
  const page2 = await run(tools, 'archive_search', { q: 'Wien', from: '2026-08-31', to: '2026-08-31', brief: true, limit: 5, sort: 'oldest', offset: 5 })
  const ids = (text) =>
    (text ?? '')
      .split('\n')
      .filter((line) => /^\d{4}-\d{2}-\d{2} · /.test(line))
      .map((line) => line.split(' · ').pop())
  const firstPage = ids(page1.text)
  const secondPage = ids(page2.text)
  check(
    'offset pages the same result without repeating a row',
    firstPage.length > 0 && secondPage.length > 0 && secondPage.every((id) => !firstPage.includes(id)),
    `${firstPage.length}+${secondPage.length} rows, ${firstPage.filter((id) => secondPage.includes(id)).length} repeated`,
  )

  const newestFirst = await run(tools, 'archive_search', { q: 'Dalian', brief: true, limit: 5 })
  const oldestFirst = await run(tools, 'archive_search', { q: 'Dalian', brief: true, limit: 5, sort: 'oldest' })
  const dateOf = (text) => (text ?? '').split('\n').find((line) => /^\d{4}-\d{2}-\d{2} · /.test(line))?.slice(0, 10)
  check(
    'sort=oldest reverses the order',
    Boolean(dateOf(newestFirst.text) && dateOf(oldestFirst.text) && dateOf(newestFirst.text) > dateOf(oldestFirst.text)),
    `newest ${dateOf(newestFirst.text)} vs oldest ${dateOf(oldestFirst.text)}`,
  )

  const photoId = /·\s*(p\d+|[A-Za-z0-9]+!\w+)\s*$/m.exec(search.text ?? '')?.[1]
  const photo = await run(tools, 'archive_photo', { id: photoId })
  check(
    'archive_photo reads one photo by id',
    Boolean(photoId && photo.text && photo.text.includes('/thumb/medium/')),
    `id=${photoId} · ${photo.ms} ms`,
  )
  check(
    'archive_photo states the pixel size and the three renditions',
    Boolean(photo.text && /Source: \d+×\d+ \((landscape|portrait|square),/.test(photo.text) && /\/thumb\/large\//.test(photo.text) && /\/thumb\/full\//.test(photo.text)),
    firstLine(photo.text?.split('\n').find((l) => l.startsWith('Source:')) ?? ''),
  )

  // The short reference: what search printed last is what photo must take back.
  const shortRef = /·\s*(p\d+)\s*$/m.exec(search.text ?? '')?.[1]
  const byAlias = shortRef ? await run(tools, 'archive_photo', { id: shortRef }) : null
  check(
    'the short reference search printed is accepted back by archive_photo',
    Boolean(byAlias?.text && byAlias.text.includes('!') && byAlias.text.includes('Source:')),
    shortRef ? `${shortRef} · ${byAlias.ms} ms` : 'no short reference in the last row',
  )

  const jobs = await run(tools, 'archive_jobs', { limit: 3 })
  check('archive_jobs reads the job table', Boolean(jobs.text && /History/.test(jobs.text)), `${jobs.ms} ms`)

  // --- translations -------------------------------------------------------
  const shard = JSON.parse(await readFile(join(DATA, 'photos', '2015-09.json'), 'utf8'))
  const translated = JSON.parse(await readFile(join(DATA, 'i18n', 'zh-Hans', 'photos', '2015-09.json'), 'utf8'))
  const captions = Object.values(shard.photos).map((p) => p.caption).filter((c) => typeof c === 'string' && c !== '')
  const keyed = captions.filter((c) => Boolean(translated.entries?.[mod.internals.textKey(c)]))
  check(
    'textKey still matches the real translation file',
    captions.length > 0 && keyed.length === captions.length,
    `${keyed.length}/${captions.length} captions keyed in 2015-09`,
  )

  const zhEntries = Object.values(translated.entries ?? {}).filter(
    (e) => typeof e?.t === 'string' && /\p{Script=Han}/u.test(e.t),
  )
  const phrase = zhEntries.length ? zhEntries[0].t.replace(/\s+/g, '').slice(0, 4) : ''
  const zhSearch = await run(tools, 'archive_search', { q: phrase, month: '2015-09', lang: 'zh-Hans', limit: 3 })
  check(
    'archive_search reads the Chinese sidecar',
    Boolean(phrase && zhSearch.text && zhSearch.text.includes(phrase) && /Translation coverage/.test(zhSearch.text)),
    `q="${phrase}" · ${zhSearch.ms} ms · ${firstLine(zhSearch.text)}`,
  )

  const badLang = await run(tools, 'archive_search', { q: 'a', month: '2015-09', lang: 'fr' })
  check('an unknown lang is refused, naming the ones that exist', /No "fr" translation/.test(badLang.error ?? ''), firstLine(badLang.error))

  const tooWide = await run(tools, 'archive_search', { q: 'a', from: '2016-01-01', to: '2020-12-01', lang: 'zh-Hans' })
  check('a lang range wider than 12 months is refused', /limited to 12 months/.test(tooWide.error ?? ''), firstLine(tooWide.error))

  // --- offline ------------------------------------------------------------
  const offlineTools = await mount(mod, { baseUrl: DEAD })
  const offlineStatus = await run(offlineTools, 'archive_status')
  check(
    'a dead server degrades to the OneDrive mirror, with a banner and the start command',
    Boolean(offlineStatus.text && /not running/.test(offlineStatus.text) && /Photo Archive app/.test(offlineStatus.text) && /npm run serve/.test(offlineStatus.text) && /local sources are not included/.test(offlineStatus.text)),
    `${offlineStatus.ms} ms · ${firstLine(offlineStatus.text)}`,
  )
  const offlineAll = await run(offlineTools, 'archive_search', { q: 'Dalian', limit: 2 })
  check(
    'offline, source=all is refused instead of reading the OneDrive mirror as if it were the combined view',
    Boolean(offlineAll.error && /cannot be composed offline/.test(offlineAll.error) && /source=onedrive/.test(offlineAll.error)),
    firstLine(offlineAll.error),
  )
  const offlineSearch = await run(offlineTools, 'archive_search', { q: 'Dalian', limit: 2, source: 'onedrive' })
  check(
    'archive_search still answers from the OneDrive mirror offline when asked for onedrive',
    Boolean(offlineSearch.text && /⚠/.test(offlineSearch.text) && /hit\(s\)/.test(offlineSearch.text)),
    `${offlineSearch.ms} ms`,
  )
  const offlineJobs = await run(offlineTools, 'archive_jobs', { limit: 2 })
  check(
    'archive_jobs reads finished jobs off disk offline',
    Boolean(offlineJobs.text?.includes('not running') || /npm run serve/.test(offlineJobs.error ?? '')),
    offlineJobs.text ? 'read data/jobs' : firstLine(offlineJobs.error),
  )

  const unreadable = await mount(mod, { baseUrl: DEAD, dataDir: 'C:/no/such/archive/data' })
  const broken = await run(unreadable, 'archive_search', { q: 'Dalian', source: 'onedrive' })
  check(
    'an unreadable mirror fails loudly, naming both probed paths',
    Boolean(broken.error && broken.error.includes('mirror:') && broken.error.includes('npm run serve')),
    firstLine(broken.error),
  )

  const noServerOnly = await run(unreadable, 'archive_jobs', { limit: 1 })
  check('a server-only route offline says which command starts it', /npm run serve/.test(noServerOnly.error ?? ''), firstLine(noServerOnly.error))

  // --- the failures that look like answers --------------------------------
  // A 200 served by something that is not the archive (an SPA shell, a proxy's
  // error page) used to walk into the offline path and be reported as "the
  // server is not running", over a mirror that may be weeks old.
  const html = await serveWith((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>not the archive</title>')
  })
  const htmlTools = await mount(mod, { baseUrl: html.baseUrl })
  const notJson = await run(htmlTools, 'archive_search', { q: 'Dalian' })
  check(
    'a 200 that is not JSON is reported as broken, not as offline',
    /not JSON/.test(notJson.error ?? '') && !/not running/.test(notJson.error ?? ''),
    firstLine(notJson.error),
  )
  await html.close()

  // A month whose translation file the server refuses must fail the search, not
  // quietly return the other months.
  const refusing = await serveWith((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    if (path.startsWith('/archive/local/view/i18n/')) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end('{"error":"denied"}')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    if (path === '/archive/local/view/index') {
      res.end(JSON.stringify({ schemaVersion: 14, generatedAt: 'x', months: [], sections: [] }))
    } else if (path === '/archive/local/view/search') {
      res.end(JSON.stringify({ schemaVersion: 2, builtAt: 'x', idPrefix: '', photos: [], days: [], trips: [] }))
    } else if (/^\/archive\/local\/view\/shard\/\d{4}-\d{2}$/.test(path)) {
      res.end(
        JSON.stringify({
          month: path.slice(-7),
          generatedAt: 'x',
          photos: {
            '2EDA5BB960073185!1': {
              id: '2EDA5BB960073185!1',
              takenAt: '2015-09-01T00:00:00.000Z',
              caption: 'projector',
              tags: [],
              width: 10,
              height: 10,
              bytes: 10,
            },
          },
        }),
      )
    } else {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"error":"no such route"}')
    }
  })
  const refusingTools = await mount(mod, { baseUrl: refusing.baseUrl })
  const refused = await run(refusingTools, 'archive_search', { q: 'projector', month: '2015-09', lang: 'zh-Hans' })
  check(
    'a language search fails when the server refuses a month, instead of reporting fewer hits',
    /HTTP 403/.test(refused.error ?? ''),
    firstLine(refused.error),
  )
  await refusing.close()
  // Each mount re-applies the plugin config; the live server is the default one.
  tools = await mount(mod, {})

  // `lang=<source>` is reading the originals: it must not go looking for an
  // `i18n/en/` that does not exist (a 404 in two tools, "0 hits" in the third).
  const sourceLang = await run(tools, 'archive_search', { q: 'Dalian', lang: 'en', limit: 3 })
  check(
    'lang=<source> behaves exactly like no lang',
    Boolean(sourceLang.text && /hit\(s\)/.test(sourceLang.text) && !/lang en/.test(sourceLang.text)),
    firstLine(sourceLang.text),
  )
  const sourceTrip = await run(tools, 'archive_trip', { day: '2026-08-31', lang: 'en' })
  check(
    'lang=<source> on a trip answers instead of 404ing',
    Boolean(sourceTrip.text?.includes('Day 2026-08-31')),
    firstLine(sourceTrip.text) || firstLine(sourceTrip.error),
  )

  // A photo with no GPS must not print an empty GPS field.
  const shardPhotos = Object.entries(JSON.parse(await readFile(join(DATA, 'photos', '2015-09.json'), 'utf8')).photos)
  const noGps = shardPhotos.find(([, photo]) => !photo.gps)
  const noGpsPhoto = noGps ? await run(tools, 'archive_photo', { id: noGps[0], month: '2015-09' }) : null
  check(
    'a photo without GPS omits the field',
    Boolean(noGps && noGpsPhoto.text && !/GPS:\s*,/.test(noGpsPhoto.text)),
    noGps ? `${noGps[0]} · ${noGpsPhoto.ms} ms` : 'no photo without gps in 2015-09',
  )

  // An answer clipped at 4000 characters must not cut mid-line: the model reading
  // it cannot tell a half-written stop from a short one.
  const wide = await run(tools, 'archive_search', { q: 'the', limit: 30 })
  const clip = /… truncated at (\d+) of (\d+) characters/.exec(wide.text ?? '')
  check(
    'a clipped answer ends on a line boundary and says how much it showed',
    Boolean(clip && Number(clip[1]) < 4000 && Number(clip[2]) > Number(clip[1]) && (wide.text ?? '').length <= 4000),
    clip ? `${clip[1]} of ${clip[2]} characters shown` : 'not clipped — the call no longer overflows',
  )

  // A suffix may itself look like an alias. `p123` has to mean the photo whose
  // suffix is literally `p123` when one exists, and only fall back to `123`.
  const demo = await mkdtemp(join(tmpdir(), 'archive-smoke-'))
  try {
    await mkdir(join(demo, 'photos'), { recursive: true })
    const at = '2020-01-01T00:00:00.000Z'
    await writeFile(
      join(demo, 'search.json'),
      JSON.stringify({
        schemaVersion: 2,
        builtAt: at,
        idPrefix: 'DEMO!',
        photos: [
          ['123', '2020-01-01', 'plain photo', ''],
          ['p123', '2020-01-01', 'letter photo', ''],
        ],
        days: [],
        trips: [],
      }),
    )
    await writeFile(
      join(demo, 'index.json'),
      JSON.stringify({
        schemaVersion: 14,
        generatedAt: at,
        months: [{ month: '2020-01', label: 'January 2020', photoCount: 2, representativeCount: 2, analyzedCount: 2 }],
        sections: [],
      }),
    )
    await writeFile(
      join(demo, 'photos', '2020-01.json'),
      JSON.stringify({
        month: '2020-01',
        generatedAt: at,
        photos: {
          'DEMO!123': { id: 'DEMO!123', takenAt: at, caption: 'plain photo', width: 100, height: 100 },
          'DEMO!p123': { id: 'DEMO!p123', takenAt: at, caption: 'letter photo', width: 100, height: 100 },
        },
      }),
    )
    const shadow = await mount(mod, { baseUrl: DEAD, dataDir: demo, cacheTtlMs: 0 })
    const letter = await run(shadow, 'archive_photo', { id: 'p123', source: 'onedrive' })
    const plain = await run(shadow, 'archive_photo', { id: '123', source: 'onedrive' })
    check(
      'the reference is looked up as given before it is read as an alias',
      Boolean(letter.text?.includes('letter photo') && plain.text?.includes('plain photo')),
      `p123 → ${firstLine(letter.text ?? letter.error)}`,
    )
  } finally {
    await rm(demo, { recursive: true, force: true })
  }

  // A photo the archive withholds must not come back through the back door.
  // `search.json` leaves these out by design (searchIndex.ts), but `lang=` reads
  // the month shards, which still hold them because the app's timeline is for the
  // owner. Their file names carry an app name and a timestamp, and their rendition
  // URLs download the picture: neither belongs in an answer to a remote reader.
  const held = await mkdtemp(join(tmpdir(), 'archive-held-'))
  try {
    await mkdir(join(held, 'photos'), { recursive: true })
    await mkdir(join(held, 'i18n', 'zh-Hans', 'photos'), { recursive: true })
    const at = '2020-02-02T10:00:00.000Z'
    const { textKey } = mod.internals
    await writeFile(
      join(held, 'search.json'),
      JSON.stringify({
        schemaVersion: 2,
        builtAt: at,
        idPrefix: 'DEMO!',
        photos: [['2', '2020-02-02', 'an ordinary photo', '']],
        days: [],
        trips: [],
      }),
    )
    await writeFile(
      join(held, 'index.json'),
      JSON.stringify({
        schemaVersion: 14,
        generatedAt: at,
        months: [{ month: '2020-02', label: 'February 2020', photoCount: 4, representativeCount: 4, analyzedCount: 4 }],
        sections: [],
      }),
    )
    await writeFile(
      join(held, 'photos', '2020-02.json'),
      JSON.stringify({
        month: '2020-02',
        generatedAt: at,
        photos: {
          'DEMO!2': { id: 'DEMO!2', takenAt: at, caption: 'an ordinary photo', width: 100, height: 100 },
          'DEMO!s1': {
            id: 'DEMO!s1',
            takenAt: at,
            caption: 'wechat screenshot text',
            fileName: 'Screenshot_2020-02-02-10-00-00-000_com.tencent.mm.jpg',
            width: 1200,
            height: 2670,
            screenshot: { sourceApp: 'com.tencent.mm', analyzable: false },
          },
          'DEMO!3': { id: 'DEMO!3', takenAt: at, caption: 'a flagged photo', width: 100, height: 100, sensitive: { kinds: ['card'], samples: [], notices: [], flaggedAt: at, dismissed: false } },
          'DEMO!4': { id: 'DEMO!4', takenAt: at, caption: 'a dismissed photo', width: 100, height: 100, sensitive: { kinds: ['card'], samples: [], notices: [], flaggedAt: at, dismissed: true } },
        },
      }),
    )
    await writeFile(
      join(held, 'i18n', 'zh-Hans', 'index.json'),
      JSON.stringify({
        lang: 'zh-Hans',
        sourceLang: 'en',
        generatedAt: at,
        entries: {
          [textKey('an ordinary photo')]: { t: '一张普通的照片', via: 'mt' },
          [textKey('wechat screenshot text')]: { t: '微信截图文字', via: 'mt' },
        },
      }),
    )
    await writeFile(
      join(held, 'i18n', 'zh-Hans', 'photos', '2020-02.json'),
      JSON.stringify({
        lang: 'zh-Hans',
        sourceLang: 'en',
        generatedAt: at,
        entries: {
          [textKey('an ordinary photo')]: { t: '一张普通的照片', via: 'mt' },
          [textKey('wechat screenshot text')]: { t: '微信截图文字', via: 'mt' },
        },
      }),
    )
    const heldTools = await mount(mod, { baseUrl: DEAD, dataDir: held, cacheTtlMs: 0 })

    const leaky = await run(heldTools, 'archive_search', { q: 'wechat', month: '2020-02', lang: 'zh-Hans', source: 'onedrive' })
    check(
      'a language search never lists a withheld screenshot',
      Boolean(leaky.text && !leaky.text.includes('s1') && !leaky.text.includes('微信截图文字')),
      firstLine(leaky.text ?? leaky.error),
    )
    check(
      'it says how many photos it kept out',
      /2 kept out \(withheld screenshot or sensitive\)/.test(leaky.text ?? ''),
      firstLine(leaky.text ?? leaky.error),
    )

    const still = await run(heldTools, 'archive_search', { q: 'ordinary', month: '2020-02', lang: 'zh-Hans', source: 'onedrive' })
    check(
      'an ordinary photo still comes back through the language path',
      Boolean(still.text?.includes('一张普通的照片')),
      firstLine(still.text ?? still.error),
    )

    const heldPhoto = await run(heldTools, 'archive_photo', { id: 's1', month: '2020-02', source: 'onedrive' })
    check(
      'a withheld photo is refused, naming only the reference',
      Boolean(heldPhoto.text && /withheld screenshot/.test(heldPhoto.text) && !/Screenshot_2020/.test(heldPhoto.text) && !/\/thumb\//.test(heldPhoto.text) && !/1200×/.test(heldPhoto.text)),
      firstLine(heldPhoto.text ?? heldPhoto.error),
    )
    const allowed = await run(heldTools, 'archive_photo', { id: 's1', month: '2020-02', allowWithheld: true, source: 'onedrive' })
    check(
      'allowWithheld=true reads it, out loud',
      Boolean(allowed.text && /Screenshot_2020/.test(allowed.text) && /allowWithheld=true/.test(allowed.text) && /\/thumb\//.test(allowed.text)),
      firstLine(allowed.text ?? allowed.error),
    )
    const sensitive = await run(heldTools, 'archive_photo', { id: '3', month: '2020-02', source: 'onedrive' })
    const dismissed = await run(heldTools, 'archive_photo', { id: '4', month: '2020-02', source: 'onedrive' })
    check(
      'a sensitive photo is withheld, a dismissed one is not',
      Boolean(/withheld screenshot/.test(sensitive.text ?? '') && /a dismissed photo/.test(dismissed.text ?? '')),
      `3 → ${firstLine(sensitive.text ?? sensitive.error)}`,
    )
  } finally {
    await rm(held, { recursive: true, force: true })
  }

  // A server that accepts the connection and never answers is the expensive case:
  // every route waits for the timeout, and `archive_status` reads two routes.
  const hang = await serveWith(() => {})
  const hangTools = await mount(mod, { baseUrl: hang.baseUrl, timeoutMs: 400 })
  const firstHang = await run(hangTools, 'archive_status')
  const secondHang = await run(hangTools, 'archive_status')
  check(
    'a half-dead server is not re-timed on every call',
    Boolean(firstHang.text && firstHang.text.includes('not running') && secondHang.ms < firstHang.ms),
    `first ${firstHang.ms} ms, then ${secondHang.ms} ms`,
  )
  await hang.close()

  // --- multi-source migration (2026-12-21) ---------------------------------
  {
    const cfg = mod.internals.resolveConfig({})
    const installed = process.env.APPDATA ? join(process.env.APPDATA, 'Photo Archive', 'data') : null
    const expected = installed && existsSync(installed) ? installed : mod.internals.DEFAULT_DATA_DIR
    check(
      'the default dataDir is the installed app home when it exists',
      cfg.dataDir === expected,
      cfg.dataDir,
    )
  }

  {
    tools = await mount(mod, {})
    const statusAll = await run(tools, 'archive_status', {})
    check(
      'archive_status defaults to the all view (OneDrive + local sources)',
      Boolean(statusAll.text && /view all \(OneDrive \+ local sources\)/.test(statusAll.text)),
      firstLine(statusAll.text ?? statusAll.error),
    )
    const statusOd = await run(tools, 'archive_status', { source: 'onedrive' })
    check(
      'archive_status source=onedrive shows the OneDrive-only view',
      Boolean(statusOd.text && /view onedrive only/.test(statusOd.text) && !/view all/.test(statusOd.text)),
      firstLine(statusOd.text ?? statusOd.error),
    )
    const badSource = await run(tools, 'archive_search', { q: 'x', source: 'bogus' })
    check('an unknown source shape is a usage error', /source must be/.test(badSource.error ?? ''), firstLine(badSource.error))
    const unknownLocal = await run(tools, 'archive_status', { source: 'local:local-doesnotexist' })
    check('an unknown local source names the registered ones', /Unknown local source/.test(unknownLocal.error ?? ''), firstLine(unknownLocal.error))

    const base = mod.internals.resolveConfig({}).baseUrl
    const rAll = await fetch(`${base}/archive/local/view/index?source=all`)
    const jAll = await rAll.json().catch(() => null)
    const rOd = await fetch(`${base}/archive/local/view/index?source=onedrive`)
    const jOd = await rOd.json().catch(() => null)
    check(
      'the composite index answers for both source=all and source=onedrive',
      Boolean(rAll.ok && Array.isArray(jAll?.sections) && rOd.ok && Array.isArray(jOd?.sections)),
      `all ${rAll.status} / onedrive ${rOd.status}`,
    )

    const reg = await (await fetch(`${base}/sources/local`)).json().catch(() => null)
    const sources = Array.isArray(reg?.sources) ? reg.sources : []
    if (sources.length === 0) {
      check('no local sources registered: archive_status says so', /local sources: none registered/.test(statusAll.text ?? ''), '')
    } else {
      const first = sources[0]
      const sourceId = first.sourceId
      const relativeDir = String(first.relativeDir ?? '')
      const lastMountPath = String(first.lastMountPath ?? '')
      check(
        'archive_status lists the registered local source without machine paths',
        Boolean(
          statusAll.text?.includes(first.label) &&
            statusAll.text.includes(`local:${sourceId}`) &&
            (!relativeDir || !statusAll.text.includes(relativeDir)) &&
            (!lastMountPath || !statusAll.text.includes(lastMountPath)),
        ),
        `${first.label} (local:${sourceId})`,
      )

      const localSearchIndex = await (
        await fetch(`${base}/archive/local/view/search?source=local:${encodeURIComponent(sourceId)}`)
      ).json()
      const rows = Array.isArray(localSearchIndex?.photos) ? localSearchIndex.photos : []
      const blob = String(rows[0]?.[2] ?? '')
      const word = (blob.match(/[A-Za-z]{5,}/g) ?? []).sort((a, b) => b.length - a.length)[0] ?? 'the'
      const localSource = `local:${sourceId}`
      const localSearch = await run(tools, 'archive_search', { q: word, source: localSource, limit: 5 })
      const localRows = (localSearch.text ?? '').split('\n').filter((line) => /^\d{4}-\d{2}-\d{2} · /.test(line))
      const localId = localRows.map((line) => line.split(' · ').pop()).find((x) => x.startsWith('local:'))
      check(
        'a local:<sourceId> search returns local ids verbatim',
        Boolean(localSearch.text && /source local:/.test(localSearch.text) && localId),
        localId ? localId.slice(0, 72) + '…' : firstLine(localSearch.text ?? localSearch.error),
      )
      const localMonth = (localRows[0] ?? '').slice(0, 7)
      const allSearch = await run(tools, 'archive_search', { q: word, month: localMonth || undefined, limit: 30 })
      check(
        'the default all view includes local photos',
        Boolean(allSearch.text?.includes(`local:${sourceId}:`)),
        firstLine(allSearch.text ?? allSearch.error),
      )
      const localPhoto = localId ? await run(tools, 'archive_photo', { id: localId, source: localSource }) : null
      check(
        'a local photo is read by its full id and its URL is percent-encoded as a whole',
        Boolean(
          localPhoto?.text &&
            localPhoto.text.includes(`source local:${sourceId}`) &&
            localPhoto.text.includes(`/thumb/full/local%3A${sourceId}%3A`) &&
            localPhoto.text.includes('%2F'),
        ),
        localId ? `${localPhoto?.ms} ms` : 'no local id to read',
      )
    }
    check(
      'a local id is never shortened to a pNNNN alias',
      mod.internals.aliasOf('local:src:2008/a!123') === 'local:src:2008/a!123' &&
        mod.internals.photoCandidates('local:src:2008/a!123', { idPrefix: '', photos: [] })[0] === 'local:src:2008/a!123',
      '',
    )
  }

  {
    // ?w= is live: a bad width is a 400, a good one reports what it delivered.
    const base = mod.internals.resolveConfig({}).baseUrl
    const id = '2EDA5BB960073185!2615'
    const bad = await fetch(`${base}/thumb/full/${encodeURIComponent(id)}?w=abc`)
    const badBody = await bad.json().catch(() => ({}))
    check(
      '?w= with a non-number is a 400 naming the range',
      bad.status === 400 && typeof badBody.error === 'string' && typeof badBody.accepted === 'string',
      `HTTP ${bad.status}`,
    )
    const good = await fetch(`${base}/thumb/full/${encodeURIComponent(id)}?w=1920`)
    check(
      '?w=1920 answers 200 and reports the delivered width',
      good.status === 200 && good.headers.get('x-image-width') === '1920',
      `HTTP ${good.status} · X-Image-Width ${good.headers.get('x-image-width')}`,
    )
  }

  // Offline, a local source is read from its own mirror (local/sources/<id>/…).
  {
    const localMirror = await mkdtemp(join(tmpdir(), 'archive-local-'))
    try {
      const srcId = 'SRC00001'
      const id = `local:${srcId}:dir/photo!123`
      const at = '2020-03-05T10:00:00.000Z'
      await mkdir(join(localMirror, 'local', 'sources', srcId, 'photos'), { recursive: true })
      await writeFile(
        join(localMirror, 'local', 'sources', srcId, 'index.json'),
        JSON.stringify({
          schemaVersion: 14,
          generatedAt: at,
          months: [{ month: '2020-03', label: 'March 2020', photoCount: 1, representativeCount: 1, analyzedCount: 1, coverPhotoId: null }],
          sections: [],
        }),
      )
      await writeFile(
        join(localMirror, 'local', 'sources', srcId, 'search.json'),
        JSON.stringify({
          schemaVersion: 2,
          builtAt: at,
          idPrefix: '',
          photos: [[id, '2020-03-05', 'a zebra crossing on a wet street', 'zebra']],
          days: [],
          trips: [],
        }),
      )
      await writeFile(
        join(localMirror, 'local', 'sources', srcId, 'photos', '2020-03.json'),
        JSON.stringify({
          month: '2020-03',
          generatedAt: at,
          photos: {
            [id]: {
              id,
              fileName: 'photo!123',
              oneDrivePath: '',
              source: { kind: 'local', sourceId: srcId, relativePath: 'dir/photo!123' },
              month: '2020-03',
              takenAt: at,
              width: 100,
              height: 80,
              bytes: 1000,
              caption: 'a zebra crossing on a wet street',
              tags: ['zebra'],
            },
          },
        }),
      )
      const localTools = await mount(mod, { baseUrl: DEAD, dataDir: localMirror, cacheTtlMs: 0 })
      const found = await run(localTools, 'archive_search', { q: 'zebra', source: `local:${srcId}` })
      check(
        'offline, a local source reads its own mirror',
        Boolean(found.text?.includes(id) && /⚠/.test(found.text)),
        firstLine(found.text ?? found.error),
      )
      const pic = await run(localTools, 'archive_photo', { id, source: `local:${srcId}` })
      check(
        'offline, a local id is used verbatim and percent-encoded in URLs',
        Boolean(
          pic.text &&
            pic.text.includes(`source local:${srcId}`) &&
            pic.text.includes(`/thumb/full/local%3A${srcId}%3A`) &&
            pic.text.includes('photo!123'),
        ),
        firstLine(pic.text ?? pic.error),
      )
    } finally {
      await rm(localMirror, { recursive: true, force: true })
    }
  }

  // A composite local trip reads its own sourceGroup, and the composite
  // translation wrapper (onedrive + locals) is merged with prefixed tripOwner.
  {
    const { textKey } = mod.internals
    const fake = await serveWith((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      res.writeHead(200, { 'content-type': 'application/json' })
      if (url.pathname === '/archive/local/view/i18n/zh-Hans/index') {
        res.end(
          JSON.stringify({
            onedrive: {
              lang: 'zh-Hans',
              sourceLang: 'en',
              generatedAt: 'x',
              entries: { [textKey('cloud text')]: { t: '云端', via: 'mt' } },
            },
            locals: {
              SRC00001: {
                lang: 'zh-Hans',
                sourceLang: 'en',
                generatedAt: 'x',
                entries: { [textKey('local text')]: { t: '本地', via: 'mt' } },
                tripOwner: { 'trip-x': { name: '本地行程' } },
              },
            },
          }),
        )
      } else if (url.pathname === '/archive/local/view/index') {
        res.end(
          JSON.stringify({
            schemaVersion: 14,
            generatedAt: 'x',
            months: [],
            sections: [
              {
                id: 'local:SRC00001:trip-x',
                kind: 'trip',
                name: 'Local trip',
                startDate: '2020-03-05',
                endDate: '2020-03-05',
                narrative: null,
                places: [],
                narrativeGeneratedAt: null,
                days: [
                  {
                    date: '2020-03-05',
                    place: 'X',
                    summary: 'cloud text',
                    photoIds: ['local:SRC00001:a.jpg'],
                    segments: [],
                    summarizedPhotoIds: [],
                    sourceGroups: [
                      { kind: 'onedrive', sectionId: 'trip-x', sectionKind: 'trip', sectionName: 'T', place: 'X', summary: 'cloud text', note: null, edits: null, segments: [], photoIds: [] },
                      { kind: 'local', sourceId: 'SRC00001', sectionId: 'local:SRC00001:trip-x', sectionKind: 'trip', sectionName: 'T', place: 'X', summary: 'local text', note: null, edits: null, segments: [], photoIds: ['local:SRC00001:a.jpg'] },
                    ],
                  },
                ],
              },
            ],
          }),
        )
      } else {
        res.end('{}')
      }
    })
    const fakeTools = await mount(mod, { baseUrl: fake.baseUrl, cacheTtlMs: 0 })
    const t = await run(fakeTools, 'archive_trip', { id: 'local:SRC00001:trip-x', lang: 'zh-Hans', source: 'all' })
    check(
      'a composite local trip reads its own sourceGroup and merged translation wrapper',
      Boolean(t.text && t.text.includes('本地行程') && t.text.includes('本地') && !t.text.includes('云端')),
      firstLine(t.text ?? t.error),
    )
    await fake.close()
  }

  // --- read-only guarantee ------------------------------------------------
  const source = await readFile(join(HERE, 'index.js'), 'utf8')
  const writes = /\bmethod\s*:\s*['"](POST|PUT|PATCH|DELETE)['"]|fetch\([^)]*['"]\/(jobs\/(scan|analyze|organize|trip|translate|screens|collect|analyze\/auto\/stop)|jobs\/[\w-]+\/cancel)/.exec(source)
  check('the source contains no write request', writes === null, writes ? writes[0] : 'no POST/PUT/PATCH/DELETE, no job start')

  const failed = checks.filter((c) => !c.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length) {
    console.log(`failed: ${failed.map((c) => c.name).join('; ')}`)
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error('smoke crashed:', error)
  process.exitCode = 1
})
