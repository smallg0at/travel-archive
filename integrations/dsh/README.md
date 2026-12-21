# travel-archive for DeepSeek Harness

Five **read-only** tools that let an agent read this photo archive: search it,
open a trip's story, look at one photo, and see what the pipeline is doing.

```
archive_status   is it healthy, how much is in it, what is the pipeline doing
archive_search   captions, tags, places and dates → photo ids (English or Chinese)
archive_trip     one trip: name, dates, places, narrative, day by day
archive_photo    one photo: date, place, caption, tags, thumbnail URL
archive_jobs     running job + recent history (read only — never starts one)
```

## Seeing the whole thing, not a slice

Every answer stops at 4000 characters, so "show me everything" has to be walked
rather than dumped. Three arguments do that, and they came from watching four
agents fail to answer questions the archive could have answered:

```
archive_trip day=2026-08-31     that one day, in full — every stop, not the first six
archive_trip offset=3 days=2    page through a long trip
archive_search offset=40        the next page of the same result
archive_search sort=oldest      walk a day forwards instead of backwards
archive_search brief=true       date · place · id only, forty rows at a time
```

The failures they replaced: `archive_trip(date=…)` used to start the day list at
day one whenever the requested date was outside the section or the section was a
month, so "what did I do on 31 August" answered about 16 August and then got
clipped; and a single day of 359 photos could only be seen ten at a time with no
way to ask for the rest, so agents guessed keywords instead of enumerating. Word
guessing has a characteristic failure: it looks like an empty archive.

It is a DeepSeek Harness *bundle*: a `cordis.patch.yml` that mounts one Host
plugin row, plus plain-JS code. No build step, no dependencies, no
`@deepseek-ai/*` import — a profile plugin resolves from its own directory
outward, lands inside `app.asar`, and cannot resolve those, so this file imports
`node:` built-ins only.

## Sources: OneDrive and local archives

The archive now has more than one source: the OneDrive library plus any registered
local sources (a USB drive or folder mirrored under the app's data directory).
Every tool that reads archive data — `archive_status`, `archive_search`,
`archive_trip`, `archive_photo` — takes an optional `source`:

```
source: "all"             OneDrive + every registered local source (the default)
source: "onedrive"        OneDrive only — the old behaviour
source: "local:<id>"      one registered local source
```

`archive_status` lists the registered sources (label, id, last scan, whether a
mirror is configured) and never prints a machine path. The view is read through
the server's unified routes (`/archive/local/view/…?source=…`); the server composes
`all` in memory and never writes it to disk. A local photo's id is
`local:<sourceId>:<relative path>` and is passed verbatim — it is never shortened
to `pNNNN` (only Graph ids with a `!<digits>` suffix get that) and never rewritten
by the alias fallback. A composite index keeps each source's day text in
`DayRecord.sourceGroups`; `archive_trip` reads the group belonging to the trip's
own source, so a local trip never shows OneDrive's summary.

## Why it talks HTTP instead of reading the archive

`docs/invariants.md`: **the server is the only writer**. A plugin that opened
`index.json` itself would be a second reader that silently disagrees with it, and
the screenshot descriptions — deliberately never on disk, never in `search.json`
— only exist behind that server. So every tool is a GET against
`http://127.0.0.1:18419` (loopback, no auth of its own), exactly like the app.

The one thing that is *not* a GET is nothing: no tool starts a job. `analyze`
spends money, so starting it stays the owner's decision, in the app or a terminal.

## When the server is not running

The mirror is the installed app's data directory (`%APPDATA%\Photo Archive\data`);
a machine with no installed app falls back to the checkout's `pipeline/data` (the
dev server's home). `dataDir` in `cordis.patch.yml` overrides either. Offline:

- `source: "onedrive"` reads the OneDrive mirror (`index.json`, `photos/…`).
- `source: "local:<id>"` reads that source's own mirror
  (`local/sources/<id>/index.json`, `search.json`, `photos/…`, `i18n/…`).
- `source: "all"` has **no file**: it is composed in the server's memory. Offline
  the tools say so and tell you to pass `source=onedrive` or `source=local:<id>`;
  they never present the OneDrive mirror as the combined view. (`archive_status`
  falls back to a clearly labelled OneDrive-mirror summary when the server is down.)

Answers from a mirror carry a first line saying so:

```
⚠ The server is not running (http://127.0.0.1:18419), so this comes from the
mirror at …\Photo Archive\data and may lag OneDrive. start it: open the Photo
Archive app (its local server listens on 18419); a dev server only: npm run build
-w pipeline && npm run serve -w pipeline (that one reads the repo's pipeline/data,
not the installed app's home)
```

A partial composite answer is marked by the server in response headers
(`X-OneDrive-Archive-State: unavailable`, `X-Local-Archive-State: unavailable`)
and the plugin turns either into a `⚠` line at the top of the answer — a 200 that
lost a source is not an "all is well".

What the mirror cannot answer, it says instead of guessing: `/health` and the
live job table are the server's memory (`archive_jobs` reads finished jobs off
`data/jobs/*.json` and labels them). If the mirror is unreadable too, the tool
**fails loudly** — naming the URL it tried, the file it tried, the reason, and
the command — rather than returning an empty list that an agent would report as
"there is nothing there".

## Reading it in Chinese

Pass `lang: "zh-Hans"` to `archive_search`, `archive_trip` or `archive_photo`.
Without `lang` nothing extra is read: the English originals are the archive's own
text.

Three traps are handled here, and each one was measured rather than assumed:

- **`search.json` lowercases its captions at build time.** A translation key
  computed from them matches *nothing* (measured: 0/1268 for 2024-11, against 4/4
  from the month shard). So a `lang` search reads `photos/<month>.json` — original
  capitalisation — plus `i18n/<lang>/photos/<month>.json`, which is why it
  requires `month=` or a range of at most 12 months instead of quietly falling
  back to English.
- **Translation keys are `textKey()`**, a cyrb53 variant in
  `shared/src/types.ts`. It is copied verbatim in `index.js` (importing it would
  need the repo's TypeScript built), and `smoke.mjs` checks the copy against the
  real translation file — a drifted copy fails the run instead of turning every
  translation into "missing".
- **`index.languages` is optional and often absent**, even when `i18n/zh-Hans/`
  is full. Available languages are therefore the union of that field and the
  directories on disk — the OneDrive mirror's `i18n/` plus each local source's
  `local/sources/<id>/i18n/` — so an archive can be read in Chinese without its
  index saying so.
- **The composite translation response has a wrapper shape**: for `all` and
  `onedrive`, `/archive/local/view/i18n/…?source=…` returns
  `{ onedrive: TranslationFile | null, locals: { [sourceId]: TranslationFile } }`;
  only `source=local:<id>` returns a single `TranslationFile`. The plugin merges
  the entries (OneDrive first) and prefixes a local source's `tripOwner` keys with
  `local:<sourceId>:` so they match the composite index's trip ids.

Owner edits win over machine translations (`owner`/`tripOwner` in the index
sidecar), then the translation, then the original — a missing translation
degrades to English, never to nothing. Each translated answer reports its
coverage, so "2 hits" is never mistaken for "the archive says this twice".

## Choosing a photo without opening all of them

`archive_search brief=true` enumerates a day as `date · place · reference`, up
to 40 rows per call, and `offset=` walks the rest. The reference is a short id
(`p2615` for `2EDA5BB960073185!2615`): derived from the id rather than assigned,
so it is stable between calls and across languages. `archive_photo` takes it
back, along with the bare suffix or the full id. The reference is looked up as
given first and only then read as an alias, so a photo whose suffix literally
starts with `p` is not shadowed by the number after it. Ids whose suffix is not a
number (screen captures) are printed in full instead of getting a misleading
alias.

`archive_photo` answers the first question first — `Source: 4096×3072
(landscape, 1.33:1) · 5.5 MB original` — because the record already carries
`width`, `height` and `bytes`; nothing is downloaded to find out. Then the three
rendition URLs and the photo's source (`source onedrive` or
`source local:<sourceId>`).

Local ids (`local:<sourceId>:<path>`) are printed and accepted in full, and the
rendition URLs encode the whole id with `encodeURIComponent`, so the `:` and `/`
in it become `%3A` and `%2F`. `archive_photo` resolves the month of a local id
from the composite search rows just like a Graph id.

Renditions: `small` is a `404`, `Range` requests are ignored, and OneDrive
renditions are built on demand, so the first fetch of a large photo can be slow
and a burst of them answers `503`. `?w=<width>` **is live** on all three URLs:

- the width is rounded **up** to a rung of
  `160, 240, 320, 480, 640, 800, 960, 1280, 1920, 2560, 3200, 4096`; an invalid
  value is a `400` with `error` and `accepted`, never a silent fallback;
- a source is never enlarged past its own width (a 1920 request on an 800px
  `large` answers 800), and `X-Image-Width` reports the width actually delivered;
- `?w=` resizes the rendition named in the path: `medium`/`large` stop at their
  own width, so use `full?w=1920` for a 1920px copy of the original;
- a local photo's renditions are read from the source on demand: a missing drive
  answers `409 {"error":"local-source-offline", …}` (not "no such photo"), a
  local video has no `full` still (`404`, use the video route), and local
  thumbnails are `Cache-Control: no-store`.

## What it will not hand over

`search.json` leaves withheld photos out by design — `searchIndex.ts:72` drops
anything `!mayBeAnalyzed(photo) || withheldFromSummaries(photo)`, which is how
screenshots of apps that are not on the description allowlist, and photos flagged
sensitive, stay out of every summary. The month **shards** still contain them,
because the owner's own timeline shows the owner their screenshots. `lang=` reads
the shards, so before this was fixed it was a way around that gate:

```
archive_search q=2026-11-18 month=2026-11 lang=zh-Hans brief=true   # before the fix
→ 7 rows, every id !s…, place —
  · 2EDA5BB960073185!sec89a18847bf4e00a57c3423a50eaa50
archive_photo id=<that> month=2026-11
→ File: Screenshot_2026-11-18-23-32-02-261_com.tencent.mm.jpg   ← app name + time
  Source: 1200×2670 · 0.6 MB, and three URLs that download the picture
```

Nothing about those photos is secret to the owner; all of it is a leak to a model
on the other end of a connection. Both tools now apply the same two predicates
(`pipeline/src/screenshots.ts:85`, `pipeline/src/sensitive.ts:227`), copied into
`withheld()`:

- a `lang=` search skips them, and the header says how many it skipped —
  measured on the real archive, the query above went from **7 rows to 0**, with
  `· 83 kept out (withheld screenshot or sensitive)` out of 178 photos scanned.
- `archive_photo` on such an id answers one line — `…!sec89a… · withheld
  screenshot` — with **no caption, file name, size or rendition URL**, before any
  of that is computed. The owner can read one by naming it and passing
  `allowWithheld: true`, and then the answer says so in its first line.

The reader's own app is unaffected: this is a rule about what leaves the machine,
not about what the archive holds. The durable fix belongs in the pipeline — a
shard response that redacts these records would protect every reader, not just
this one — and it is not in scope here.

## What it refuses to answer quietly

Failures that look like answers, each found by breaking the server on purpose and
then fixed here:

| Situation | What happens now |
| --- | --- |
| Something answers `200` with HTML (an SPA shell, a proxy's error page) | `answered but not JSON`, and **no** mirror fallback: the server is talking, so its answer is the problem |
| `lang` names the archive's own source language | reading the originals — no `i18n/en/` lookup, so no 404 and no "0 hits" |
| A month's translation file the server refuses (403/421/500) | the search fails; only a `404` (that month is not translated yet) costs a month |
| `i18n/<lang>/` exists but holds no file | not a language: a directory left by a half-finished run would answer every lookup with nothing |
| A server that accepts the connection and never replies | one timeout, then the mirror for ten seconds — a remembered miss, not two timeouts per call. Short on purpose: a server started while you work must be noticed |
| A composite answer lost a source (`X-OneDrive-Archive-State` / `X-Local-Archive-State: unavailable`) | a `⚠` line at the top names which side is missing; a 200 with partial data is not reported as complete |
| The server is down and `source` is the default `all` | refused with the reason (`all` lives only in the server's memory); pass `source=onedrive` or `source=local:<id>` to read a mirror |
| `source` is neither `all`, `onedrive`, nor a registered `local:<id>` | a usage error naming the registered sources (offline, the registry cannot be read and the mirror error says what it looked for) |

The read cache is bounded too (24 entries / 64 MB, evicted in use order): the
parsed `index.json` and `search.json` alone are ~17 MB, and an unbounded map is
how a plugin leaks its host.

Every answer is capped at 4000 characters, cut at the **last complete line** and
labelled with what was shown (`… truncated at 3748 of 7365 characters — narrow it
(month=, from/to, limit=, brief)`). A cut in the middle of a stop reads like a
short stop; a labelled cut reads like a list to continue with `offset=`.

## Install (the desktop profile)

The profile is `C:\Users\small\.dsh\profiles\desktop`. A bundle patch is applied
at **boot**, so this needs one restart of DeepSeek Harness at the end.

```powershell
# 1. back up the profile manifest
Copy-Item "$env:USERPROFILE\.dsh\profiles\desktop\package.json" `
          "$env:USERPROFILE\.dsh\profiles\desktop\package.json.bak-travel-archive"

# 2. link the package into the profile (no network, no pnpm install)
New-Item -ItemType Junction -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\travel-archive" `
         -Target "C:\Code\proj\integrations\dsh"
```

then in `package.json`: add `"@local/travel-archive": "link:C:/Code/proj/integrations/dsh"`
to `dependencies`, and `"@local/travel-archive"` to the `dsh.profile.bundles`
array. Restart DeepSeek Harness.

`profile/cordis.patch.yml` is *not* touched: the bundle ships its own patch, and
the profile only has to list the package.

To change settings (a different port, or a mirror that is not the installed app's
`%APPDATA%\Photo Archive\data` and not the checkout's `pipeline/data`), edit
`cordis.patch.yml` here — `baseUrl`, `dataDir`, `timeoutMs`, `cacheTtlMs`. A
config change re-runs the plugin, which clears its read cache.

### Uninstall

Delete the junction, remove the two lines from the profile `package.json`,
restore the `.bak`, restart. Nothing was written anywhere else.

## Checking it works

`smoke.mjs` mounts the plugin with a fake Host context, runs every tool against
the live server, and then against a dead port and a broken mirror. There is no
`node` on PATH here, so it runs on the Electron binary:

```powershell
$env:ELECTRON_RUN_AS_NODE=1
& 'C:\Users\small\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' `
    -e "(async()=>{await import('file:///C:/Code/proj/integrations/dsh/smoke.mjs')})()"
```

Forward slashes matter: a backslash path inside `-e` is mangled by the Windows
argument parser. Every check prints PASS or FAIL, and a failure exits 1.

After a restart, the same thing through the real tools:

```
archive_status
archive_search q=Dalian
archive_search q=博物馆 month=2024-11 lang=zh-Hans
archive_photo id=<a !s… id from a screenshot day>    # must answer "withheld screenshot"
```

## The icon

`icon.svg` is `docs/brand/app-icon.svg` copied verbatim: the project's own mark —
the Polaroid card, the coral pin, the Naze Tower — rather than a symbol invented
for the plugin. Rasterised at the sizes it is seen at, 128 and 56 read cleanly; at
32 the card's margin and the tower collapse, which is `docs/brand/README.md`'s
known rule ("at 32px and below… a pixel-grid pass is drawn separately if one is
needed"). No such pass is applied here: the plugin is decoration in a list next to
its own name, and a second set of marks would be a second thing to keep in sync
with the brand.

## Deliberately not here

Starting jobs (money), writing captions or translations back, client-side panels,
inline images (a thumbnail **URL** is returned; the reader turns it into pixels),
and decrypting the screenshot descriptions — those stay behind the reader, by
design. The project is still churning, so this stays a thin client of the HTTP
surface the app already uses: when the pipeline changes, it changes here too, and
when this plugin is wrong the smoke run says so.
