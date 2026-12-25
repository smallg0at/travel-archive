# Invariants — the things that bite

Every rule here was learned by breaking it. Read it before changing the pipeline.

**Trip definitions are local, the index is shared — never rebuild from an empty list.**
`data/trips.json` is a per-machine file; the trip sections in `index.json` are
uploaded with the archive. A machine that has never created a trip (a fresh
install, or the packaged app after development ran in a checkout) has no
`trips.json`, and rebuilding sections from it deletes every trip from the shared
index — which is exactly what happened on 2026-10-27: one new trip wiped sixteen.
`loadTripDefinitions` now recovers the definitions from the index's own trip
sections and writes them back, and a file that cannot be parsed is an error
rather than "no trips". Do not reintroduce the `catch { return [] }`.
**The server is the only writer.** Every mutation goes through
`pipeline/src/serve.ts`, which holds the archive lock (`pipeline/src/lock.ts`) for
the duration of a write. Two writers clobbering the same shard has actually
happened. If you add a way for the app to change the archive, route it through
the server or you break sync's dirty flag.

**A read-only path must read the mirror, not OneDrive.** `saveIndex` and
`saveShard` write local first and upload second, so `pipeline/data/` holds
identical bytes. Use `loadIndexForReading` / `loadShardForReading` for anything
that only reads; `loadIndex` / `loadShard` stay on Graph for write paths, where
a mirror gone stale on another machine would be merged onto and uploaded over
the newer copy. This has now been found in three separate places
(`/archive/status`, `planAnalyze`, `loadAllShards`), each time as a
multi-second wait with an instant answer sitting on disk.

**A write path may read the mirror too, when it can prove it is safe.** The rule
above is about a *stale* mirror, not about writing. `loadShardForWriting` reads
locally unless the remote's `lastModifiedDateTime` is newer than the mirror
file's own mtime — one metadata request instead of a full download, and a
genuine external write still falls back to Graph. On a whole-library pass this
is the difference between 80 downloads and 80 metadata reads. `translate`,
`renameTrip`, `deleteTrip` and `editTrip` read the index the same way
(`loadIndexForReading`). The archive lock (`lock.ts`) is what makes the
single-writer assumption hold; a second machine that only *translates* moves no
eTag and is not detectable by `checkSync`.

**Read the index back after a job that wrote it.** `runTrip` summarises missing
days through `runOrganize`, which saves the index itself; carrying on with the
copy read beforehand silently overwrote what had just been paid for — "1 day
summarized" and the day still empty. Whenever a nested job writes, re-`loadIndex`
and rebuild anything derived from it.

**A `display` on an id beats `[hidden]`.** `#print-progress`, `.signin-banner`
and `.lightbox` have each shipped a control that could not be dismissed because
an unconditional `display: flex` outranks the browser's `[hidden] { display:
none }`, and `.m-unlock` shipped a form that was never hidden at all — its own
Unlock sitting beside the row's, which a reader sees as the same action twice.
The firewall row did it again: `.set-row-action > .set-btn { display:
inline-flex }` kept the Allow button on screen after `hidden = true`, so the
allowed state showed "已允许。" *and* a button. Express it as `:not([hidden]) {
display: flex }` (or add the `[hidden]` rule), or the flag the code sets does
nothing visible.

**A photograph is a second level under the view it was opened from.**
`#trip/<id>/photo/<photoId>`, `#month/<id>/photo/<photoId>`,
`#home/photo/<photoId>` — the view is the prefix, so Back returns to the page
the photograph came from instead of redrawing it underneath a viewer that stays
on screen. Opening pushes one entry and stepping *replaces* it: a card of 33
photographs must not cost 33 presses of Back. `viewer.ts` reconciles with the
address in `syncPhotoRoute`, which the album calls from `popstate` and after
every render; closing by intent goes through `requestClose`, which pops rather
than hiding, or the address goes on naming a photograph that is gone. Four
traps, all hit while building it: the back button bubbles into the backdrop
handler, so `requestClose` needs a guard or one click pops twice; the scroll
offset is keyed by the *view* hash, so `storedScroll(location.hash)` silently
returns nothing once a photograph is in the address; `renderAlbum` has to read
the photo id *before* it reopens the view, because `enter` replaces the hash with
the view's own and reading it afterwards gets a stripped address — that one
opened the view and no viewer on a cold load, and a second trip only appeared to
work because its row open was async and won the race; and "backdrop" has to be
defined by what it excludes — the photograph, its text, its strip and its
controls — because the figure fills the window and a handler on `#lightbox`
alone is reachable only from the 34px strip at the edges, which is why the only
ways out used to be Escape and the back button. Zoomed, the stage's empty space
is excluded too: it exists only because the reader panned the picture away.

**The viewer is two columns under one bar, and the pane is a surface, not a
card.** Header across the top (40px, drag region, window buttons at its right
end), then the photograph's column and a fixed 360px text pane reaching the
window's bottom edge. The day's other photographs live at the bottom of that
pane, a count line above the row and the row windowed to the pane's width — not
under the stage (a row there changed the photograph's height whenever it
appeared, faded, or grew a count, and the picture moved under the cursor) and not
floating over it (it covered the corner of the picture instead). Five things bit
while building it:
`align-items: center` from the overlay's centring shrank the header to its
content, so the column needs `align-items: stretch`; a stage padding would put
an 18px band around the picture the moment it is zoomed, so the fitted size is
inset with `max-width: calc(100% - 56px)` on the image and the zoomed size is
unconstrained; and `.lightbox img` also matches the strip's thumbnails, where a
`calc(100% - 40px)` cap cut them to 16px tall — every rule meant for the
photograph belongs on `.lightbox-stage img`; a `max-height` on the picture still
centres it in the whole stage, so reserving room for a floating strip has to be
padding on the stage, not a smaller picture; and fixed-width thumbnails leave a
gap at the row's end the moment one more would fit but for a pixel (5 × 60 + 4 ×
6 = 324 in a 323px pane), so the thumbs share the row with `flex: 1 1 0` and the
capacity comes from the pane's measured width. Narrow windows stack the pane
under the photograph and hide the strip.

**The window is a drag region, so every overlay has to opt out.** The desktop
shell has no title bar of its own, so `html.desktop-shell` is
`-webkit-app-region: drag` and anything that wants clicks says `no-drag`
(`#main-column` does). `#lightbox` is the one overlay that is a *sibling* of
`#main-column` rather than inside it, and it never said so: every click in the
viewer was a window drag — the strip could not be clicked, a zoomed photograph
could not be panned, the backdrop could not be clicked to close. It went
unnoticed because `html.desktop-shell button` opts out, so the buttons were the
only part that worked. Measured with
`getComputedStyle(el).getPropertyValue("-webkit-app-region")`: `html` drag,
`.lightbox` now no-drag, `.lightbox-header` still drag (that strip is meant to
move the window).
`webContents.sendInputEvent` cannot test this — it injects below the browser's
non-client hit test, so a synthetic click lands on a drag region too.

**Paths split two ways** (`pipeline/src/paths.ts`). Writable per-user state
resolves from `ARCHIVE_HOME`; read-only config that ships with the build
resolves from the module. Get this wrong and an installed app writes into a
read-only directory, or reads a config file that is not there.

**Generated data either regenerates itself or ships.** The offline gazetteer
(`places.tsv`, `countries.tsv`, `countries.geo.json`) is built from GeoNames
downloads at development time, and an installed app has no way to build it, so
the three files ship in `resources/pipeline/data/geo` and are tracked in git
even though `data/` is otherwise ignored. `readDataFile` reads home first and
falls back to the copy beside the code. 1.0.2 went out without them: captioning
died on its first photo with `ENOENT … data\geo\countries.tsv`, after the paid
run had started, and the installer was built by CI from a clean checkout where
those files could not exist. `bundle-pipeline.mjs` now refuses to build a
package that is missing one, and `analyze` reads the gazetteer before it plans
anything, so a broken install costs a message rather than money.

**A native module is external and copied, never inlined.** esbuild inlines
`sharp`'s JavaScript and silently drops the addon and libvips, so for three
weeks every packaged build answered `/health` with `render: {images: false}` and
the layered fallback made it read as a capability gap rather than a broken
payload (`heic-decode` is JS over a wasm file and fails the same way). Both are
`external` in `desktop/scripts/bundle-pipeline.mjs`, and `NATIVE_PACKAGES` copies
them plus the platform package (`@img/sharp-win32-x64`, which carries the DLLs)
into `resources/pipeline/node_modules`, where Node finds them by walking up from
`server.mjs`. Two steps are needed because each one silently loses files:
esbuild inlines a package it was not told to leave alone, and electron-builder
drops any `node_modules` inside an `extraResources` source — measured by the
package having none while `staging/` had it — so `desktop/scripts/after-pack.cjs`
copies the directory into `appOutDir` after packing. The cost is ~28.6MB in the
installer and libvips's LGPL-3.0 obligation: `THIRD-PARTY-NOTICES.md` ships as a
resource and the smoke test asserts both the packages and the notices.
`--require-render` in the release workflow is the part that matters — the
failure was a warning nobody read.

**Every request must name this server.** The first thing the handler does is
`hostAllowed(req.headers.host)` (`pipeline/src/originCheck.ts`). Without it a
page on any domain can point that domain at `127.0.0.1` (DNS rebinding) and the
socket looks local — `canRead` and `canWrite` both say yes, and the Origin check
only guards writes. The allowed names are the same ones the Origin check
accepts: loopback, this machine's name and `.local`, private address literals,
and whatever `ARCHIVE_EXTRA_HOSTS` adds. A public domain never passes.

**Two costs are rate-limited, and the correct password clears the record.** A
thumbnail cache miss costs a Graph request and a disk write, so remote clients
get 60 burst / 4 per second (`RateLimiter`); five wrong passwords from one
address buys five minutes of silence (`FailureThrottle`), and a success forgets
the failures so a household mistyping once is not locked out. Both are in memory
and per socket address: a restart forgets them, and everyone behind one NAT
shares a bucket. That is enough against a script and honesty about what a
home server can promise without accounts.

**A local write is atomic, or it does not happen.** `writeLocal` in
`archiveStore.ts` goes through `writeFileAtomic` (same-directory temp file,
`fsync`, then rename). `writeFile` truncates first, so a crash during a shard
write left a prefix of JSON where the next start expects the archive; the local
copy is the one the server reads, not a disposable cache.

**Reading over the home network is gated; writing is local-only.** Set
`ARCHIVE_HOST=0.0.0.0` and `ARCHIVE_PASSWORD` to expose the archive to the
family (`pipeline/src/access.ts`). A non-loopback bind without a password is
refused at startup and falls back to loopback unless `ARCHIVE_ALLOW_OPEN=1`
opts out; Settings/API also refuse to save network reading without a password.
Read is the whole product and is gated by a signed cookie; **write is a rule about kind, not about accounts** — anything
that is not a GET is refused to everyone but loopback, because there are no
users, roles or session store and a photo archive does not need them. Video is
deliberately **404 to remote readers**: `/video/:id` is the one route that hands
out a pre-authenticated OneDrive URL, and a reader on the LAN does not need it. The cookie
secret is regenerated at every start, so a restart signs everyone out; that is
the honest behaviour for a token nobody can revoke.

**The phone page is `/mobile/`, and it runs the same gate.** One build puts the
desktop layout at `/` and the phone layout at `/mobile/`; `app/dist` and the
installed `app-dist` both carry it. The settings list prints the plain
`http://<ip>:<port>` and only the QR dialog carries `/mobile/`: the code exists
for a phone, while a typed address gets the layout for the screen it was typed
on. The gate links to the other layout rather than guessing from the viewport. That page began as the Capacitor entry and skipped `requireAccess()`, so on
an exposed server every call was 401 and it painted an empty archive instead of
asking for the password. It now calls the gate **before the health check**, not
merely before `start`: the first visit used to ask `/health` with no cookie,
conclude there was no server, and keep the Graph thumbnail source and the
kept-index path — pictures only appeared after a refresh (the refresh had the
cookie), with a spurious "session expired" banner.

**A remote reader reads captions and search through the server, not Graph.**
`archiveData` already asks `localArchiveJson` first and only falls back to
Graph on the machine that owns the archive. The phone's own cache did not: it
fetched translations and `search.json` with `getAccessToken()` directly, so on
a server-backed phone the interface was Chinese while captions stayed English
and search could not load — there is no Microsoft session to borrow. The
server-first path is the rule; Graph is the fallback for the installed app
(`archive.local`) and the owner's own machine. Search is likewise only pointed
at the kept copy when **no** server answers; forcing the kept copy
unconditionally left remote search with nothing to read.

**`search.json` is a search index, not display data — and its text is lowercased.**
A reader that wants to *show* a caption, or translate it, must go to
`photos/<yyyy-mm>.json`. `search.json` stores `[idSuffix, date, blob, tags]`,
where the blob is the caption with place names appended, `tags` is one
space-separated string, and every caption was lowercased at build time — so
`textKey()` of a search caption matches **no** translation (measured 0/1268 for
2024-11, against 4/4 from the shard), and a translation lookup quietly degrades
to English. `days[]` rows are the same trap one level up: `[date, blob]` where the
blob is the whole day's text pasted together — fine to match, useless to display.
The Harness bundle (`integrations/dsh/index.js`) hit both; ask it for a language
and it reads shards instead.

**A gate on the index is not a gate on the shard.** `searchIndex.ts` filters with
`!mayBeAnalyzed(photo) || withheldFromSummaries(photo)` so withheld screenshots
never reach `search.json` — but they are still in `photos/<yyyy-mm>.json`,
because the owner's own timeline shows the owner their screenshots. Any second
reader that goes to the shards for another reason (the bundle does, for `lang=`,
since search captions are lowercased) re-opens the gate it thought was closed:
the bundle listed seven such ids for one day and answered an `archive_photo` with
the file name (an app name and a timestamp), the pixel size and three URLs that
download the picture. Measured fix: that query went from 7 rows to 0 and 83 of
178 photos in the month are kept out. Apply both predicates wherever shards are
read, or redact in the shard response itself — a rule each reader must remember
is a rule one of them will forget.

**`ui` is live; never snapshot it at module load.** `i18n` swaps its table
when `restorePrefs` learns the archive's language after the modules have
loaded, and ES imports see the new object only when the property is read at
render time. `theme.ts` copied the three theme labels into a module-level
`LABELS` table, so the phone's first launch showed "Light / Dark / System"
until a reload re-ran the module — the rest of the page was already Chinese.
Read `ui.something` inside the function that draws it; a `const` beside the
imports freezes the old language.

**The address a phone types is the server's, not the page's.** `RemoteAccessStatus`
reports `port`, `apiPort`, `addresses` and `pageServed` from the running bind
(`pipeline/src/remoteAccess.ts`); the settings page prints those, never
`location.hostname`. `0.0.0.0` is a bind, not an address anyone can type, and an
API that is up while the page is down (`pageServed: false`) makes every URL a
lie — say so instead of printing one. The addresses are private IPv4 ranges
only, because the page's CSP enumerates exactly those
(`pipeline/src/lanAddresses.ts`); a hostname can load the page but is not a
supported API origin until it is added to both the CSP and CORS. Do not widen
one of the two alone: a page that loads and cannot call the API is the failure
this exists to prevent.

**The firewall rule is by port, and it is never silent.** The Windows popup on
a program's first non-loopback bind writes *program-path* rules on Private
**and Public**, for any port; they outlive every upgrade and are wider than the
feature needs (four `node.exe` rules arrived that way on 2026-10-25). The app's
button instead runs one elevated `netsh` add for the fixed name
`TravelArchive Remote Reader`, scoped to the page and API ports on the private
profile, and re-reads the rule afterwards — an exit code is not evidence.
Adding it is always a button, never a side effect of exposing the archive.

**"Allowed" is what Windows reports, and only on the profile the network is on
now.** Those program-path rules do open the ports, so a state that only looks
for the named rule would ask for a second rule that changes nothing.
`firewallStatus` reads both and reports `via` (`named` | `program`); either must
be enabled, inbound, allow, cover the ports, **and name a profile the network is
currently on** (`Get-NetConnectionProfile` → `networkProfile`). A private-only
rule on a network Windows calls Public does not let the phone in, and reporting
it as allowed is the same lie as an unreachable URL. In that state the row says
the network profile is the blocker and hides the UAC button: a new private rule
cannot fix a public network. A program rule must also be pinned to **this**
executable (`process.execPath`) — another `node.exe` on the machine is not ours.
Seen on 2026-10-25 with a temporary copy of `node.exe`: Windows wrote the rule
on first bind, `via` came back `program`, and the UI said 已允许。 The row has
two states, needs-allow and allowed; a stale or unreadable rule is the first,
with the raw output below it.

**A loopback request is not a test of anything.** This is the single most
expensive lesson in the file — **five** separate failures shipped that only
appeared on a second device, and every one of them was invisible from the owner's
own machine, because loopback short-circuits authentication, CORS and CSP alike.
Found in one session, all self-inflicted:

- **The shell did not read `.env`.** `ARCHIVE_HOST` reached the job server but
  not the static server, so the page was served on loopback while the server
  listened on `0.0.0.0`. Fix: `main.ts` parses `.env` once
  (`f82e80e`).
- **MSAL was constructed at module scope.** `new PublicClientApplication(...)`
  needs `window.crypto.subtle`, which only exists in a secure context — https,
  localhost, `127.0.0.1`. A LAN address is none of those, so the constructor
  threw `crypto_nonexistent` **while the bundle was still evaluating**, killing
  every module imported after it. The symptom was a rendered shell and nothing
  else, which reads as an empty app rather than an auth problem. Fix: construct
  on first use (`msal()`), never on import (`0e17ac4`). A remote reader imports
  `msAuth` freely and never calls into it.
- **The CSP used a wildcard, which a source cannot contain.**
  `http://192.168.*:*` is not a valid host-source — the browser **discards it
  silently** and the policy kept only its loopback origins, so every request from
  a laptop on the LAN was refused with no error on screen. There is no CIDR
  syntax either. Fix: read the machine's own private IPv4 addresses from
  `os.networkInterfaces()` **at listen time** and emit literal hosts
  (`d007dc1`). Enumerated, not patterned; current, not remembered across a DHCP
  lease.
- **Cross-origin images sent no cookie.** The page is on one port and the job
  server on another, so they are different origins, and a cross-origin `<img>`
  sends no credentials by default. The grid set `crossOrigin="anonymous"` —
  which asks for none *explicitly* — while the lightbox set nothing at all, so
  **one failed and the other looked fine on any given machine**. Fix:
  `use-credentials` on every image the job server serves, which both sends the
  cookie and keeps the response CORS-clean for the print export's canvas
  (`c969262`).

**The remote smoke test, to run before believing a guest-access change works.**
Open the archive on a **non-loopback origin** — `http://<lan-ip>:17923`, never
`localhost` — and check all five, because each fails independently and each is
invisible locally:

1. The page shows content, not just its shell → the index loaded (MSAL, CSP).
2. The **grid** shows images → static assets, CORS, cookie.
3. The **lightbox** shows images → the same, plus `full`.
4. **Video is absent** → the gate rule still holds.
5. `GET /access` returns `{"gated":true,"exposed":true,"signedIn":true}`.

`Invoke-WebRequest` cannot reproduce 2 or 3 faithfully: it does not enforce CORS
or CSP, so it will report 200 for a request a browser refuses. Verify the
credentialed request directly instead — an `Origin` header matching the page
**plus** the `archive_access` cookie, and check that `Access-Control-Allow-Origin`
**echoes that origin** (never `*`, which `use-credentials` rejects) alongside
`Access-Control-Allow-Credentials: true`.

**The app must load over `http://localhost` on a registered port.** MSAL derives
its redirect URI from `window.location.origin`, and it has to match a URI
registered under Azure's *Single-page application* platform. `file://` has a
null origin. Changing the desktop port means registering the URI **and** adding
the origin to `ALLOWED_ORIGINS` in `serve.ts` — miss the second and the archive
renders but every job request fails CORS silently.

**The MSAL bridge is `/auth.html`, a real file — keep it that way.** msal-browser
5 renews silently in a hidden iframe that lands on the redirect URI and waits for
the bridge's `BroadcastChannel` message (`waitForBridgeResponse`). Give it an
extensionless path and Capacitor's local server, in html5mode, serves
`index.html` there instead: the whole app boots inside the hidden frame, never
broadcasts, and every renewal past the SPA refresh token's 24 hours times out.
The desktop's static server (`desktop/src/static.ts`) needs no special rule for a
real file; it had one for the old `/auth/`. A trail of this — `auth/index.html`
under a trailing-slash `/auth/`, and a `shouldInterceptRequest` shim to rescue it
— was replaced by the plain `/auth.html`.

**No backend is a supported state, not a failure.** It is the phone. A failed
health check means: no Generate page, no pins, thumbnails via Graph + IndexedDB.

**A running server silently strips fields it does not know about.** Derived
files are rewritten wholesale from the writing server's own type, so a server
built before a field existed drops it on its next write, with nothing on screen
to explain it. This happened to `home.json`'s `excursions` — the days out
vanished from the album because the shell was still running the previous
`pipeline/dist`. `HomeIndexFile` carries `schemaVersion` for exactly this
reason. **After changing a derived file's shape, rebuild `pipeline/dist` and
restart the shell before believing anything the app shows you.**
Every feature needs that path to degrade rather than error. The installed phone
app does not even ask: its WebView is `https://archive.local`, and a request to
`http://127.0.0.1:18419` is mixed content.

**A "which files exist" list must be read back from the files.** `parts` in a
`TranslationFile` names the months that have a caption file, and the app fetches
a month's captions only when `parts` names it. It was an accumulated array that a
translate run loaded and only ever appended to, so a run starting from an index
without it wrote a *shorter* one — and one had: `parts` named 5 months while 123
caption files with ~29,500 entries existed, so 118 months read in English on the
phone and in the desktop window, and sync, which reads the same list, skipped
them too. `translationParts()` (`archiveStore.ts`) derives it now from a Graph
folder listing unioned with the mirror, and the index is rewritten whenever the
list differs. The files are the source of truth; a summary of them can only lose
entries.

**A photo shown from the phone must be the file the archive describes.** The
installed app serves photographs from the phone's own storage where it has them
(`docs/clients.md`, "Photographs from the phone's own storage") — 76% of this library.
The match is file name **plus exact byte size**, and both halves are load
bearing: about two thousand names in this library have an archived copy that is
a different encoding of the same picture, a few hundred KB against a few MB.
Match on the name alone and
the reader is shown a different photograph from the one the caption, the day
and the place were written about, which is the one failure this feature could
introduce and the reason it cannot. Every URL carries the expected size and the
plugin re-checks it before serving, so an edit made after the library was
listed is refused; a refusal falls back to OneDrive rather than showing a gap.

**Building the phone app: `dist`, then `dist-mobile`, are two different
builds.** The Android `webDir` is `dist-mobile`, filled only by
`build:mobile`. `npm run --workspace app build` fills `dist`, including a phone
page at `/mobile/` — that one is what the desktop shell serves and what a
browser preview shows, and it never reaches the APK. Build `dist`, run `cap
copy`, and the APK silently ships whatever `dist-mobile` held last: it
installs, launches and looks fine while running old code. Verified against
this on 2026-09-20 by comparing `mobile-*.css` between `app/dist-mobile/assets`
and `app/android/app/src/main/assets/public/assets`, and against the
stylesheet the running app reports. Prefer `npm run --workspace app
android:apk`, which starts from `build:mobile`.

**And `app/dist` itself is built, not served from source.** Editing `app/src`
changes nothing the running app can see — the shell serves the built bundle, so
Ctrl+R re-fetches the same old code. Both of these have now cost a debugging
session: `pipeline/dist` must be rebuilt (and the shell restarted) after a
pipeline change, `app/dist` must be rebuilt after an app change, and "it is in
the source but not on screen" is the symptom of forgetting either. Check the
timestamp on `dist/assets/*.js` before believing the fix is broken.

**The phone keeps its own sign-in.** msal-browser encrypts the tokens it keeps
in `localStorage` with a key held in a *session* cookie, and an Android WebView
ends that session whenever the process dies — an update, a swipe away, Android
reclaiming memory. The app therefore rewrites `msal.cache.encryption` with a
year's expiry (`keepSignInAcrossLaunches`, `mobile/native.ts`) and flushes it
to disk immediately (`CookiesPlugin`), as well as in `onPause`. Without it the
app opened on its kept index, signed out, every time.

The expiry alone was not enough, and the flush is not belt-and-braces: a cookie
written from the page lives in memory until the WebView gets round to writing
it, so a process that ends without pausing — a crash, a "force stop", an
install over the top — takes the key with it. Measured on the emulator: a probe
cookie written exactly the way the key is written was gone after `am
force-stop`, and the app came back with the key regenerated and `localStorage`
down to `msal.version`, showing "Your Microsoft session has expired".

**The flush itself is not yet verified on a device.** The emulator run that
appeared to confirm it was worthless: the APK under test carried a stale web
bundle (see "Building the phone app" below), so the flush code was not in it,
and the key most likely survived that kill because the WebView's own timer had
already written it during the seconds the app sat idle. The test that would
settle it is a cookie written and flushed through the plugin and then a kill
within a second or so, which is shorter than any timer. Until someone runs it,
treat the fix as reasoned and shipped, not as measured. Third-party cookies are enabled in `MainActivity` for the same
reason: MSAL renews silently through a hidden Microsoft iframe once the SPA
refresh token's 24 hours are up.

**The MSAL bridge is `/auth.html`, and the extension is load-bearing.** The
hidden renewal frame lands on the redirect URI and waits for the bridge's
`BroadcastChannel` message (msal-browser 5's `waitForBridgeResponse`). Capacitor's
local server runs in html5mode and serves *any* extensionless path as
`index.html`, so the trailing-slash `/auth/` the app first used booted the whole
app inside that frame: it never broadcast, every renewal past the refresh token's
24 hours timed out, and the app asked to be signed in again — a real, reported
failure that looked like an MSAL problem. A real file is served as itself by
Capacitor, Vite and `desktop/src/static.ts` alike, so there is no per-platform
routing to get wrong. `auth/main.ts` answers the popup, the full-page redirect and
the silent frame with one rule (a silent frame is treated like a popup); a
`shouldInterceptRequest` shim that briefly rescued the old path, and Capacitor's
`RouteProcessor` (which is never asked about an extensionless path), were both
tried and dropped.

**A Graph fetch is never bare.** Every call to graph.microsoft.com goes through
`graphFetch` (`app/src/graphHttp.ts`), which carries the rule the health path
already lived by: anything that may never resolve needs a timeout. A stalled
CDN connection otherwise waits out the browser's own multi-minute TCP give-up,
and a wedged MSAL silent acquisition used to hold a cold start with no kept
archive on a bare spinner past a measured minute, with nothing in the console
(2026-10-17). Small calls get 20s, downloads 60s; the token step is bounded
separately (`msAuth.ts`, 15s per attempt) and logs its own `TokenTimeout`, so a
recurrence attributes itself. A new fetch site that reaches for bare `fetch`
re-opens the bug.

**Clearing cookies/session resets the interface, but not the offline archive.**
Measured 2026-09-22 by clearing the WebView's cookies, `localStorage` and
`sessionStorage`: the MSAL keys go 7 → 0 and the app asks for a sign-in again,
which is correct — there is nothing left to renew. The IndexedDB store is
untouched, so the phone's kept months survive, and a fresh sign-in immediately
rewrites `msal.cache.encryption`. What does *not* survive is the interface
preferences: the installed app has no job server, so `localStorage` is their only
store and they fall back to defaults (English, system theme).

**`Vary: Origin` must be sent whether or not the request had an Origin.**
Thumbnails are cached `immutable` for a year. Send it only when an `Origin` is
present and a no-CORS fetch caches a copy with no record that CORS mattered —
the browser then hands that copy to a later CORS request, which fails because it
carries no `Access-Control-Allow-Origin`. It presents as "some images load and
some do not", it fails in ~4ms so it does not look like a network problem, and
it survives clearing the server's cache because the bad copy is in the browser's.
A fix here cannot repair entries already cached, so `THUMB_CACHE_VERSION` in
`app/src/backend.ts` exists to retire them: bump it and every thumbnail URL
changes, which abandons the poisoned entries without asking anyone to clear a
browser cache — and clearing one *before* the server fix just re-poisons on the
next load.

**Images must be CORS-clean or the PDF export dies.** The export draws every
card image onto a canvas and calls `toDataURL`; a cross-origin image loaded
without `crossOrigin` taints it and that throws. Thumbnails come from the local
server's own origin now, so `ThumbnailSource.crossOrigin` opts in — **per
source, never blanket**: setting it on a host that does not send
`Access-Control-Allow-Origin` makes the image fail to load outright, which is
why the Graph CDN path leaves it unset.

**A clipboard write has to happen inside the click.** `navigator.clipboard.write`
is permitted by the click's transient activation, and that does not survive an
`await`: waiting 10s for the lightbox's original photograph before writing made
it fail with `NotAllowedError` while the document was focused and
`clipboard-write` reported `granted`. A promise-valued `ClipboardItem` is the
way through — `write` is called straight away and the pixels arrive later; a
promise that resolved 8s later still wrote correctly. PNG is the only type
Chromium accepts, so the picture is re-encoded from the decoded `<img>`, and a
canvas drawn from an image the page did not load itself is tainted — which is
why the button is absent on the `openLightbox(url)` path.

**And PNG of a photograph is enormous, so the copy is capped.** Measured on two
real originals: 4080×3072 encodes to **24.9 MB**, 3072×4096 to **15.7 MB** —
pasting one into Explorer produced a 20MB file, which is what a reader notices.
PNG has no quality knob, so the only lever is pixels: the same two at a 1600px
long edge are 4.7 MB and 3.3 MB, and the encode drops from ~1.1s to ~0.15s
(PNG's cost is the pixel count). `clipboard.ts` scales to `MAX_EDGE = 1600` and
re-encodes at 1200 if a noisy photograph still lands past a 4 MB budget. The
original pixels are therefore **not** on the clipboard — that is the trade, and
it is why "copy the file itself" would be a different action, not a tweak to
this one.

**Verify it in Electron, not in the embedded browser:**
the desktop app's browser profile reports `clipboard-write` as `denied`, so a
copy tested there always fails. Electron 45's `clipboard.read()` no longer
reports image formats either; read the OS clipboard with
`[System.Windows.Forms.Clipboard]::GetImage()`.

**Config can be written at runtime, so nothing may capture it at import.**
`POST /config` writes `.env` and calls `reloadEnv()`, which updates the `env`
object in place. That reaches every `env.x` read at call time — but a
module-level `const KEY = env.key` would hold the old value for the life of the
process, which is why both providers build their clients lazily. `/config`
writes only an **allowlist** of names: it turns a request into environment
variables the process reads on next start, so an unrestricted version would let
`NODE_OPTIONS` run arbitrary code.

**Two provider shapes, one table.** `pipeline/src/providers/index.ts`'s `PRESETS`
lists every backend Settings can switch to. Two kinds exist and the difference is
real: **gemini** (its own SDK, `responseSchema` enforced by the API, and the only
one with a Batch API) and **openai** — anything speaking Chat Completions, which
is DeepSeek, SiliconFlow, DashScope, Zhipu, Moonshot, OpenRouter and a local
Ollama, all served by `openaiCompatible.ts`. A new service is an entry there, not
a module. The two switches that genuinely vary between vendors are on the entry
(`tokenParam`, `jsonMode`).

**The provider is chosen for the job, not once for the app.** Gemini's
`responseSchema` is a hard constraint the prompt-only path cannot match, which is
why day and trip pages come out more reliably on it; DeepSeek is roughly 3-6x
cheaper and has no project spend cap, which is what makes bulk captioning
affordable. `AI_PROVIDER=deepseek` with DeepSeek cost **¥1.32** to caption 791
photos (~¥1.98/M tokens) — the same work wanted ~$1.30 on Gemini and hit the
project's monthly cap.

**`max_tokens` is a cap, not a budget.** Nothing is charged for unused headroom,
and on DeepSeek's JSON mode the cap is a **hard truncation** — a low one does not
save money, it cuts the reply mid-object and loses the whole call. Sizes live in
`MAX_OUTPUT` in `openaiCompatible.ts`; the day summary (33 cards per stop) is the
longest reply these prompts ask for. A reply that still will not parse is
repaired (`closeTruncated`) or retried without cards, never dropped whole.

**`process.env` beats `.env`, silently.** dotenv never overrides a real
environment variable, so a key saved in Settings works until the next restart
and then loses to the machine's own setting. This machine has `GEMINI_API_KEY`
set system-wide, which is exactly the case; `configStatus.shadowed` reports it
and the form warns.

**Nothing personal is committed.** `.env`, `token-cache.json`,
`redaction-terms.json`, all of `data/` and everything under `private/` are
ignored. Check with `git check-ignore`, not by reading `.gitignore`. The repo is
meant to be public, so the things that are a travel history in prose — the open
items (a private GitHub Project, see `TODO.md`) and the archived TODO
(`private/TODO-history.md`) — are kept outside it.

**OneDrive caches a *failure* and serves it forever.** Graph's
`/thumbnails/0/large` answers **200 with a URL** for items it cannot render; the
transform CDN behind that URL then answers **406** with
`Substitution Stream for ImageProcessingFailure found in slot (Original Time:
2026-09-11 …)` — videos say `VideoThumbnailProcessingFailure`. The failure was
recorded once, months ago, and every request since has received that same body,
so "Graph has no thumbnail" was the wrong diagnosis and waiting for OneDrive is
not a fix. It is not a format problem either: real HEIF, `.HEIC` files that
actually hold JPEG bytes, DNG and MP4 all fail alike (40 items measured,
2026-10-07). `downloadThumbnailBuffer` now falls through to a local render
(`localThumb.ts`) instead of returning null — and how it gets the bytes hides a
second lesson: **a `$select` suppresses `@microsoft.graph.downloadUrl`**, the
same MP4 returning it on a plain GET and omitting it under
`$select=file,@microsoft.graph.downloadUrl`, so ask for the whole item when you
need both.

**An optional decoder must never be a required import.** Rendering locally
needs sharp, `heic-decode` and, for video frames and DNG, a program the user's
computer may simply not have. They load lazily (`renderCapability()`), a native
module that fails to load costs the feature and not the process — the job server
does far more than thumbnails — and `/health.render` reports what survived so
Activity can name the gap. Assume nothing about the machine: ffmpeg is on `PATH`
here, and the product still has to behave on one where it is not.

**A shimmer is a promise.** `photoUi`'s placeholder background is a *loading*
state, so an item nothing can render shimmered forever — a photo that will never
arrive, looking exactly like one still on its way, on every visit.
`.thumb-missing` stops the animation and marks the cell instead (with
`ui.album.noPreview` on hover), and the cell stays clickable because only the
thumbnail is missing: the original still opens in the lightbox. The server keeps
returning `null` rather than a placeholder for the same reason seen from the
other side — a grey tile must never reach the model as a photograph.

**Announcing a job must never touch the job.** The job server posts Windows
toasts itself (`pipeline/src/notify.ts`), because it already runs in the
signed-in session — no window, no phone, no service, nothing leaving the
machine. Its policy is one function (`shouldNotify`), covered by tests rather
than by anyone remembering: success interrupts only for work someone started
(`analyze`, `organize`, `trip`, `translate`), the jobs that run on their own
stay quiet when they succeed and *speak* when they fail, a job somebody is
already watching (an open Activity page) says nothing, and a cancel is not an
outcome. It is **two switches, not one mode** — folding "finished" into "broke"
is how a failure goes unannounced for a week — and the toast's text is the
job's own last log line, so a notification can never disagree with Activity.
Anything the OS refuses is swallowed and logged at most once per ten minutes; a
missing notification must never be able to fail a finished job (measured with
an injected missing shell, 2026-10-13).

**An AUMID's icon comes from the installed exe.** A toast's name *and* logo are
resolved through the Start Menu shortcut's AppUserModelID
(`com.travelarchive.photoarchive`), so a stale install shows a stale logo —
which is what happened: the September build predated "Unify application
branding icon" and every notification carried the old mark until the reinstall
(2026-10-13). Two facts worth not rediscovering: a bare
`CreateToastNotifier()` with no AUMID throws `0x80070490` and Windows 11 drops
the toast anyway, and `SuppressPopup = $true` posts to the Action Center with
**no banner at all** (confirmed by eye) — what `NOTIFY_BANNER=0` selects, a
config-only switch on purpose until someone has lived with both.

**The screenshot descriptions are opened in the reader, never on the server.**
The file `screen-captions.enc` travels with the archive, sealed under a
passphrase the archive does not carry, and it is decrypted **in the page**
(`app/src/screenCrypto.ts`). The reason is the phone: it has no job server, so
a design where the server opens the file leaves the phone unable to read the
very thing the server was asked to protect. The consequence is a rule for
everything else — **the plaintext of these descriptions never crosses a
network**, so there is no route that returns them (`/screens/entries` was
removed when this moved; `/archive/screens` returns the ciphertext, which is
the same bytes OneDrive holds), and they never enter `search.json`, which is
uploaded. What the reader merges into its search index is its own copy, in
memory, and only the descriptions it could open.

**The passphrase is kept per surface, and only after it has opened
something.** Where it lives is the surface's business (`app/src/screenKey.ts`):
the desktop shell has Electron's `safeStorage` (DPAPI — per Windows account,
per machine), the phone has the Android Keystore (`ScreenKeyPlugin.java` — an
AES-GCM key that never leaves it, and only `base64(iv)|base64(ciphertext)` in
private SharedPreferences; a backup therefore carries bytes that decrypt
nowhere), a browser has the session's memory and nothing else, and a browser on
the home network cannot decrypt at all (WebCrypto needs a secure context, which
is the platform's rule and a good one). **Never `localStorage`** — that is
plaintext, and the whole point is that the key does not sit beside the
ciphertext. And the order matters: a passphrase is checked against the file's
own fingerprint **before** it is written to a store, so a mistyped passphrase
never replaces a good one — a store holding the wrong passphrase can only be
emptied by hand, and the error gives no way to tell which of the two was wrong.

**An empty key store is not "no passphrase".** There are two stores on a machine
that both writes and reads — the server's (`data/screen-key.json`) for sealing
new descriptions, and the surface's (the table above) for opening them — and
either can be empty while the other is not. A device that can read 2,352
descriptions and a machine that cannot seal the next one is a normal state, not
a corruption; it is what "remember on this computer" produces when the server
was never given the phrase. The row that reports it must say which side it
means, and the action that fills the gap must ask the *file* first: a phrase
that already opens it is **adopted** (stored, ciphertext untouched, fingerprint
unchanged), and only a phrase that does not open it is a rotation — which needs
the old one from the store and must refuse, rather than re-encrypt over what is
there. Without this the only action was "change", which needs the key the empty
store does not have, so the row could never leave "not set".

**An opened set of descriptions is not closed by a later question about it.**
The passphrase is kept for the session whatever the surface can also persist,
because that is what keeps the descriptions open: a page that re-reads the
file — a search asking again, a second tab tidying up — must neither ask the
reader for the passphrase again nor drop what was already opened. Two rules
came out of getting this wrong: the *unlock* keeps the passphrase for the
session even when "remember on this computer" is unticked (that box is about
surviving a **restart**, not about the session), and `ensureScreenCaptions`
returns what it has when the descriptions are already open. Without them a
search silently closed the descriptions and then searched an index without
them — which reads as "the feature does not work" rather than as a bug.

**There are two searches, and they must agree.** The desktop's title-bar
search (`searchBar.ts`) and the phone's page search (`search.ts`) are two
implementations of one search — they were already separate before this — so
anything that belongs in both belongs in one place: the screenshot
descriptions' rows are built by `screenSearchRows` (`screenCaptions.ts`) and
both searches merge them. A description that one search can find and the other
cannot is the kind of difference nobody notices until it matters, and the
first version of this had exactly that: the phone's search found the
descriptions and the desktop's did not.

**A thumbnail is a peek; the lightbox is where a picture is read.** Nothing
is written over a thumbnail — a label across a picture is the one thing in
the way of the thing the reader opened the picture for. The screenshot
descriptions are the case in point: they are shown in the viewer, beside the
photograph, in the place its caption would be, and not on the month's album
cells (over the picture) and not under the picture in the day's grid (which
made the whole row taller for one line: a CSS grid's row is as tall as its
tallest cell — 137px became 180px, measured). A grid cell holds a picture and
nothing else, and a caption that only some of the cells carry makes the grid
ragged for all of them.

**A wrong KDF parameter does not fail loudly.** `scrypt-js` takes its
arguments positionally — `(password, salt, N, r, p, keyLength)` — and nothing
checks them: swap `N` and the key length and it derives a *different key*
without a word, so every description in the archive becomes unreadable on the
phone with a message that says "wrong passphrase". Worse, a large `r` makes
its progress limit `parseInt(1000 / r)` zero, and the work never advances — a
hang with no output. The vector in `pipeline/test/screenKey.test.ts` (a
passphrase, a salt, the key they must produce) and the cross-end test in
`pipeline/test/screenCrypto.test.ts` (the server's envelope, opened by the
reader's code) are what catch it; run them after touching either end.

**A page holds one kind of thing: Generate runs things, Settings holds what
they are run with.** The screenshot pass is a job, so the pass itself belongs
in Generate — the button, the state, the progress. The passphrase it is sealed
under and the service that writes them are settings, so they belong in
Settings, next to the other settings, where the phone has them too (the phone
reads the descriptions; it never writes them, so it has only the reading
half). The same rule put the passphrase in the Generate page at first, and it
was wrong there twice over: a passphrase is not something a job form asks for,
and the phone — which has no jobs at all — then had no place to unlock the
descriptions at all.

**A model service is chosen in one place.** `providerChoice.ts` owns the rows,
the key state, the check and the wording, and `providerChoice({candidates,
value, envVar})` builds them. Two instances: Settings' Generation table (every
service, `AI_PROVIDER`) and Settings' screenshot section (the services on this
machine, `SCREENSHOT_PROVIDER`). The only difference is the list, so a service
cannot tell the reader one story in one place and another in the other.

**A cache file's name is a claim about its contents, and the count must agree
with it.** Thumbnail variants are named `<hash>.w<width>.bin`, so `cacheStats()`
can count them apart from the renditions they were made from — a resize is a
working copy, not another photograph. The first version of the `?w=` shortcut
("the source is already narrower than the ask, so answer with its own bytes")
still wrote those bytes to disk under the *requested* width, which put an 800px
picture behind `.w960.bin`, `.w1280.bin`, `.w4096.bin`: one 800px photo held
three times, `variants.count` claiming three pictures, and a filename saying
something the file was not. Measured, not assumed: 1 source file and
`variants {count: 3, bytes: 9357}` before; 1 file and `variants {count: 0}` after
the write was dropped. When a derived artifact is not actually derived, store
nothing — the re-derivation (a cache read plus a header parse) is cheaper than a
copy under a name that lies.

## A reader on the network is not the machine that runs the archive

Three rules follow from that sentence, and each was a bug before 2026-11-25:

- **Answers about the host are local only.** `GET /config` (the .env path, photo
  and metadata folders, contact address, proxy) and every `GET /jobs*` (log lines
  with absolute paths, the activity history) answer 403 to a signed-in LAN reader.
  `/sync/status` stays readable because it describes the archive, not the machine.
- **A POST that only reads is not a write.** `/thumb/sizes` and `/thumb/warm`
  take an id list, so they are POSTs, but they change nothing: the first asks how
  many bytes are on disk, the second fills the cache ahead of a scroll. They are
  named in `server/readOnlyPost.ts` rather than excused inside the dispatcher.
  A remote warm is capped at the page's own look-ahead (200 ids) and spends the
  same per-address budget a cache miss does, so one guest cannot spend the owner's
  Graph quota in a single request.
- **A withheld photo's photograph may travel; the text about it may not.** The
  owner's timeline shows their screenshots, and a shared password means "read the
  archive", so a guest still sees the photo. Dropped for a non-local shard read:
  `extractedText`, `sensitive.samples` and `oneDrivePath` — OCR output, the
  masked excerpts a redaction pass matched, and this machine's folder layout.
  Measured on 2026-11: 89 of 193 records changed and the response fell from
  232,143 to 164,104 bytes, with ordinary photos byte-identical.

The asymmetry that remains on purpose: `search.json` leaves withheld screenshots
out, so a guest can find them by browsing a month but not by searching. That is
the owner's timeline, not an oversight.

### Privacy settings are local-only, and their rules are enforced by the server

- **Every privacy and local-rendering route is loopback-only**, reads included.
  `privacyRoutes` and `renderRoutes` are separate so the four Privacy sections
  never contain Local rendering; remote and read-only Settings pages omit both.
  Reading and writing screenshot descriptions are one section and one card:
  one shared `ScreensServerHub`, one passphrase state, and the writing form's
  single Set/Change button also handles recovery from an outdated saved key.
  A wrong typed passphrase stays a form error; damaged ciphertext keeps its
  own error. Read-only phones cannot change the archive passphrase.
- **Redaction rules are literal text, regular expressions, or built-in
  presets.** `redactionPresets.ts` owns the five named presets (`passport`,
  `bank_card`, `national_id`, `iban`, `booking_reference`). They are active by
  default, and a disabled preset is listed in `disabledPresets` in
  `redaction-terms.json`; personal rules and disabled presets are saved in the
  same local file, which is never synced to OneDrive. Literal matching uses
  `toLowerCase()` includes; regex rules compile with `gi` and are validated
  before saving (non-empty, at most 256 characters, no invalid syntax). A
  malformed terms file, including one with an invalid stored pattern, is
  reported and left untouched until an explicit Replace; matching reads the
  file fresh. The file stays on this computer, and APIs never return raw
  literal or regex text: they return masked hints, lengths and stable ids.
  Presets use the public `preset:<id>` id so a plain read with no personal
  rules creates no key file; literal and regex ids are opaque HMACs over the
  normalized value with a local key.
- **Shared-reader rules fail closed.** Missing `data/privacy.json` keeps the old
  defaults (withheld screenshots visible, derived text stripped). Malformed or
  unknown-version policy hides withheld screenshots and strips derived text
  until repaired. Hiding wins over stripping; owner loopback reads are never
  filtered. `/thumb` and `/thumb/state` refuse hidden ids before touching cache
  or Graph, `/thumb/sizes` and `/thumb/warm` ignore them, and non-local
  thumbnail responses are `private, no-store`. Prebuilt search, translation,
  index and home responses are filtered at read under the live policy.
- **`FFMPEG_PATH` is editable only through `.env` via `configStore`**, bounded
  and validated without control characters; a real environment variable wins
  and is reported as shadowed. Saving resets the render-capability cache and
  re-probes; a bad path is saved with `ffmpeg: null` rather than crashing.

## A composed archive view is not a mirror file

The archive is now OneDrive plus registered local sources. `source=all` (the
default) is composed **in the server's memory** by `/archive/local/view/…?source=…`
and is never written to disk: there is no `data/index.json` that means "all".
Offline, only `source=onedrive` (the OneDrive mirror) and `source=local:<id>`
(`data/local/sources/<id>/…`) can be read; anything that falls back to
`data/index.json` for `all` is presenting the cloud alone as the combined view.
A local photo's id is `local:<sourceId>:<relative path>` and is used verbatim —
never shortened to `pNNNN` or rewritten by the Graph-id alias fallback. A
composite day keeps each source's own text in `DayRecord.sourceGroups`; a local
trip must read its own group or it shows OneDrive's summary under a local trip.
`X-OneDrive-Archive-State` / `X-Local-Archive-State: unavailable` on a 200 means
the answer is partial, and a reader that ignores the headers reports a loss as
completeness. (2026-12-21, when `integrations/dsh` moved to the unified view.)
