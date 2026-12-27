/*
    StudioMCP - custom MCP server for Roblox Studio. no npm install, no build, just `node server.js`.

    how it hangs together:
    - every MCP client (claude session) spawns its own copy of this file over stdio
    - the first copy to grab hubPort becomes the hub. studio plugins long-poll the hub.
      later copies forward their tool calls to the hub over http, so any number of
      sessions can share any number of studios
    - if the hub dies, the next copy that notices takes the port over and plugins reconnect
    - each studio datamodel (edit, play server, play client) is its own plugin session,
      grouped back into one "studio" by launch marker or place name
    - win32 stuff (screenshots, window list, ctrl+s) goes through tools/winhelper.exe,
      compiled on first use with the csc.exe every windows install already has
*/

// ------==== [SETTINGS] ====------
const hubPort = 44755                 // plugin talks to this, change it in plugin/StudioMCP.lua too
const pollHoldMs = 15000              // how long a plugin poll is held open waiting for work (studio http gives up ~30s)
const sessionTimeoutMs = 40000        // drop a datamodel after this long without a poll
const callTimeoutMs = 30000           // default wait for a plugin to answer a command
const launchTimeoutMs = 180000        // how long open_studio waits for a new studio to connect (cold boots are slow)
const playTimeoutMs = 45000           // how long play waits for the server/client datamodels to show up
const reconnectGraceMs = 5000         // fresh hub waits this long for plugins to reconnect before saying "no studios"
const maxScreenshotWidth = 1280       // whole-window screenshots get scaled down past this (bigger costs more tokens)
const maxViewportWidth = 960          // viewport shots + every gui/click coordinate use this scale ("screen space"). image tokens ~ w*h/750, so 960 is about half of 1280
const shotFormat = 'jpg'              // jpg is a fraction of png's size for 3d scenes; png if you need pixel-exact colours
const fullQualitySettleMs = 800       // quality:"full" waits this long after maxing the graphics before capturing (~11 frames at the ~14 fps a background studio gets). lower and glow/lights can be half in
const lowQualityHint = 10             // a normal shot rendered below this roblox quality level says so, and points at quality:"full"
const maxResultChars = 40000         // bigger results get saved to a file and only the head comes back
const claimTtlMs = 15 * 60000         // a claim on a studio lapses after this unless renewed
const jobKeepMs = 30 * 60000          // finished async jobs are forgotten after this
const useOfficialBridge = true        // forward ai/asset tools to roblox's own StudioMCP.exe
const officialCallTimeoutMs = 600000  // generation jobs can take minutes
const allowRealInput = false          // let anything move the real cursor or pull studio to the front (real clicks, key focus, ctrl+s). off = it never touches the owner's mouse
const launchMinimized = true          // open_studio starts the window minimized so it doesn't jump in front of you (screenshots still work)
const maxGrepHits = 300               // grep stops listing past this
const autoInstallPlugin = true        // copy plugin/StudioMCP.lua into studio's plugins folder at hub start
const useLog = true                   // write studiomcp.log next to this file
const muteStudios = true              // mute every studio's audio the first time the hub sees it (volume mixer level, the place is untouched). mute tool undoes it
const muteRetryMs = [1500, 6000, 20000, 60000] // a studio that hasn't opened audio yet has nothing to mute, so look again after these
const serverVersion = '1.2.0'
// --------------------------------

const fs = require('fs')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const os = require('os')
const { spawn, execFile } = require('child_process')

const rootDir = __dirname
const logFile = path.join(rootDir, 'studiomcp.log')
const pluginSrc = path.join(rootDir, 'plugin', 'StudioMCP.lua')
const placesDir = path.join(rootDir, 'places')
const launchesFile = path.join(placesDir, 'launches.json')
const helperSrc = path.join(rootDir, 'tools', 'winhelper.cs')
const helperExe = path.join(rootDir, 'tools', 'winhelper.exe')
const officialToolsFile = path.join(rootDir, 'tools', 'official-tools.json')
const outDir = path.join(os.tmpdir(), 'studiomcp')
const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
const robloxDir = path.join(process.env.LOCALAPPDATA || '', 'Roblox')
const pluginsDir = path.join(robloxDir, 'Plugins')
const versionsDir = path.join(robloxDir, 'Versions')

// log is shared by every copy of the server, so it's trimmed when it gets big instead of wiped per start
function log(msg) {
    if (!useLog) return
    const line = `[${new Date().toTimeString().slice(0, 8)}] [${process.pid}${isHub ? ' hub' : ''}] ${String(msg)}\n`
    try { fs.appendFileSync(logFile, line) } catch {}
}

try { if (fs.statSync(logFile).size > 2_000_000) fs.writeFileSync(logFile, '') } catch {}
fs.mkdirSync(placesDir, { recursive: true })

// ------ hub state ------
let isHub = false
let hubStarted = 0
let cmdCounter = 0
const sessions = new Map()     // sid -> { sid, info, firstSeen, lastSeen, queue, held, holdTimer }
const pending = new Map()      // cmd id -> { resolve, reject, timer, sid }
let launches = {}              // group key -> { pid, file, started, id }
const playRequests = {}        // group key -> when play was last asked for, used to pair up new play dms
const playState = {}           // group key -> { started, by, mode } for plays started through us
const playInflight = {}        // group key -> promise, so repeated start/stop calls share one attempt
const claims = {}              // group key -> { who, until, note }
const jobs = new Map()         // job id -> { tool, started, done, result }

// local to this copy: which studio we last talked to, and log cursors per datamodel
const ctx = { sticky: null, cursors: {}, cwd: process.cwd(), who: `session#${process.pid}` }

// ------ data ------
const dmNames = { edit: 'edit', server: 'server', client: 'client' }

const scriptExt = {
    Script: '.server.luau',
    LocalScript: '.client.luau',
    ModuleScript: '.luau',
}

// order matters, longest suffix first or ".luau" eats everything
const extClass = [
    ['.server.luau', 'Script'], ['.client.luau', 'LocalScript'], ['.server.lua', 'Script'],
    ['.client.lua', 'LocalScript'], ['.luau', 'ModuleScript'], ['.lua', 'ModuleScript'],
]

const blankPlace = (launchId, withBaseplate) => `<roblox version="4">
  <Item class="Workspace" referent="RBX0">
    <Properties><string name="Name">Workspace</string></Properties>
    ${withBaseplate ? `<Item class="Part" referent="RBX1">
      <Properties>
        <string name="Name">Baseplate</string>
        <bool name="Anchored">true</bool>
        <bool name="Locked">true</bool>
        <Color3uint8 name="Color3uint8">4284177243</Color3uint8>
        <Vector3 name="Size"><X>512</X><Y>20</Y><Z>512</Z></Vector3>
        <CoordinateFrame name="CFrame"><X>0</X><Y>-10</Y><Z>0</Z><R00>1</R00><R01>0</R01><R02>0</R02><R10>0</R10><R11>1</R11><R12>0</R12><R20>0</R20><R21>0</R21><R22>1</R22></CoordinateFrame>
      </Properties>
    </Item>
    <Item class="SpawnLocation" referent="RBX2">
      <Properties>
        <string name="Name">SpawnLocation</string>
        <bool name="Anchored">true</bool>
        <Vector3 name="Size"><X>12</X><Y>1</Y><Z>12</Z></Vector3>
        <CoordinateFrame name="CFrame"><X>0</X><Y>0.5</Y><Z>0</Z><R00>1</R00><R01>0</R01><R02>0</R02><R10>0</R10><R11>1</R11><R12>0</R12><R20>0</R20><R21>0</R21><R22>1</R22></CoordinateFrame>
      </Properties>
    </Item>` : ''}
  </Item>
  <Item class="ReplicatedStorage" referent="RBX3">
    <Properties><string name="Name">ReplicatedStorage</string></Properties>
    <Item class="StringValue" referent="RBX4">
      <Properties><string name="Name">__StudioMCP_Launch</string><string name="Value">${launchId}</string></Properties>
    </Item>
  </Item>
</roblox>
`

const instructions = `StudioMCP drives Roblox Studio directly.
- Paths are dot paths from game: Workspace.Map.Door (services by name). On a play client, PlayerGui.X / PlayerScripts.X / Character.X / LocalPlayer.X mean the local player's.
- Value formats (get returns these, set/create accept them): Vector3 [x,y,z]; CFrame [x,y,z,rx,ry,rz] (degrees) or [x,y,z] to keep rotation; Color3 "#rrggbb" or [r,g,b]; UDim2 [xs,xo,ys,yo]; UDim [s,o]; Enum by name "Neon"; BrickColor name; Instance refs as path strings; NumberSequence/ColorSequence as number/hex or [[t,v],...]; "nil" clears. In props, "@Name" sets an attribute and "$tags" adds tags.
- Every studio tool takes optional studio (id, place name or pid; the only/last one is used otherwise) and dm. Inspection and runtime tools default to dm "live" = the play client while a playtest runs, else edit. Script/edit tools use edit.
- Every result ends with a status line: studio, edit/PLAYING (how long, started by whom), dm, fps, claim.
- Waiting: never sleep-and-check. wait_until polls a condition inside Studio; run takes until too.
- Driving a running game: run with context:"game" executes as a real Script/LocalScript, so require() returns the live module tables.
- GUI: find_gui / click_gui by text or path (click_gui works with Studio unfocused). screenshot, find_gui and click all share "screen space" pixels.
- Input: key / mouse post to the window without focus. walk_to moves the character. macro runs project shortcuts from .studiomcp/macros.
- Rojo projects: write_script also patches the mapped file on disk; diff_script and rojo_status show drift and the session lock.
- start_play / stop_play are safe to repeat. stop_play won't end a playtest someone else started unless force. claim marks a shared studio as yours.
- Big results get saved to a file (path in the result). Any tool takes async:true and returns a job id for job.
- AI generation, Creator Store search/insert, image upload, Open Cloud and docs (generate_*, search_asset, insert_asset, http_get...) go through Roblox's own Studio MCP.
- Some engine properties are RobloxScript-only and unreadable from any plugin, e.g. Lighting.Technology.
- Edits are undo waypoints (Ctrl+Z). batch runs several calls in one round trip. open_studio starts a throwaway Studio (blank, copy of a file, or clone), close_studio kills it.`

// ------ small helpers ------
const sleep = ms => new Promise(r => setTimeout(r, ms))
const now = () => Date.now()

class ToolError extends Error {}
function fail(msg) { throw new ToolError(msg) }

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        req.on('data', c => chunks.push(c))
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        req.on('error', reject)
    })
}

function sendJson(res, obj, status = 200) {
    if (res.headersSent || res.writableEnded) return // poll already answered (dropped session, duplicate poll)
    const body = JSON.stringify(obj)
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
    res.end(body)
}

function resolvePath(p, c) {
    if (!p) fail('path is required')
    return path.isAbsolute(p) ? p : path.resolve(c?.cwd || process.cwd(), p)
}

function shortId() { return crypto.randomBytes(3).toString('hex') }

function pidAlive(pid) {
    try { process.kill(pid, 0); return true } catch { return false }
}

function loadLaunches() {
    try { launches = JSON.parse(fs.readFileSync(launchesFile, 'utf8')) } catch { launches = {} }
    for (const [key, l] of Object.entries(launches)) {
        if (!pidAlive(l.pid)) delete launches[key]
    }
}

function saveLaunches() {
    try { fs.writeFileSync(launchesFile, JSON.stringify(launches, null, 2)) } catch (e) { log('saveLaunches failed ' + e.message) }
}

// who started which playtest + claims, so a hub restart doesn't forget them
const stateFile = path.join(placesDir, 'state.json')
let lastState = ''
function loadState() {
    try {
        const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
        Object.assign(playState, st.playState || {})
        Object.assign(claims, st.claims || {})
        lastState = JSON.stringify(st)
    } catch {}
}

function saveState() {
    const cur = JSON.stringify({ playState, claims })
    if (cur === lastState) return
    lastState = cur
    try { fs.writeFileSync(stateFile, cur) } catch (e) { log('saveState failed ' + e.message) }
}

function findStudioExe() {
    let best = null
    let dirs = []
    try { dirs = fs.readdirSync(versionsDir) } catch {}
    for (const d of dirs) {
        const exe = path.join(versionsDir, d, 'RobloxStudioBeta.exe')
        try {
            const t = fs.statSync(exe).mtimeMs
            if (!best || t > best.t) best = { exe, t }
        } catch {}
    }
    if (!best) fail(`couldn't find RobloxStudioBeta.exe under ${versionsDir}`)
    return best.exe
}

function installPlugin() {
    if (!autoInstallPlugin) return
    try {
        const src = fs.readFileSync(pluginSrc, 'utf8')
        const dest = path.join(pluginsDir, 'StudioMCP.lua')
        let cur = null
        try { cur = fs.readFileSync(dest, 'utf8') } catch {}
        if (cur === src) return
        fs.mkdirSync(pluginsDir, { recursive: true })
        fs.writeFileSync(dest, src)
        log('plugin installed to ' + dest)
    } catch (e) {
        log('plugin install failed ' + e.message)
    }
}

// ------ winhelper ------
let helperBuilding = null
function ensureHelper() {
    let fresh = false
    try { fresh = fs.statSync(helperExe).mtimeMs >= fs.statSync(helperSrc).mtimeMs } catch {}
    if (fresh) return Promise.resolve()
    if (helperBuilding) return helperBuilding
    helperBuilding = new Promise((resolve, reject) => {
        execFile(cscPath, ['/nologo', '/optimize', '/target:exe', `/out:${helperExe}`, '/r:System.Drawing.dll', helperSrc], (err, stdout) => {
            if (err) return reject(new Error('compiling winhelper failed: ' + (stdout || err.message)))
            log('winhelper compiled')
            resolve()
        })
    }).finally(() => { helperBuilding = null })
    return helperBuilding
}

async function helper(args) {
    await ensureHelper()
    return new Promise((resolve, reject) => {
        execFile(helperExe, args, { timeout: 20000 }, (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || err.message).trim()))
            resolve(stdout)
        })
    })
}

async function listWindows() {
    const out = await helper(['list'])
    return out.split(/\r?\n/).filter(Boolean).map(line => {
        const [pid, hwnd, ...title] = line.split('\t')
        return { pid: Number(pid), hwnd, title: title.join('\t') }
    })
}

// ------ audio ------
/*
    every studio gets muted once, the first time it shows up with an audio session. pids we've dealt with are
    remembered, so unmuting one (mute tool or the volume mixer) sticks instead of the hub fighting you
*/
const muteHandled = new Set()
let muteTimers = []

async function setMute(pids, mode) {
    if (!pids.length) return {}
    const out = await helper(['mute', mode, pids.join(',')])
    const state = {}
    for (const line of out.split(/\r?\n/).filter(Boolean)) {
        const [pid, muted] = line.split('\t')
        state[Number(pid)] = muted === '1'
    }
    return state
}

async function autoMute() {
    if (!muteStudios) return
    try {
        const pids = [...new Set((await listWindows()).map(w => w.pid))].filter(p => !muteHandled.has(p))
        const state = await setMute(pids, 'on')
        for (const pid of Object.keys(state)) {
            muteHandled.add(Number(pid))
            log(`muted studio pid ${pid}`)
        }
    } catch (e) {
        log('auto mute failed ' + e.message)
    }
}

// a new datamodel connected: sweep a few times, studio opens its audio device a moment after loading
function scheduleAutoMute() {
    if (!muteStudios) return
    for (const t of muteTimers) clearTimeout(t)
    muteTimers = muteRetryMs.map(ms => setTimeout(autoMute, ms))
}

async function toolMute(a, c) {
    const mode = a.state ? 'state' : a.on === false ? 'off' : 'on'
    let pids
    if (a.all) pids = [...new Set((await listWindows()).map(w => w.pid))]
    else if (a.pid) pids = [Number(a.pid)]
    else {
        const { group } = await resolveTarget({ ...a, dm: 'edit' }, c)
        pids = [(await pidFor(group)).pid]
    }
    const state = await setMute(pids, mode)
    for (const pid of pids) if (pid in state) muteHandled.add(pid)
    const lines = pids.map(pid => `pid ${pid}: ${pid in state ? (state[pid] ? 'muted' : 'sound on') : 'no audio session yet (studio still loading?)'}`)
    return text(lines.join('\n'))
}

// ------ sessions & groups ------
function groupKeyOf(info) {
    return info.launch ? `L:${info.launch}` : `P:${info.placeId}:${info.place}`
}

function keyOf(s) { return s.groupKey || groupKeyOf(s.info) }

/*
    play dms of a local file report game.Name as "Game" and placeId 0, so they can't be matched to
    their edit dm by name. launched places carry a marker and are fine. for the rest: the edit dm
    that just asked for play wins, otherwise the only edit dm with the same placeId, otherwise
    they stay a group of their own (still targetable by their own id).
*/
function attachPlayDm(s) {
    const own = groupKeyOf(s.info)
    if (s.info.role === 'edit' || s.info.launch) return null
    const edits = [...sessions.values()].filter(x => x.info.role === 'edit')
    if (edits.some(e => keyOf(e) === own)) return null
    const samePlace = edits.filter(e => e.info.placeId === s.info.placeId)
    const recent = samePlace
        .filter(e => now() - (playRequests[keyOf(e)] || 0) < playTimeoutMs)
        .sort((a, b) => playRequests[keyOf(b)] - playRequests[keyOf(a)])
    if (recent.length) return keyOf(recent[0])
    if (samePlace.length === 1) return keyOf(samePlace[0])
    return null
}

/*
    a published place's name flips from "Place1" to the real one once it loads, which used to move its
    id mid session. so its edit dm gets a key from the placeId alone, fixed at first sight, with #2, #3
    when the same place is open in more than one Studio. local files keep the file name (that's stable)
*/
function stickyEditKey(s) {
    if (s.info.role !== 'edit' || s.info.launch || !s.info.placeId) return null
    const base = `P:${s.info.placeId}`
    const taken = new Set([...sessions.values()].map(keyOf))
    let key = base
    for (let n = 2; taken.has(key); n++) key = `${base}#${n}`
    return key
}

function studioIdOf(key) {
    return crypto.createHash('md5').update(key).digest('hex').slice(0, 6)
}

function groups() {
    const map = new Map()
    for (const s of sessions.values()) {
        const key = keyOf(s)
        if (!map.has(key)) map.set(key, { key, id: studioIdOf(key), place: s.info.place, placeId: s.info.placeId, launch: s.info.launch, dms: [] })
        const g = map.get(key)
        g.dms.push(s)
        if (s.info.role === 'edit') g.place = s.info.place
    }
    for (const g of map.values()) {
        g.launched = launches[g.key] || null
        g.dms.sort((a, b) => a.firstSeen - b.firstSeen)
    }
    return [...map.values()]
}

function matchGroup(all, want) {
    const w = String(want).toLowerCase()
    let hits = all.filter(g => g.id === w || g.launch === w || String(g.launched?.pid) === w)
    if (!hits.length) hits = all.filter(g => g.place.toLowerCase() === w)
    if (!hits.length) hits = all.filter(g => g.place.toLowerCase().includes(w))
    return hits
}

function rolesOf(g) {
    const roles = g.dms.map(d => d.info.role)
    const server = g.dms.find(d => d.info.role === 'server')
    if (server && server.info.clients?.length) roles.push(`client (${server.info.clients.join(', ')})`)
    return roles
}

function describeGroups(all) {
    return all.map(g => `${g.id}  "${g.place}"  [${rolesOf(g).join(', ')}]${g.launched ? '  launched pid ' + g.launched.pid : ''}`).join('\n')
}

// the datamodel a person would mean by "the game right now": the client while playing, else edit
function liveRole(group) {
    const server = group.dms.find(d => d.info.role === 'server')
    if (server && server.info.clients?.length) return 'client'
    if (server) return 'server'
    return 'edit'
}

async function resolveTarget(args, c, defaultDm = 'edit') {
    if (now() - hubStarted < reconnectGraceMs && sessions.size === 0) {
        while (now() - hubStarted < reconnectGraceMs && sessions.size === 0) await sleep(200)
    }

    const all = groups()
    if (!all.length) fail('no Studio is connected. Open Studio (the StudioMCP plugin connects by itself) or use open_studio.')

    let group
    if (args.studio) {
        const hits = matchGroup(all, args.studio)
        if (!hits.length) fail(`no studio matches "${args.studio}". Connected:\n${describeGroups(all)}`)
        if (hits.length > 1) fail(`"${args.studio}" matches more than one studio, use the id:\n${describeGroups(hits)}`)
        group = hits[0]
    } else if (c.sticky && all.find(g => g.key === c.sticky)) {
        group = all.find(g => g.key === c.sticky)
    } else if (all.length === 1) {
        group = all[0]
    } else {
        fail(`several studios are open, pass studio:\n${describeGroups(all)}`)
    }

    let want = args.dm || defaultDm
    if (want === 'live') want = liveRole(group)
    if (want === 'both') fail('dm "both" only works with run and logs')
    const dm = dmNames[want]
    if (!dm) fail(`dm must be edit, server, client or live`)
    let session = group.dms.find(d => d.info.role === dm)

    // clients have no http of their own, they're reached through the server plugin's relay
    const server = group.dms.find(d => d.info.role === 'server')
    if (dm === 'client' && server && server.info.clients?.length) {
        session = { sid: server.sid + ':client', info: { ...server.info, role: 'client' }, relayVia: server, player: args.player }
    }
    if (!session) {
        const hint = dm === 'edit' ? '' : ' (start a playtest with play first)'
        fail(`"${group.place}" has no ${dm} datamodel right now${hint}. It has: ${rolesOf(group).join(', ')}`)
    }
    c.sticky = group.key
    c.__t = { key: group.key, role: dm }
    return { group, session }
}

// dm "both" = server and client side by side, anything else is one target
async function targetsFor(args, c, defaultDm) {
    if (args.dm !== 'both') return [await resolveTarget(args, c, defaultDm)]
    const server = await resolveTarget({ ...args, dm: 'server' }, c)
    const client = await resolveTarget({ ...args, dm: 'client' }, c)
    c.__t.role = 'both'
    return [server, client]
}

function sendCmd(s, op, args, timeoutMs = callTimeoutMs) {
    return new Promise((resolve, reject) => {
        const id = ++cmdCounter
        const timer = setTimeout(() => {
            pending.delete(id)
            reject(new ToolError(`studio didn't answer "${op}" within ${Math.round(timeoutMs / 1000)}s (it may still be running in Studio)`))
        }, timeoutMs)
        pending.set(id, { resolve, reject, timer, sid: s.sid })
        s.queue.push({ id, op, args: args || {} })
        flush(s)
    })
}

function flush(s) {
    if (!s.held || !s.queue.length) return
    const res = s.held
    s.held = null
    clearTimeout(s.holdTimer)
    sendJson(res, { cmds: s.queue.splice(0) })
}

function dropSession(sid, why) {
    const s = sessions.get(sid)
    if (!s) return
    sessions.delete(sid)
    clearTimeout(s.holdTimer)
    if (s.held) { try { sendJson(s.held, { cmds: [] }) } catch {} }
    for (const [id, p] of pending) {
        if (p.sid !== sid) continue
        clearTimeout(p.timer)
        pending.delete(id)
        p.reject(new ToolError(`the ${s.info.role} datamodel of "${s.info.place}" went away (${why})`))
    }
    log(`session dropped ${s.info.role} "${s.info.place}" (${why})`)
}

async function call(s, op, args, timeoutMs = callTimeoutMs) {
    if (!s.relayVia) return sendCmd(s, op, args, timeoutMs)
    return sendCmd(s.relayVia, 'relay', { op, args, player: s.player, timeout: Math.ceil(timeoutMs / 1000) }, timeoutMs + 2000)
}

// ------ hub http ------
async function onRequest(req, res) {
    try {
        if (req.method === 'GET' && req.url === '/ping') return sendJson(res, { app: 'studiomcp', version: serverVersion, pid: process.pid })
        if (req.method !== 'POST') return sendJson(res, { error: 'nope' }, 404)

        const raw = await readBody(req)
        let body
        try { body = JSON.parse(raw || '{}') } catch { return sendJson(res, { error: 'bad json' }, 400) }

        if (req.url === '/poll') {
            let s = sessions.get(body.sid)
            if (!s) {
                s = { sid: body.sid, info: body, firstSeen: now(), lastSeen: now(), queue: [], held: null, holdTimer: null }
                s.groupKey = attachPlayDm(s) || stickyEditKey(s)
                sessions.set(body.sid, s)
                log(`session connected ${body.role} "${body.place}" launch=${body.launch || '-'}`)
                if (body.role === 'edit') scheduleAutoMute()
            }
            s.info = body
            s.lastSeen = now()
            if (s.held) { clearTimeout(s.holdTimer); sendJson(s.held, { cmds: [] }) }
            s.held = res
            req.on('close', () => { if (s.held === res) s.held = null })
            if (s.queue.length) return flush(s)
            s.holdTimer = setTimeout(() => {
                if (s.held !== res) return
                s.held = null
                sendJson(res, { cmds: [] })
            }, pollHoldMs)
            return
        }

        if (req.url === '/result') {
            sendJson(res, { ok: true })
            const from = sessions.get(body.sid)
            if (from && body.fps !== undefined) { from.fps = body.fps; from.clientFps = body.clientFps }
            const p = pending.get(body.id)
            if (!p) return
            clearTimeout(p.timer)
            pending.delete(body.id)
            if (body.ok) p.resolve(body.result)
            else p.reject(new ToolError(String(body.error)))
            return
        }

        if (req.url === '/info') {
            sendJson(res, { ok: true })
            const s = sessions.get(body.sid)
            if (s) { s.info = body; s.lastSeen = now() }
            return
        }

        if (req.url === '/bye') {
            sendJson(res, { ok: true })
            dropSession(body.sid, 'closed')
            return
        }

        if (req.url === '/call') {
            const c = body.ctx || { sticky: null, cursors: {} }
            if (!c.who) c.who = 'unnamed client'

            const result = await runTool(body.tool, body.args || {}, c)
            return sendJson(res, { result, ctx: c })
        }

        sendJson(res, { error: 'unknown route' }, 404)
    } catch (e) {
        log('request failed ' + (e.stack || e.message))
        try { sendJson(res, { error: e.message }, 500) } catch {}
    }
}

function startHub() {
    return new Promise(resolve => {
        const server = http.createServer(onRequest)
        server.requestTimeout = 0
        server.keepAliveTimeout = 60000
        server.on('error', e => {
            if (e.code !== 'EADDRINUSE') log('hub error ' + e.message)
            resolve(false)
        })
        server.listen(hubPort, '127.0.0.1', () => {
            isHub = true
            hubStarted = now()
            log(`hub listening on ${hubPort}`)
            loadLaunches()
            loadState()
            installPlugin()
            ensureHelper().catch(e => log(e.message))
            if (useOfficialBridge) setTimeout(() => { try { officialStart().catch(() => {}) } catch (e) { log('official ' + e.message) } }, 1500)
            setInterval(() => {
                for (const [id, j] of jobs) if (j.done && now() - j.finished > jobKeepMs) jobs.delete(id)
                // saved shots + spilled results only need to outlive the session that asked for them
                try {
                    for (const f of fs.readdirSync(outDir)) {
                        const p = path.join(outDir, f)
                        if (now() - fs.statSync(p).mtimeMs > 24 * 3600000) fs.unlinkSync(p)
                    }
                } catch {}
                for (const s of sessions.values()) {
                    if (s.held) continue
                    if (now() - s.lastSeen > sessionTimeoutMs) dropSession(s.sid, 'timed out')
                }
            }, 5000).unref()
            resolve(true)
        })
    })
}

const loadedMtime = fs.statSync(__filename).mtimeMs
function isStale() {
    try { return fs.statSync(__filename).mtimeMs !== loadedMtime } catch { return false }
}

let freshHubSpawned = 0
function spawnFreshHub() {
    if (now() - freshHubSpawned < 15000) return // someone in this process already kicked one off
    freshHubSpawned = now()
    const child = spawn(process.execPath, [__filename, '--hub'], { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
}

function forward(tool, args) {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify({ tool, args, ctx })
        const req = http.request({
            host: '127.0.0.1', port: hubPort, path: '/call', method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        }, res => {
            const chunks = []
            res.on('data', c => chunks.push(c))
            res.on('end', () => {
                try {
                    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
                    if (data.error) return reject(new Error('hub: ' + data.error))
                    if (data.ctx) Object.assign(ctx, data.ctx)
                    resolve(data.result)
                } catch (e) { reject(e) }
            })
        })
        req.on('error', reject)
        req.end(body)
    })
}

async function callTool(name, args) {
    if (!isHub) {
        try {
            return await forward(name, args)
        } catch (e) {
            if (e.code !== 'ECONNREFUSED') throw e
            /*
                a forwarder that's been running for hours has old code loaded. if it became the hub, every
                session would get that old code (happened 2026-11-21). so a stale one starts a fresh hub
                from the file on disk and keeps forwarding to it
            */
            if (isStale()) {
                log('hub is gone and my code is stale, starting a fresh hub instead of taking over')
                spawnFreshHub()
                const back = await waitFor(() => forward(name, args).then(r => ({ r }), () => null), 10000, 300)
                if (back) return back.r
                fail('the hub went away and a fresh one did not come up, run tools/restart_hub.ps1')
            }
            log('hub is gone, taking over')
            isHub = await startHub()
            if (!isHub) return await forward(name, args)
        }
    }
    return runTool(name, args, ctx)
}

// ------ result shaping ------
const text = t => ({ content: [{ type: 'text', text: String(t) }] })

function fmtValue(v) {
    return typeof v === 'string' ? v : JSON.stringify(v)
}

function fmtDescribe(d) {
    if (d.error) return `${d.path}: ${d.error}`
    const lines = [`${d.path} : ${d.class}`]
    for (const k of Object.keys(d.props).sort()) lines.push(`  ${k} = ${fmtValue(d.props[k])}`)
    for (const [k, v] of Object.entries(d.attributes || {})) lines.push(`  @${k} = ${fmtValue(v)}`)
    if (d.tags) lines.push(`  tags: ${d.tags.join(', ')}`)
    if (d.lines) lines.push(`  (${d.lines} lines of source)`)
    lines.push(`  children: ${d.children}`)
    return lines.join('\n')
}

function fmtErrors(errs) {
    if (!errs || !errs.length) return ''
    return `\nerrors:\n  ${errs.join('\n  ')}`
}

function fmtLogs(entries) {
    return entries.map(e => `${e.kind === 'out' ? '' : `[${e.kind}] `}${e.msg}${e.count ? `  (x${e.count})` : ''}`).join('\n')
}

function asList(v) {
    if (v === undefined || v === null) return undefined
    return Array.isArray(v) ? v : [v]
}

// ------ tool handlers ------
async function toolStudios(a, c) {
    const all = groups()
    let wins = []
    try { wins = await listWindows() } catch (e) { log('listWindows ' + e.message) }

    const lines = []
    if (all.length) lines.push('connected:', describeGroups(all))
    else lines.push('no studios connected')

    const claimed = new Set(all.map(g => g.launched?.pid).filter(Boolean))
    const loose = wins.filter(w => !claimed.has(w.pid))
    if (loose.length) lines.push('', 'studio windows:', ...loose.map(w => `pid ${w.pid}  ${w.title}`))
    if (c.sticky) lines.push('', `current default: ${studioIdOf(c.sticky)}`)
    return text(lines.join('\n'))
}

async function toolTree(a, c) {
    const { session } = await resolveTarget(a, c, 'live')
    return text(await call(session, 'tree', { path: a.path, depth: a.depth, max: a.max }))
}

async function toolFind(a, c) {
    const { session } = await resolveTarget(a, c, 'live')
    const r = await call(session, 'find', { root: a.root, name: a.name, class: a.class, tag: a.tag, attribute: a.attribute, exact: a.exact, limit: a.limit })
    if (!r.total) return text('no matches')
    const more = r.total > r.matches.length ? `\n... ${r.total - r.matches.length} more (raise limit)` : ''
    return text(`${r.total} match${r.total === 1 ? '' : 'es'}\n${r.matches.join('\n')}${more}`)
}

async function toolGet(a, c) {
    const paths = asList(a.paths || a.path)
    if (!paths) fail('paths is required')
    const { session } = await resolveTarget(a, c, 'live')
    const r = await call(session, 'get', { paths, props: asList(a.props), all: a.all })
    return text(r.map(fmtDescribe).join('\n\n'))
}

async function toolSet(a, c) {
    let items = a.items
    if (!items) {
        const paths = asList(a.paths || a.path)
        if (!paths || !a.props) fail('pass items, or path(s) + props')
        items = paths.map(p => ({ path: p, props: a.props }))
    }
    const { session } = await resolveTarget(a, c)
    const r = await call(session, 'set', { items })
    return { ...text(`updated ${r.updated}${fmtErrors(r.errors)}`), isError: r.updated === 0 && r.errors.length > 0 }
}

async function toolCreate(a, c) {
    const items = asList(a.items)
    if (!items) fail('items is required')
    const { session } = await resolveTarget(a, c)
    const r = await call(session, 'create', { parent: a.parent || 'Workspace', items }, 60000)
    return { ...text(`created:\n  ${r.created.join('\n  ')}${fmtErrors(r.errors)}`), isError: r.created.length === 0 }
}

async function toolDelete(a, c) {
    const paths = asList(a.paths || a.path)
    if (!paths) fail('paths is required')
    const { session } = await resolveTarget(a, c)
    const r = await call(session, 'delete', { paths })
    return text(`deleted ${r.deleted.length}${fmtErrors(r.errors)}`)
}

async function toolSelect(a, c) {
    const { session } = await resolveTarget(a, c)
    const r = await call(session, 'select', { paths: asList(a.paths) })
    return text(r.length ? r.join('\n') : 'nothing selected')
}

async function toolRead(a, c) {
    const { session } = await resolveTarget(a, c)
    const r = await call(session, 'read', { path: a.path, from: a.from, to: a.to })
    return text(`${r.path} : ${r.class} (${r.lines} lines)\n${r.text}`)
}

async function toolGrep(a, c) {
    if (!a.pattern) fail('pattern is required')
    let re
    try {
        const src = a.literal ? a.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : a.pattern
        re = new RegExp(src, a.ignore_case ? 'i' : '')
    } catch (e) { fail('bad regex: ' + e.message) }

    const { session } = await resolveTarget(a, c)
    const sources = await call(session, 'sources', { root: a.root }, 60000)
    const limit = a.limit || maxGrepHits
    const ctxLines = a.context || 0
    const hits = []
    const files = new Set()
    let total = 0
    for (const [p, src] of sources) {
        const lines = src.split('\n')
        for (let i = 0; i < lines.length; i++) {
            if (!re.test(lines[i])) continue
            total++
            files.add(p)
            if (a.files_only || hits.length >= limit) continue
            if (!ctxLines) {
                hits.push(`${p}:${i + 1}: ${lines[i].trim().slice(0, 240)}`)
                continue
            }
            const block = []
            for (let j = Math.max(0, i - ctxLines); j <= Math.min(lines.length - 1, i + ctxLines); j++) {
                block.push(`${p}:${j + 1}${j === i ? ':' : '-'} ${lines[j].slice(0, 240)}`)
            }
            hits.push(block.join('\n'))
        }
    }
    if (!total) return text(`no matches in ${sources.length} scripts`)
    if (a.files_only) return text([...files].join('\n'))
    const more = total > hits.length ? `\n... ${total - hits.length} more matches` : ''
    return text(`${total} matches in ${files.size} scripts\n${hits.join(ctxLines ? '\n--\n' : '\n')}${more}`)
}

async function waitFor(check, timeoutMs, step = 200) {
    const start = now()
    while (now() - start < timeoutMs) {
        const v = await check()
        if (v) return v
        await sleep(step)
    }
    return null
}

function groupByKey(key) { return groups().find(g => g.key === key) }

async function pidFor(group) {
    if (group.launched && pidAlive(group.launched.pid)) return { pid: group.launched.pid }
    const wins = await listWindows()
    const name = group.place.toLowerCase().replace(/\.rbxlx?$/, '')
    const byTitle = wins.filter(w => w.title.toLowerCase().includes(name))
    if (byTitle.length === 1) return byTitle[0]

    // fall back to the one window nobody else has claimed
    const claimed = new Set(groups().filter(g => g.key !== group.key).map(g => g.launched?.pid).filter(Boolean))
    const loose = wins.filter(w => !claimed.has(w.pid))
    if (loose.length === 1) return loose[0]
    fail(`couldn't work out which Studio window is "${group.place}". Pass pid (see studios).`)
}

async function windowFor(a, c) {
    if (a.pid) {
        const w = (await listWindows()).find(w => w.pid === Number(a.pid))
        if (!w) fail(`no Studio window with pid ${a.pid}`)
        return { win: w, group: null }
    }
    const { group } = await resolveTarget({ ...a, dm: 'edit' }, c)
    let found = await pidFor(group)
    if (!found.hwnd) {
        found = (await listWindows()).find(w => w.pid === found.pid)
        if (!found) fail('that Studio has no visible window')
    }
    return { win: found, group }
}

async function launchStudio(file, argv) {
    const exe = findStudioExe()
    // winhelper's launch sets the startup show state, node's spawn can't
    if (launchMinimized) {
        const pid = Number((await helper(['launch', exe, ...(argv || [file])])).trim())
        log(`launched studio pid ${pid} minimized on ${file}`)
        return pid
    }
    const child = spawn(exe, argv || [file], { detached: true, stdio: 'ignore' })
    child.unref()
    log(`launched studio pid ${child.pid} on ${file}`)
    return child.pid
}

async function toolOpenStudio(a, c) {
    const id = shortId()
    const started = now()
    let file
    let snapshot = null
    let argv = null

    if (a.place_id) {
        /*
            a published place, opened live. team create means edits here are REAL and hit the cloud for
            everyone, so this is for playtesting, not editing. universe_id is optional, studio works it out
        */
        file = `place ${a.place_id}`
        argv = ['-task', 'EditPlace', '-placeId', String(a.place_id)]
        if (a.universe_id) argv.push('-universeId', String(a.universe_id))
    } else if (a.clone) {
        const { session } = await resolveTarget({ studio: a.clone, dm: 'edit' }, c)
        snapshot = await call(session, 'snapshot', {}, 180000)
        file = path.join(placesDir, `clone-${id}.rbxlx`)
        fs.writeFileSync(file, blankPlace(id, false))
    } else if (a.file) {
        const src = resolvePath(a.file, c)
        if (!fs.existsSync(src)) fail(`no such file ${src}`)
        if (a.copy === false) {
            file = src
        } else {
            file = path.join(placesDir, `copy-${id}${path.extname(src)}`)
            fs.copyFileSync(src, file)
        }
    } else {
        file = path.join(placesDir, `blank-${id}.rbxlx`)
        fs.writeFileSync(file, blankPlace(id, a.baseplate !== false))
    }

    const before = new Set(sessions.keys())
    const pid = await launchStudio(file, argv)
    const marked = !a.file && !a.place_id // blank and clone places carry the marker already

    const session = await waitFor(() => {
        for (const s of sessions.values()) {
            if (s.info.role !== 'edit') continue
            if (marked && s.info.launch === id) return s
            if (!marked && !before.has(s.sid) && s.firstSeen >= started) return s
        }
        return null
    }, launchTimeoutMs, 250)
    if (!session) fail(`Studio (pid ${pid}) didn't connect within ${launchTimeoutMs / 1000}s. It may still be loading, or the plugin's HTTP permission prompt needs clicking.`)

    // copies get marked so their play datamodels group with them, the user's own file doesn't get touched
    // never mark a published place, the marker would sync to the cloud for everyone
    if (!marked && a.copy !== false && !a.place_id) {
        await call(session, 'mark', { id }).catch(e => log('mark failed ' + e.message))
        await waitFor(() => session.info.launch === id, 20000)
    }

    // started minimized so it couldn't grab focus, now let it lay out at full size behind everything
    if (launchMinimized) {
        const w = (await listWindows()).find(w => w.pid === pid)
        if (w) {
            const before = await viewOf(session).catch(() => null)
            await helper(['settle', w.hwnd]).catch(e => log('settle failed ' + e.message))
            // the engine picks the new size up a moment later, wait so the first screenshot isn't the tiny one
            await waitFor(async () => {
                const v = await viewOf(session).catch(() => null)
                return v && before && v.w !== before.w
            }, 8000, 250)
        } else log(`settle: no window for pid ${pid} yet`)
    }

    const key = keyOf(session)
    launches[key] = { pid, file, started, id, temp: a.copy !== false && !a.place_id }
    saveLaunches()
    c.sticky = key

    let extra = ''
    if (snapshot) {
        const r = await call(session, 'restore', snapshot, 300000)
        extra = `\ncloned ${snapshot.containers.length} containers${snapshot.terrain ? ' + terrain' : ''}${fmtErrors(r.errors)}`
    }
    const secs = ((now() - started) / 1000).toFixed(1)
    return text(`opened studio ${studioIdOf(key)} (pid ${pid}) in ${secs}s, now the default target\nfile: ${file}${extra}`)
}

async function toolCloseStudio(a, c) {
    const { group } = await resolveTarget({ ...a, dm: 'edit' }, c)
    const l = group.launched
    if (!l && !a.force) fail(`"${group.place}" wasn't opened by open_studio. Pass force:true to kill it anyway (unsaved work is lost).`)
    const { pid } = l || await pidFor(group)
    try { process.kill(pid) } catch (e) { fail(`couldn't kill pid ${pid}: ${e.message}`) }
    for (const d of group.dms) dropSession(d.sid, 'studio closed')
    delete launches[group.key]
    saveLaunches()
    if (c.sticky === group.key) c.sticky = null
    if (l && l.temp && l.file.startsWith(placesDir)) {
        await sleep(1500) // studio holds the file for a moment after dying
        for (const f of [l.file, l.file + '.lock']) { try { fs.unlinkSync(f) } catch {} }
    }
    return text(`closed "${group.place}" (pid ${pid})`)
}

async function toolExportModel(a, c) {
    const paths = asList(a.paths || a.path)
    if (!paths) fail('paths is required')
    let file = resolvePath(a.file, c)
    if (path.extname(file).toLowerCase() !== '.rbxm') file += '.rbxm'
    const { session } = await resolveTarget(a, c)
    const r = await call(session, 'export', { paths }, 120000)
    const buf = Buffer.from(r.data, 'base64')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, buf)
    return text(`exported ${r.count} instance(s), ${(buf.length / 1024).toFixed(1)} KB -> ${file}`)
}

async function toolImportModel(a, c) {
    const file = resolvePath(a.file, c)
    if (!fs.existsSync(file)) fail(`no such file ${file}`)
    const { session } = await resolveTarget(a, c)
    const parent = a.parent || 'Workspace'
    const buf = fs.readFileSync(file)

    // binary goes straight through SerializationService, xml has to go via the content folder
    const isXml = buf.subarray(0, 64).toString('utf8').includes('<roblox ')
    if (!isXml) {
        const r = await call(session, 'import', { parent, data: buf.toString('base64') }, 120000)
        return text(`imported:\n  ${r.join('\n  ')}`)
    }

    const name = `studiomcp-${shortId()}${path.extname(file) || '.rbxmx'}`
    const copies = []
    for (const d of fs.readdirSync(versionsDir)) {
        const content = path.join(versionsDir, d, 'content')
        if (!fs.existsSync(path.join(versionsDir, d, 'RobloxStudioBeta.exe'))) continue
        const dest = path.join(content, name)
        try { fs.copyFileSync(file, dest); copies.push(dest) } catch {}
    }
    try {
        const r = await call(session, 'import', { parent, asset: `rbxasset://${name}` }, 120000)
        return text(`imported:\n  ${r.join('\n  ')}`)
    } finally {
        for (const f of copies) { try { fs.unlinkSync(f) } catch {} }
    }
}

function safeName(n) { return n.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') }

function writeScriptNode(node, dir, stats) {
    const ext = scriptExt[node.class]
    if (node.source !== undefined && !node.children) {
        fs.writeFileSync(path.join(dir, safeName(node.name) + (ext || '.luau')), node.source)
        stats.files++
        return
    }
    const sub = path.join(dir, safeName(node.name))
    fs.mkdirSync(sub, { recursive: true })
    if (node.source !== undefined) {
        fs.writeFileSync(path.join(sub, 'init' + (ext || '.luau')), node.source)
        stats.files++
    } else if (node.class !== 'Folder') {
        fs.writeFileSync(path.join(sub, 'init.meta.json'), JSON.stringify({ className: node.class }))
    }
    const seen = new Set()
    for (const child of node.children || []) {
        const k = child.name.toLowerCase()
        if (seen.has(k)) stats.dupes.push(`${node.name}/${child.name}`)
        seen.add(k)
        writeScriptNode(child, sub, stats)
    }
}

function readScriptDir(dir, name) {
    const node = { name, children: [] }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            node.children.push(readScriptDir(full, entry.name))
            continue
        }
        if (entry.name === 'init.meta.json') {
            try { node.class = JSON.parse(fs.readFileSync(full, 'utf8')).className } catch {}
            continue
        }
        const hit = extClass.find(([ext]) => entry.name.endsWith(ext))
        if (!hit) continue
        const base = entry.name.slice(0, -hit[0].length)
        const source = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n')
        if (base === 'init') {
            node.source = source
            node.class = hit[1]
        } else {
            node.children.push({ name: base, class: hit[1], source })
        }
    }
    if (!node.children.length) delete node.children
    return node
}

async function toolPullScripts(a, c) {
    const dir = resolvePath(a.folder, c)
    const { session } = await resolveTarget(a, c)
    const roots = await call(session, 'pullScripts', { root: a.root }, 120000)
    if (!roots.length) return text('no scripts found')
    const stats = { files: 0, dupes: [] }
    fs.mkdirSync(dir, { recursive: true })
    const manifest = { studio: studioIdOf(c.sticky), roots: [] }
    for (const node of roots) {
        writeScriptNode(node, dir, stats)
        manifest.roots.push({ path: node.path, dir: safeName(node.name) })
    }
    fs.writeFileSync(path.join(dir, 'studiomcp.json'), JSON.stringify(manifest, null, 2))
    const warn = stats.dupes.length ? `\nwarning, duplicate sibling names (only one survives on disk): ${stats.dupes.join(', ')}` : ''
    return text(`wrote ${stats.files} scripts to ${dir}${warn}\nedit them there, then push_scripts with the same folder`)
}

async function toolPushScripts(a, c) {
    const dir = resolvePath(a.folder, c)
    let manifest
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'studiomcp.json'), 'utf8')) } catch {
        fail(`${dir} has no studiomcp.json, pull_scripts into it first`)
    }
    const roots = []
    for (const r of manifest.roots) {
        const full = path.join(dir, r.dir)
        if (!fs.existsSync(full)) continue
        const node = fs.statSync(full).isDirectory() ? readScriptDir(full, r.dir) : null
        if (!node) continue
        node.path = r.path
        roots.push(node)
    }
    const { session } = await resolveTarget(a, c)
    const r = await call(session, 'pushScripts', { roots }, 120000)
    const lines = [`updated ${r.updated.length}, created ${r.created.length}, unchanged ${r.unchanged}`]
    if (r.updated.length) lines.push('updated:', ...r.updated.map(p => '  ' + p))
    if (r.created.length) lines.push('created:', ...r.created.map(p => '  ' + p))
    return text(lines.join('\n'))
}

async function toolBatch(a, c) {
    const calls = asList(a.calls)
    if (!calls || !calls.length) fail('calls is required')
    const content = []
    let anyError = false
    let lastFooter = null
    for (let i = 0; i < calls.length; i++) {
        const { tool, args } = calls[i]
        if (tool === 'batch') fail('no nested batches')
        const r = await runTool(tool, { ...(a.studio ? { studio: a.studio } : {}), ...(args || {}) }, c)
        content.push({ type: 'text', text: `## ${i + 1}. ${tool}${r.isError ? ' (failed)' : ''}` }, ...r.content.filter(x => !x._footer))
        const foot = r.content.find(x => x._footer)
        if (foot) lastFooter = foot
        if (r.isError) {
            anyError = true
            if (a.stop_on_error !== false) {
                content.push({ type: 'text', text: `stopped, ${calls.length - i - 1} call(s) skipped` })
                break
            }
        }
    }
    if (lastFooter) content.push({ type: 'text', text: lastFooter.text })
    return { content, isError: anyError }
}

// ------ status footer ------
function fmtAgo(ms) {
    const s = Math.max(0, Math.round(ms / 1000))
    if (s < 60) return `${s}s`
    if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
    return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}

// one line at the bottom of every studio result, so nobody has to call studios just to know where they are
function statusLine(key, role) {
    const g = groupByKey(key)
    if (!g) return null
    const server = g.dms.find(d => d.info.role === 'server')
    const edit = g.dms.find(d => d.info.role === 'edit')
    if (!server && now() - hubStarted > reconnectGraceMs) delete playState[key] // not while play dms are still reconnecting
    const parts = [`studio ${g.id} "${g.place}"`]
    if (server) {
        const ps = playState[key]
        const by = ps ? ps.by : 'someone outside studiomcp (user?)'
        parts.push(`PLAYING ${fmtAgo(now() - (ps ? ps.started : server.firstSeen))}${ps?.mode === 'run' ? ' (run mode)' : ''}, started by ${by}`)
    } else {
        parts.push('edit mode')
    }
    parts.push(`dm ${role}`)
    const fpsBits = []
    if (!server && edit?.fps !== undefined) fpsBits.push(String(edit.fps))
    if (server?.fps !== undefined) fpsBits.push(`server ${server.fps}`)
    for (const f of Object.values(server?.clientFps || {})) fpsBits.push(`client ${f}`)
    if (fpsBits.length) parts.push(`fps ${fpsBits.join(' / ')}`)
    const cl = claims[key]
    if (cl && cl.until > now()) parts.push(`claimed by ${cl.who}${cl.note ? ` (${cl.note})` : ''}`)
    return '-- ' + parts.join(' | ')
}

function checkClaim(group, c, a) {
    const cl = claims[group.key]
    if (!cl || cl.until <= now() || cl.who === c.who || a.force) return
    fail(`"${group.place}" is claimed by ${cl.who}${cl.note ? ` (${cl.note})` : ''} for another ${fmtAgo(cl.until - now())}. Pass force:true to go ahead anyway.`)
}

// ------ run / wait / sample ------
function codeFrom(a, c) {
    if (a.file) {
        const f = resolvePath(a.file, c)
        if (!fs.existsSync(f)) fail(`no such file ${f}`)
        return fs.readFileSync(f, 'utf8')
    }
    if (!a.code) fail('code (or file) is required')
    return a.code
}

function fmtRunResult(r) {
    const parts = []
    if (r.output) parts.push(r.output)
    if (!r.ok) {
        parts.push('error: ' + r.error)
        return { out: parts.join('\n'), bad: true }
    }
    if (r.returns && r.returns.length) parts.push('=> ' + r.returns.map(v => JSON.stringify(v)).join(', '))
    if (!parts.length) parts.push('ok (no output)')
    return { out: parts.join('\n'), bad: false }
}

function fmtWait(r) {
    if (r.met) return { out: `met after ${r.elapsed}s (${r.polls} checks) => ${JSON.stringify(r.value)}`, bad: false }
    const why = r.lastError ? `\nlast error: ${r.lastError}` : ''
    return { out: `NOT met, timed out after ${r.elapsed}s (${r.polls} checks), last value ${JSON.stringify(r.value ?? null)}${why}`, bad: true }
}

async function toolRun(a, c) {
    const code = codeFrom(a, c)
    const secs = Math.min(a.timeout || callTimeoutMs / 1000, 600)
    const targets = await targetsFor(a, c, 'live')
    const op = a.context === 'game' ? 'runGame' : 'run'
    const results = await Promise.all(targets.map(t =>
        call(t.session, op, { code, timeout: secs, args: a.args, persist: a.persist }, secs * 1000 + 3000).then(r => ({ t, r }), e => ({ t, e }))))

    const parts = []
    let bad = false
    for (const { t, r, e } of results) {
        const label = targets.length > 1 ? `[${t.session.info.role}] ` : ''
        if (e) { parts.push(label + e.message); bad = true; continue }
        const f = fmtRunResult(r)
        parts.push(label + f.out)
        bad = bad || f.bad
    }

    if (a.until && !bad) {
        const t = targets[targets.length - 1]
        const wsecs = Math.min(a.until_timeout || 10, 300)
        const w = fmtWait(await call(t.session, 'waitUntil', { expr: a.until, timeout: wsecs }, wsecs * 1000 + 5000))
        parts.push('until: ' + w.out)
        bad = w.bad
    }
    return { ...text(parts.join('\n')), isError: bad }
}

async function toolWaitUntil(a, c) {
    const expr = a.condition || a.expr
    if (!expr) fail('condition is required')
    const { session } = await resolveTarget(a, c, 'live')
    const secs = Math.min(a.timeout || 10, 300)
    const w = fmtWait(await call(session, 'waitUntil', { expr, timeout: secs, interval: a.interval }, secs * 1000 + 5000))
    return { ...text(w.out), isError: w.bad }
}

async function toolSample(a, c) {
    if (!a.expr) fail('expr is required')
    const { session } = await resolveTarget(a, c, 'live')
    const secs = Math.min(a.seconds || 2, 60)
    const rows = await call(session, 'sample', { expr: a.expr, seconds: secs, hz: a.hz, action: a.action }, secs * 1000 + 10000)

    // runs of the same value collapse into one line, a stationary thing shouldn't cost 100 lines
    const lines = []
    for (let i = 0; i < rows.length; i++) {
        let j = i
        const v = JSON.stringify(rows[i][1])
        while (j + 1 < rows.length && JSON.stringify(rows[j + 1][1]) === v) j++
        const t = j > i ? `${rows[i][0].toFixed(2)}-${rows[j][0].toFixed(2)}` : rows[i][0].toFixed(2)
        lines.push(`${t.padEnd(11)} ${v}${j > i ? `  (x${j - i + 1})` : ''}`)
        i = j
    }
    return text(`${rows.length} samples over ${secs}s\n${lines.join('\n')}`)
}

// ------ play ------
async function toolStartPlay(a, c) {
    const { group, session } = await resolveTarget({ ...a, dm: 'edit' }, c)
    checkClaim(group, c, a)
    const mode = a.mode === 'run' ? 'run' : 'play'
    const need = mode === 'run' ? ['server'] : ['server', 'client']
    const up = () => {
        const g = groupByKey(group.key)
        return g && need.every(r => rolesOf(g).some(x => x.startsWith(r)))
    }

    if (playInflight[group.key]) {
        await playInflight[group.key]
        return text('play was already starting, it is up now')
    }
    if (group.dms.some(d => d.info.role === 'server')) {
        const ps = playState[group.key]
        if (!up()) await waitFor(up, 15000) // client may still be joining
        return text(`already playing${ps ? ` (started by ${ps.by} ${fmtAgo(now() - ps.started)} ago)` : ' (not started through studiomcp)'}`)
    }

    const attempt = (async () => {
        playRequests[group.key] = now()
        await call(session, 'play', { mode })
        const ok = await waitFor(up, playTimeoutMs)
        if (!ok) {
            const g = groupByKey(group.key)
            fail(`play started but only these datamodels connected within ${playTimeoutMs / 1000}s: ${g ? rolesOf(g).join(', ') : 'nothing'}. Check logs on the edit dm.`)
        }
        playState[group.key] = { started: now(), by: c.who, mode }
        for (const d of groupByKey(group.key).dms) {
            if (d.info.role !== 'server') continue
            c.cursors[d.sid] = 0
            c.cursors[d.sid + ':client'] = 0
        }
    })()
    playInflight[group.key] = attempt
    try { await attempt } finally { delete playInflight[group.key] }
    return text(`${mode} running (${need.join(' + ')}). Tools now default to the ${mode === 'run' ? 'server' : 'client'}; stop_play ends it.`)
}

async function toolStopPlay(a, c) {
    const { group } = await resolveTarget({ ...a, dm: 'edit' }, c)
    checkClaim(group, c, a)
    if (playInflight[group.key]) await playInflight[group.key].catch(() => {})
    const server = groupByKey(group.key)?.dms.find(d => d.info.role === 'server')
    if (!server) return text('not playing')

    // a playtest someone else started is theirs to stop
    const ps = playState[group.key]
    if ((!ps || ps.by !== c.who) && !a.force) {
        fail(`this playtest was started by ${ps ? ps.by : 'someone outside studiomcp (probably the user)'}, not you. Pass force:true if you really mean to stop it.`)
    }

    // play dms vanish on stop and take their logs with them, so grab the warnings first
    const tail = []
    const playDms = group.dms.filter(d => d.info.role !== 'edit')
    if (server.info.clients?.length) playDms.push({ sid: server.sid + ':client', info: { ...server.info, role: 'client' }, relayVia: server })
    for (const d of playDms) {
        try {
            const r = await call(d, 'logs', { since: c.cursors[d.sid] || 0, kinds: ['warn', 'error'], limit: 40 }, 5000)
            if (r.entries.length) tail.push(`-- ${d.info.role} warnings/errors --`, fmtLogs(collapseLogs(r.entries)))
        } catch {}
    }
    const attempt = (async () => {
        await call(server, 'stop', {}, 10000).catch(() => {})
        return waitFor(() => {
            const g = groupByKey(group.key)
            return !g || !g.dms.some(d => d.info.role !== 'edit')
        }, 15000)
    })()
    playInflight[group.key] = attempt
    let gone
    try { gone = await attempt } finally { delete playInflight[group.key] }
    delete playState[group.key]
    return text(`${gone ? 'stopped' : 'stop sent, play datamodels still around'}${tail.length ? '\n' + tail.join('\n') : ''}`)
}

// old single tool, kept so older prompts still work
async function toolPlay(a, c) {
    if (a.mode === 'stop') return toolStopPlay(a, c)
    return toolStartPlay(a, c)
}

async function toolClaim(a, c) {
    const { group } = await resolveTarget({ ...a, dm: 'edit' }, c)
    const cur = claims[group.key]
    const live = cur && cur.until > now()
    if (a.release) {
        if (live && cur.who !== c.who && !a.force) fail(`claimed by ${cur.who}, not you (force:true to break it)`)
        delete claims[group.key]
        return text('released')
    }
    if (live && cur.who !== c.who && !a.force) fail(`already claimed by ${cur.who}${cur.note ? ` (${cur.note})` : ''} for another ${fmtAgo(cur.until - now())}`)
    const ms = a.minutes ? a.minutes * 60000 : claimTtlMs
    claims[group.key] = { who: c.who, until: now() + ms, note: a.note }
    return text(`claimed "${group.place}" for ${fmtAgo(ms)} as ${c.who}. Other sessions can still read; start/stop_play and close_studio need force from them.`)
}

// ------ logs ------
function collapseLogs(entries) {
    const out = []
    for (const e of entries) {
        const last = out[out.length - 1]
        if (last && last.msg === e.msg && last.kind === e.kind) { last.count = (last.count || 1) + 1; continue }
        out.push({ ...e })
    }
    return out
}

const logLevels = {
    error: ['error'],
    warn:  ['warn', 'error'],
    info:  ['info', 'warn', 'error'],
    all:   undefined,
}

async function toolLogs(a, c) {
    let re = null
    if (a.pattern) { try { re = new RegExp(a.pattern, 'i') } catch (e) { fail('bad pattern: ' + e.message) } }
    const kinds = a.errors_only ? logLevels.warn : (a.level ? logLevels[a.level] : asList(a.kinds))
    const limit = a.limit || 100
    const targets = await targetsFor(a, c, 'live')
    const parts = []
    for (const { session } of targets) {
        const since = a.all ? 0 : (c.cursors[session.sid] || 0)
        const r = await call(session, 'logs', { since, kinds, filter: a.filter, limit: re ? 3000 : limit, clear: a.clear })
        c.cursors[session.sid] = r.cursor
        let entries = re ? r.entries.filter(e => re.test(e.msg)) : r.entries
        if (entries.length > limit) entries = entries.slice(-limit)
        const label = targets.length > 1 ? `-- ${session.info.role} --\n` : ''
        parts.push(label + (entries.length ? fmtLogs(collapseLogs(entries)) : (since ? 'no new output' : 'output is empty')))
    }
    return text(parts.join('\n'))
}

// ------ screen space ------
/*
    "screen space" = viewport pixels scaled by min(1, maxViewportWidth / viewport width). screenshots
    come out in it and find_gui / click / click_gui all talk in it, so a point read off a screenshot
    can be clicked as-is. gui AbsolutePosition is offset by the topbar inset (58px), the plugin adds
    that back before anything leaves studio.
*/
const screenScale = v => Math.min(1, maxViewportWidth / v.w)

async function viewOf(session) {
    return call(session, 'view', {}, 5000)
}

/*
    quality:"full" pins studio's graphics at level 21 for the shot (the plugin puts it back after). a studio
    in the background renders at ~14 fps so roblox's automatic quality sits at level 1, which drops neon
    glow, light from Light instances, post effects and draw distance: nothing like what a player sees.
    settings() is the whole studio process, so full shots on one studio take turns
*/
const qualityLocks = new Map()
async function withQuality(a, session, fn) {
    if (a.quality !== 'full') return fn(a)
    const key = keyOf(session)
    while (qualityLocks.has(key)) await qualityLocks.get(key)
    let done
    qualityLocks.set(key, new Promise(r => done = r))
    try {
        // a studio opened before plugin 1.2.0 lacks the op in edit (play picks the new one up each start): shoot anyway, say so
        const on = await call(session, 'quality', { on: true }, 5000).then(() => true, e => { log('quality on failed: ' + e.message); return false })
        if (!on) return (await fn({ ...a, quality: 'fast' })) + '\n(full quality unavailable here: this studio has the old plugin in edit until it restarts, playtests have it)'
        await sleep(fullQualitySettleMs)
        return await fn(a)
    } finally {
        await call(session, 'quality', { on: false }, 5000).catch(e => log('quality restore failed: ' + e.message))
        qualityLocks.delete(key)
        done()
    }
}

function qualityNote(a, v) {
    if (a.quality === 'full') return '\nrendered at full quality (level 21, what players on high graphics see)'
    if (v.quality === undefined || v.quality >= lowQualityHint) return ''
    return `\nrendered at roblox auto quality level ${v.quality}/21 (studio in the background, or the playtest only just started): no neon glow / light from lights / post effects. quality:"full" if the look matters`
}

async function toolScreenshot(a, c) {
    let restore = null
    let camSession = null
    const { session } = await resolveTarget(a, c, 'live')
    if (a.focus || a.from || a.cframe) {
        camSession = session
        const r = await call(session, 'camera', { focus: a.focus, from: a.from, at: a.at, cframe: a.cframe })
        restore = r.previous
        await sleep(250) // let a frame or two render
    }

    const keep = c.__t
    const { win } = await windowFor(a, c)
    c.__t = keep
    // image:false keeps the shot out of context (it stays on disk), so it's kept; shown shots get deleted
    const keepFile = a.image === false
    const out = path.join(keepFile ? outDir : os.tmpdir(), `${keepFile ? 'shot' : 'studiomcp-' + process.pid}-${shortId()}.${shotFormat}`)
    if (keepFile) fs.mkdirSync(outDir, { recursive: true })
    try {
        const note = await withQuality(a, session, async q => {
            const v = await viewOf(session)
            if (a.window) {
                const dims = (await helper(['shot', win.hwnd, out, String(a.scale || 0.45)])).trim()
                return `whole window (${dims}), coordinates here are NOT screen space` + qualityNote(q, v)
            }
            if (a.region) {
                // region is screen space [x, y, w, h], cropped from the full-res viewport so small text stays readable
                const s = screenScale(v)
                const [rx, ry, rw, rh] = a.region.map(Number)
                if (!(rw > 0 && rh > 0)) fail('region is [x, y, w, h] in screen space')
                const k = Math.min(1, maxViewportWidth / (rw / s)) // full res, capped at the normal shot width
                const crop = [rx / s, ry / s, rw / s, rh / s].map(n => String(Math.round(n)))
                const dims = (await helper(['shot', win.hwnd, out, String(k), String(v.w), String(v.h), ...crop])).trim()
                const per = (k > 0 ? 1 / k * s : 1).toFixed(3)
                return `region [${rx}, ${ry}, ${rw}, ${rh}] -> ${dims}. back to screen space: x = ${rx} + px * ${per}, y = ${ry} + py * ${per}` + qualityNote(q, v)
            }
            const s = a.max_width ? Math.min(1, a.max_width / v.w) : screenScale(v)
            const dims = (await helper(['shot', win.hwnd, out, String(s), String(v.w), String(v.h)])).trim()
            return `viewport ${v.w}x${v.h} at ${s.toFixed(3)}x -> ${dims}` + (a.max_width ? ' (custom width, not screen space)' : ', screen space: click/find_gui use these pixels') + qualityNote(q, v)
        })
        if (keepFile) return text(`saved ${out} (not shown, Read it if you need to look)\n${note}`)
        const data = fs.readFileSync(out).toString('base64')
        return { content: [{ type: 'image', data, mimeType: shotFormat === 'jpg' ? 'image/jpeg' : 'image/png' }, { type: 'text', text: note }] }
    } finally {
        if (!keepFile) try { fs.unlinkSync(out) } catch {}
        if (restore && camSession && !a.keep_camera) await call(camSession, 'camera', { cframe: restore }).catch(() => {})
    }
}

async function toolFrames(a, c) {
    const { session } = await resolveTarget(a, c, 'live')
    const keep = c.__t
    const { win } = await windowFor(a, c)
    c.__t = keep
    const v = await viewOf(session)
    const count = Math.max(2, Math.min(a.count || 9, 30))
    const ms = Math.max(0, a.interval_ms ?? 100)
    const cols = a.cols || Math.ceil(Math.sqrt(count))
    const s = Math.min(1, (a.frame_width || 320) / v.w)
    const out = path.join(os.tmpdir(), `studiomcp-${process.pid}-${shortId()}.${shotFormat}`)
    try {
        // the action starts inside, after full quality has settled, so the burst doesn't miss its start
        const info = await withQuality(a, session, async q => {
            if (a.action) call(session, 'run', { code: a.action }, 30000).catch(e => log('frames action ' + e.message))
            return (await helper(['burst', win.hwnd, out, String(count), String(ms), String(s), String(cols), String(v.w), String(v.h)])).trim() + qualityNote(q, v)
        })
        const data = fs.readFileSync(out).toString('base64')
        return { content: [{ type: 'image', data, mimeType: shotFormat === 'jpg' ? 'image/jpeg' : 'image/png' }, { type: 'text', text: `${count} frames, ${ms}ms apart, left to right then down: ${info}` }] }
    } finally {
        try { fs.unlinkSync(out) } catch {}
    }
}

// ------ gui + input ------
async function toolFindGui(a, c) {
    if (!a.text && !a.path) fail('pass text or path')
    const { session } = await resolveTarget(a, c, 'live')
    const v = await viewOf(session)
    const s = screenScale(v)
    const list = await call(session, 'findGui', { text: a.text, path: a.path, wait: a.wait, limit: a.limit }, ((a.wait || 0) + 10) * 1000)
    if (!list.length) return { ...text(`no gui matches ${a.text || a.path}${a.wait ? ` after ${a.wait}s` : ''}`), isError: true }
    const px = n => Math.round(n * s)
    const lines = list.map((g, i) => {
        const label = g.text ? ` "${String(g.text).replace(/\s+/g, ' ').slice(0, 60)}"` : ''
        const inBtn = g.button && g.button !== g.path ? `  (inside button ${g.button})` : ''
        return `${i + 1}. ${g.path} : ${g.class}${label}  at (${px(g.x)}, ${px(g.y)}) ${px(g.w)}x${px(g.h)}  ${g.visible ? 'visible' : 'HIDDEN'}${inBtn}`
    })
    return text(`screen space (viewport ${v.w}x${v.h} at ${s.toFixed(3)}x, same as screenshot)\n${lines.join('\n')}`)
}

// real click through SendInput: takes focus for a moment, puts it back. off unless allowRealInput
async function realClick(a, c, session, vx, vy) {
    if (!allowRealInput) fail("real clicks are switched off (they take over the owner's mouse). allowRealInput in server.js turns them back on")
    const keep = c.__t
    const { win } = await windowFor(a, c)
    c.__t = keep
    const v = await viewOf(session)
    const r = (await helper(['click', win.hwnd, String(Math.round(vx)), String(Math.round(vy)), a.button || 'left', String(v.w), String(v.h)])).trim()
    return r ? `(desktop ${r.replace(' ', ',')})` : ''
}

/*
    roblox's own user_mouse_input injects the click inside the engine: the real cursor and focus never
    move (checked by watching the cursor through a click). it only works on a play client, and it wants
    gui space, which is viewport pixels minus the topbar inset
*/
async function engineClick(a, c, session, vx, vy) {
    if (session.info.role !== 'client') fail('clicking needs a running playtest (start_play), it goes through the play client. in edit, use set/run instead')
    const v = await viewOf(session)
    const keep = c.__t
    const r = await runOfficial('user_mouse_input', {
        studio: a.studio,
        datamodel_type: 'Client',
        actions: [{ action: 'mouseButtonClick', mouse_button: a.button || 'left', x: Math.round(vx), y: Math.round(vy - (v.insetY || 0)) }],
    }, c)
    c.__t = keep
    if (r.isError) fail('engine click failed: ' + (r.content[0]?.text || 'no reason given'))
    return '(in-engine, your mouse untouched)'
}

async function toolClickGui(a, c) {
    if (!a.text && !a.path) fail('pass text or path')
    const { session } = await resolveTarget(a, c, 'live')
    const v = await viewOf(session)
    const s = screenScale(v)
    const wait = a.wait ?? 3
    const sel = await call(session, 'guiSelect', { text: a.text, path: a.path, wait }, (wait + 10) * 1000)
    const where = `at (${Math.round(sel.x * s)}, ${Math.round(sel.y * s)})`

    if (sel.noButton || a.real) {
        await call(session, 'guiRelease', {}).catch(() => {})
        const r = a.real && allowRealInput ? await realClick(a, c, session, sel.x, sel.y) : await engineClick(a, c, session, sel.x, sel.y)
        return text(`clicked ${sel.path} ${where} ${r}`)
    }

    // selected via GuiService, now Enter fires Activated without the window needing focus
    const keep = c.__t
    const { win } = await windowFor(a, c)
    c.__t = keep
    try {
        await helper(['key', win.hwnd, 'enter', '60', String(v.w), String(v.h)])
        await sleep(120)
    } finally {
        await call(session, 'guiRelease', {}).catch(() => {})
    }
    return text(`activated ${sel.selected} ${where}${sel.text ? ` "${sel.text}"` : ''} (background: gui selection + Enter)`)
}

async function toolClick(a, c) {
    if (a.text || a.path) return toolClickGui(a, c)
    if (a.x === undefined || a.y === undefined) fail('pass x,y (screen space), or text / path')
    const { session } = await resolveTarget(a, c, 'live')
    const s = screenScale(await viewOf(session))
    const r = a.real && allowRealInput ? await realClick(a, c, session, a.x / s, a.y / s) : await engineClick(a, c, session, a.x / s, a.y / s)
    return text(`clicked (${a.x}, ${a.y}) ${r}`)
}

const keyActions = { tap: null, down: '-1', up: '-2' }

async function toolKey(a, c) {
    const steps = a.sequence ? asList(a.sequence) : [{ key: a.key, hold_ms: a.hold_ms, action: a.action }]
    const { session } = await resolveTarget(a, c, 'live')
    const keep = c.__t
    const { win } = await windowFor(a, c)
    c.__t = keep
    const v = await viewOf(session)
    let freed = ''
    if (a.release_focus !== false && session.info.role === 'client') {
        freed = await call(session, 'releaseFocus', {}, 5000).catch(() => '')
        freed = freed && freed !== 'nothing focused' ? ` (${freed})` : ''
    }
    const done = []
    for (const st of steps) {
        if (st.wait_ms) { await sleep(st.wait_ms); done.push(`wait ${st.wait_ms}ms`); continue }
        if (!st.key) fail('each step needs key (or wait_ms)')
        if (a.focus) {
            if (!allowRealInput) fail('focus:true is switched off (it pulls studio in front of the owner). posted keys work without it; allowRealInput in server.js turns it back on')
            await helper(['keys', win.hwnd, st.key])
            done.push(`${st.key} (focused)`)
            continue
        }
        const action = st.action || 'tap'
        if (!(action in keyActions)) fail('action is tap, down or up')
        const hold = keyActions[action] ?? String(st.hold_ms ?? 50)
        await helper(['key', win.hwnd, st.key, hold, String(v.w), String(v.h)])
        done.push(action === 'tap' ? `${st.key} ${hold}ms` : `${st.key} ${action}`)
    }
    return text(`sent ${done.join(', ')}${freed}`)
}

async function toolMouse(a, c) {
    const { session } = await resolveTarget(a, c, 'live')
    const keep = c.__t
    const { win } = await windowFor(a, c)
    c.__t = keep
    const v = await viewOf(session)
    const hold = String(a.hold_ms ?? 50)
    await helper(['mouse', win.hwnd, a.button || 'left', hold, String(v.w), String(v.h)])
    return text(`posted ${a.button || 'left'} button for ${hold}ms (fires at wherever the game aims; use click for a screen position)`)
}

async function toolWalkTo(a, c) {
    const { session } = await resolveTarget({ ...a, dm: a.dm || 'client' }, c)
    const secs = Math.min(a.timeout || 15, 120)
    const r = await call(session, 'walkTo', { path: a.path, x: a.x, y: a.y, z: a.z, speed: a.speed, timeout: secs }, secs * 1000 + 5000)
    return { ...text(`${r.reached ? 'arrived' : 'did NOT arrive'} after ${r.elapsed}s, at ${JSON.stringify(r.position)}, ${r.distance} studs from the goal`), isError: !r.reached }
}

// ------ scripts: search, edits with closest match, write-through ------
function subsequence(q, s) {
    let i = 0
    for (const ch of s) { if (ch === q[i]) i++; if (i === q.length) return true }
    return false
}

async function toolScriptSearch(a, c) {
    const q = String(a.query || '').toLowerCase()
    if (!q) fail('query is required')
    const { session } = await resolveTarget(a, c)
    const list = await call(session, 'scripts', { root: a.root }, 60000)
    const scored = []
    for (const [full, cls, size] of list) {
        const f = full.toLowerCase()
        const name = f.slice(f.lastIndexOf('.') + 1)
        let score = 0
        if (name === q) score = 100
        else if (name.startsWith(q)) score = 80
        else if (name.includes(q)) score = 60
        else if (f.includes(q)) score = 40
        else if (subsequence(q, name)) score = 25
        else if (subsequence(q, f)) score = 10
        if (score) scored.push([score - f.length / 1000, full, cls, size])
    }
    scored.sort((x, y) => y[0] - x[0])
    const top = scored.slice(0, a.limit || 10)
    if (!top.length) return text(`no script names look like "${a.query}" (${list.length} scripts searched)`)
    return text(top.map(([, full, cls, size]) => `${full} : ${cls} (${size} chars)`).join('\n'))
}

function bigrams(s) {
    const m = new Map()
    for (let i = 0; i < s.length - 1; i++) { const b = s.slice(i, i + 2); m.set(b, (m.get(b) || 0) + 1) }
    return m
}

function dice(x, y) {
    if (x === y) return 1
    if (x.length < 2 || y.length < 2) return 0
    const bx = bigrams(x), by = bigrams(y)
    let hit = 0
    for (const [b, n] of bx) hit += Math.min(n, by.get(b) || 0)
    return (2 * hit) / (x.length - 1 + y.length - 1)
}

function numbered(lines, i, k) {
    return lines.slice(i, i + Math.min(k, 15)).map((l, j) => `${i + j + 1}\t${l}`).join('\n') + (k > 15 ? `\n... (${k - 15} more lines)` : '')
}

// where the edit was probably aimed, so a failed edit costs one retry instead of a re-read
function closestMatch(src, old) {
    const lines = src.split('\n')
    const want = old.split('\n')
    const k = want.length
    const norm = t => t.replace(/\s+/g, ' ').trim()
    const target = norm(old)
    // same tokens, any whitespace between them (tabs vs spaces, different indentation, a missing newline)
    const loose = new RegExp(old.trim().split(/\s+/).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'))
    const hit = target && loose.exec(src)
    if (hit) {
        const at = lineOf(src, hit.index) - 1
        return `\nit matches at line ${at + 1} if whitespace is ignored (indentation, tabs or newlines differ):\n${numbered(lines, at, hit[0].split('\n').length)}`
    }
    const firstIdx = Math.max(0, want.findIndex(l => l.trim()))
    const first = norm(want[firstIdx])
    const cands = lines.map((l, i) => [dice(norm(l), first), i - firstIdx]).filter(x => x[1] >= 0).sort((x, y) => y[0] - x[0]).slice(0, 8)
    let best = null
    for (const [, i] of cands) {
        const sc = dice(norm(lines.slice(i, i + k).join('\n')), target)
        if (!best || sc > best[0]) best = [sc, i]
    }
    if (!best || best[0] < 0.3) return ' Nothing close to it in the script, re-read it with read_script.'
    return `\nclosest match at line ${best[1] + 1} (${Math.round(best[0] * 100)}% similar):\n${numbered(lines, best[1], k)}`
}

function lineOf(src, idx) { return src.slice(0, idx).split('\n').length }

function applyEdits(src, edits) {
    let out = src
    edits.forEach((e, i) => {
        const n = i + 1
        if (typeof e.old !== 'string' || typeof e.new !== 'string') fail(`edit ${n}: needs old and new strings`)
        if (e.old === '') fail(`edit ${n}: old is empty`)
        const first = out.indexOf(e.old)
        if (first < 0) fail(`edit ${n}: old text not found.${closestMatch(out, e.old)}`)
        if (e.all) { out = out.split(e.old).join(e.new); return }
        const second = out.indexOf(e.old, first + 1)
        if (second >= 0) fail(`edit ${n}: old text matches more than once (lines ${lineOf(out, first)} and ${lineOf(out, second)}...), add more context or set all`)
        out = out.slice(0, first) + e.new + out.slice(first + e.old.length)
    })
    return out
}

// a new script with no class given: top level of the server -> Script, client script homes -> LocalScript
function inferClass(p) {
    const parts = p.replace(/^game\./, '').split('.')
    const parent = parts.slice(0, -1).join('.')
    if (parent === 'ServerScriptService') return 'Script'
    if (['StarterPlayer.StarterPlayerScripts', 'StarterPlayer.StarterCharacterScripts', 'ReplicatedFirst', 'StarterGui', 'StarterPack'].includes(parent)) return 'LocalScript'
    return 'ModuleScript'
}

async function toolWrite(a, c) {
    if (a.source === undefined && !a.edits) fail('pass source (whole script) or edits [{old,new}]')
    const { session } = await resolveTarget(a, c)
    let before = null
    try {
        before = await call(session, 'source', { path: a.path })
    } catch (e) {
        if (!/not found/i.test(e.message)) throw e
    }
    if (!before && a.source === undefined) fail(`${a.path} doesn't exist. Pass source (and optionally class) to create it.`)
    const next = a.source !== undefined ? a.source : applyEdits(before.source, asList(a.edits))
    const cls = before ? undefined : (a.class || inferClass(a.path))
    const r = await call(session, 'write', { path: a.path, source: next, class: cls })
    const disk = a.disk !== false && session.info.role === 'edit' ? writeThrough(c, r.path, before ? before.source : null, next, r.class) : ''
    return text(`${r.created ? 'created' : 'wrote'} ${r.path} : ${r.class} (${r.lines} lines)${disk}`)
}

// ------ rojo ------
const rojoPort = 34872
const scriptSuffixes = ['.server.luau', '.client.luau', '.luau', '.server.lua', '.client.lua', '.lua']
const classSuffix = { Script: '.server.luau', LocalScript: '.client.luau', ModuleScript: '.luau' }

function findUp(dir, test, levels = 4) {
    for (let i = 0; i <= levels; i++) {
        const hit = test(dir)
        if (hit) return hit
        const up = path.dirname(dir)
        if (up === dir) break
        dir = up
    }
    return null
}

function rojoProject(c) {
    return findUp(c.cwd || process.cwd(), d => {
        let names = []
        try { names = fs.readdirSync(d) } catch {}
        const proj = names.includes('default.project.json') ? 'default.project.json' : names.find(n => n.endsWith('.project.json'))
        if (!proj) return null
        return { dir: d, project: path.join(d, proj), sourcemap: names.includes('sourcemap.json') ? path.join(d, 'sourcemap.json') : null }
    })
}

const smCache = {}
// sourcemap.json is exact (rojo wrote it), project.json mappings are the fallback for files it doesn't know yet
function sourcemapIndex(proj) {
    if (!proj.sourcemap) return null
    let mt
    try { mt = fs.statSync(proj.sourcemap).mtimeMs } catch { return null }
    const hit = smCache[proj.sourcemap]
    if (hit && hit.mt === mt) return hit.index
    const index = {}
    try {
        const walk = (node, segs) => {
            const file = (node.filePaths || []).find(f => scriptSuffixes.some(x => f.endsWith(x)))
            if (file && segs.length) index[segs.join('.')] = path.resolve(proj.dir, file)
            for (const ch of node.children || []) walk(ch, [...segs, ch.name])
        }
        walk(JSON.parse(fs.readFileSync(proj.sourcemap, 'utf8')), [])
    } catch (e) { log('sourcemap read failed ' + e.message) }
    smCache[proj.sourcemap] = { mt, index }
    return index
}

function projectMappings(proj) {
    const out = []
    try {
        const walk = (node, segs) => {
            if (node.$path) out.push({ inst: segs.join('.'), disk: path.resolve(proj.dir, node.$path) })
            for (const [k, v] of Object.entries(node)) {
                if (!k.startsWith('$') && v && typeof v === 'object') walk(v, [...segs, k])
            }
        }
        walk(JSON.parse(fs.readFileSync(proj.project, 'utf8')).tree, [])
    } catch (e) { log('project read failed ' + e.message) }
    return out.sort((x, y) => y.inst.length - x.inst.length)
}

function mappingFor(proj, instPath) {
    for (const m of projectMappings(proj)) {
        if (instPath === m.inst || instPath.startsWith(m.inst + '.')) return { m, rest: instPath === m.inst ? [] : instPath.slice(m.inst.length + 1).split('.') }
    }
    return null
}

function fileForScript(proj, instPath) {
    const sm = sourcemapIndex(proj)
    if (sm && sm[instPath] && fs.existsSync(sm[instPath])) return sm[instPath]
    const hit = mappingFor(proj, instPath)
    if (!hit) return null
    const { m, rest } = hit
    let st
    try { st = fs.statSync(m.disk) } catch { return null }
    if (st.isFile()) return rest.length ? null : m.disk
    const cands = []
    if (rest.length) cands.push(...scriptSuffixes.map(x => path.join(m.disk, ...rest.slice(0, -1), rest[rest.length - 1] + x)))
    cands.push(...scriptSuffixes.map(x => path.join(m.disk, ...rest, 'init' + x)))
    return cands.find(f => fs.existsSync(f)) || null
}

function newFileFor(proj, instPath, cls) {
    const hit = mappingFor(proj, instPath)
    if (!hit || !hit.rest.length) return null
    const dir = path.join(hit.m.disk, ...hit.rest.slice(0, -1))
    try { if (!fs.statSync(dir).isDirectory()) return null } catch { return null }
    return path.join(dir, hit.rest[hit.rest.length - 1] + (classSuffix[cls] || '.luau'))
}

const lf = t => t.replace(/\r\n/g, '\n')

function writeThrough(c, instPath, before, next, cls) {
    const proj = rojoProject(c)
    if (!proj) return ''
    const rel = f => path.relative(proj.dir, f)
    let file = fileForScript(proj, instPath)
    if (!file) {
        if (before !== null) return '' // existing script that rojo doesn't manage
        file = newFileFor(proj, instPath, cls)
        if (!file) return ''
        fs.writeFileSync(file, next)
        return `\ndisk: created ${rel(file)}`
    }
    const raw = fs.readFileSync(file, 'utf8')
    const disk = lf(raw)
    if (disk === lf(next)) return `\ndisk: ${rel(file)} already matches`
    // disk moved on its own (rojo disconnected, someone edited the file): don't stomp it
    if (before !== null && disk !== lf(before)) return `\ndisk: NOT written, ${rel(file)} already differed from Studio before this edit (drift). See diff_script.`
    fs.writeFileSync(file, raw.includes('\r\n') ? next.replace(/\r?\n/g, '\r\n') : next)
    return `\ndisk: wrote ${rel(file)}`
}

// line diff: trim the common ends, LCS the middle, print changes with a little context
function lineDiff(aText, bText, ctxLines = 2, maxOut = 150) {
    const A = lf(aText).split('\n'), B = lf(bText).split('\n')
    let pre = 0
    while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++
    let suf = 0
    while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++
    const a = A.slice(pre, A.length - suf), b = B.slice(pre, B.length - suf)
    const n = a.length, m = b.length
    const ops = []
    if (n * m <= 4e6) {
        const dp = new Int32Array((n + 1) * (m + 1))
        for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
            dp[i * (m + 1) + j] = a[i] === b[j] ? dp[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1])
        }
        let i = 0, j = 0
        while (i < n || j < m) {
            if (i < n && j < m && a[i] === b[j]) { ops.push([' ', pre + i + 1, a[i]]); i++; j++ }
            else if (i < n && (j >= m || dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1])) { ops.push(['-', pre + i + 1, a[i]]); i++ }
            else { ops.push(['+', pre + j + 1, b[j]]); j++ }
        }
    } else {
        for (let i = 0; i < n; i++) ops.push(['-', pre + i + 1, a[i]])
        for (let j = 0; j < m; j++) ops.push(['+', pre + j + 1, b[j]])
    }
    const show = new Array(ops.length).fill(false)
    ops.forEach((o, i) => { if (o[0] !== ' ') for (let k = Math.max(0, i - ctxLines); k <= Math.min(ops.length - 1, i + ctxLines); k++) show[k] = true })
    const out = []
    let gap = true
    for (let i = 0; i < ops.length; i++) {
        if (!show[i]) { gap = true; continue }
        if (gap) out.push(`@@ line ${ops[i][1]}`)
        gap = false
        out.push(`${ops[i][0]}${String(ops[i][1]).padStart(5)}  ${ops[i][2]}`)
    }
    const changed = ops.filter(o => o[0] !== ' ').length
    if (out.length > maxOut) return `${changed} changed lines, first ${maxOut} shown\n` + out.slice(0, maxOut).join('\n')
    return `${changed} changed lines\n` + out.join('\n')
}

async function toolDiffScript(a, c) {
    const proj = rojoProject(c)
    if (!proj) fail(`no *.project.json found from ${c.cwd}`)
    const paths = asList(a.paths || a.path)
    if (!paths) fail('path is required')
    const { session } = await resolveTarget(a, c)
    const parts = []
    for (const p of paths) {
        let st
        try { st = await call(session, 'source', { path: p }) } catch (e) { parts.push(`${p}: ${e.message}`); continue }
        const file = fileForScript(proj, st.path)
        if (!file) { parts.push(`${st.path}: not mapped to a file by ${path.basename(proj.project)}`); continue }
        const disk = fs.readFileSync(file, 'utf8')
        const rel = path.relative(proj.dir, file)
        if (lf(disk) === lf(st.source)) { parts.push(`${st.path} == ${rel} (in sync)`); continue }
        parts.push(`${st.path} vs ${rel}  (- studio, + disk)\n${lineDiff(st.source, disk)}`)
    }
    return text(parts.join('\n\n'))
}

function httpGetJson(url, timeoutMs) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { timeout: timeoutMs }, res => {
            const chunks = []
            res.on('data', d => chunks.push(d))
            res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (e) { reject(e) } })
        })
        req.on('timeout', () => req.destroy(new Error('timeout')))
        req.on('error', reject)
    })
}

const lockCode = clear => `
local l = game:GetService("ServerStorage"):FindFirstChild("__Rojo_SessionLock")
if not l then return nil end
local t = {class = l.ClassName, attributes = l:GetAttributes()}
pcall(function() t.value = tostring(l.Value) end)
${clear ? 'l:Destroy() t.cleared = true' : ''}
return t`

async function toolRojoStatus(a, c) {
    const lines = []
    const proj = rojoProject(c)
    lines.push(proj ? `project: ${proj.project}${proj.sourcemap ? ' (+ sourcemap.json)' : ''}` : `project: none found from ${c.cwd}`)

    const serve = await httpGetJson(`http://127.0.0.1:${rojoPort}/api/rojo`, 1500).catch(() => null)
    lines.push(serve ? `rojo serve: running on ${rojoPort} (${serve.projectName || '?'}, v${serve.serverVersion || '?'}, session ${String(serve.sessionId || '?').slice(0, 8)})` : `rojo serve: not answering on ${rojoPort}`)

    const { session } = await resolveTarget(a, c)
    const lr = await call(session, 'run', { code: lockCode(a.clear_lock) })
    const got = lr.ok ? lr.returns?.[0] : null
    const lock = got && typeof got === 'object' ? got : null // a nil return encodes as "nil"
    if (!lock) lines.push('session lock: none (no ServerStorage.__Rojo_SessionLock)')
    else lines.push(`session lock: ${lock.class}${lock.value ? ` value=${lock.value}` : ''}${Object.keys(lock.attributes || {}).length ? ' ' + JSON.stringify(lock.attributes) : ''}${lock.cleared ? '  -> CLEARED' : '  (stale after a crash? clear_lock:true removes it)'}`)

    if (!proj || a.scan === false) return text(lines.join('\n'))

    // the real question is "does studio match disk", so check every mapped script
    const roots = [...new Set(projectMappings(proj).map(m => m.inst))]
    let same = 0
    const differ = [], studioOnly = []
    for (const root of roots) {
        let srcs
        try { srcs = await call(session, 'sources', { root }, 60000) } catch { continue }
        for (const [p, src] of srcs) {
            const file = fileForScript(proj, p)
            if (!file) { studioOnly.push(p); continue }
            if (lf(fs.readFileSync(file, 'utf8')) === lf(src)) same++
            else differ.push(`${p}  <->  ${path.relative(proj.dir, file)}`)
        }
    }
    lines.push(`drift: ${same} in sync, ${differ.length} differ, ${studioOnly.length} studio-only`)
    if (differ.length) lines.push('differ (diff_script shows how):', ...differ.slice(0, 40).map(x => '  ' + x), ...(differ.length > 40 ? [`  ... ${differ.length - 40} more`] : []))
    if (studioOnly.length && a.verbose) lines.push('studio-only:', ...studioOnly.slice(0, 40).map(x => '  ' + x))
    return text(lines.join('\n'))
}

// ------ macros ------
/*
    a macro is a .luau file in <project>/.studiomcp/macros. optional header lines:
        --! dm=client context=game timeout=20
        --! desc: what it does
        --! args: name (string), on (bool)
    the file runs like run's code, with the caller's args as the table `args`.
*/
function macroDirs(c) {
    const dirs = []
    const found = findUp(c.cwd || process.cwd(), d => {
        const m = path.join(d, '.studiomcp', 'macros')
        return fs.existsSync(m) ? m : null
    })
    if (found) dirs.push(found)
    const builtin = path.join(rootDir, 'macros')
    if (fs.existsSync(builtin)) dirs.push(builtin)
    return dirs
}

function loadMacros(c) {
    const out = []
    const seen = new Set()
    for (const dir of macroDirs(c)) {
        for (const f of fs.readdirSync(dir)) {
            if (!/\.luau?$/.test(f)) continue
            const name = f.replace(/\.luau?$/, '')
            if (seen.has(name)) continue
            seen.add(name)
            const file = path.join(dir, f)
            const m = { name, file, dm: undefined, context: undefined, timeout: undefined, desc: '', args: '' }
            for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
                if (!line.startsWith('--!')) break
                const body = line.slice(3).trim()
                if (body.startsWith('desc:')) { m.desc = body.slice(5).trim(); continue }
                if (body.startsWith('args:')) { m.args = body.slice(5).trim(); continue }
                for (const [, k, v] of body.matchAll(/(\w+)=(\S+)/g)) m[k] = k === 'timeout' ? Number(v) : v
            }
            out.push(m)
        }
    }
    return out
}

async function toolMacro(a, c) {
    const all = loadMacros(c)
    const listing = () => all.map(m => `${m.name}${m.args ? ` (${m.args})` : ''}  [${m.dm || 'live'}${m.context === 'game' ? ', game' : ''}]  ${m.desc}`).join('\n')
    if (!a.name) return text(all.length ? listing() : `no macros (put .luau files in <project>/.studiomcp/macros)`)
    const m = all.find(x => x.name === a.name)
    if (!m) fail(`no macro "${a.name}". Have:\n${listing()}`)
    return toolRun({ studio: a.studio, player: a.player, file: m.file, dm: a.dm || m.dm, context: m.context, timeout: a.timeout || m.timeout, args: a.args || {} }, c)
}

// ------ async jobs ------
function startJob(name, args, c) {
    const id = shortId()
    const job = { id, tool: name, started: now(), done: false, result: null }
    jobs.set(id, job)
    runTool(name, { ...args, async: false }, c).then(r => { job.result = r; job.done = true; job.finished = now() })
    return text(`started job ${id} (${name}). Check it with job {id:"${id}", wait:30}.`)
}

async function toolJob(a, c) {
    if (!a.id) {
        if (!jobs.size) return text('no jobs')
        return text([...jobs.values()].map(j => `${j.id}  ${j.tool}  ${j.done ? `done in ${fmtAgo(j.finished - j.started)}` : `running ${fmtAgo(now() - j.started)}`}`).join('\n'))
    }
    const j = jobs.get(a.id)
    if (!j) fail(`no job ${a.id} (finished jobs are kept ${jobKeepMs / 60000} min)`)
    if (!j.done && a.wait) await waitFor(() => j.done, Math.min(a.wait, 600) * 1000, 100)
    if (!j.done) return text(`job ${j.id} (${j.tool}) still running, ${fmtAgo(now() - j.started)} so far`)
    return { ...j.result, content: [{ type: 'text', text: `job ${j.id} (${j.tool}) finished in ${fmtAgo(j.finished - j.started)}` }, ...j.result.content] }
}

// ------ roblox's own mcp, for what a plugin can't reach (ai generation, store, docs) ------
let official = null

function officialExe() {
    const bat = path.join(robloxDir, 'mcp.bat')
    try {
        const m = fs.readFileSync(bat, 'utf8').match(/"([^"]+StudioMCP\.exe)"/i)
        if (m && fs.existsSync(m[1])) return { cmd: m[1], args: [] }
    } catch {}
    // the bat's own path went stale after a studio update, newest version folder wins
    let best = null
    try {
        for (const d of fs.readdirSync(versionsDir)) {
            const exe = path.join(versionsDir, d, 'StudioMCP.exe')
            try { const t = fs.statSync(exe).mtimeMs; if (!best || t > best.t) best = { cmd: exe, args: [], t } } catch {}
        }
    } catch {}
    if (best) return best
    if (fs.existsSync(bat)) return { cmd: 'cmd.exe', args: ['/c', bat] }
    fail("Roblox's StudioMCP.exe isn't installed (no %LOCALAPPDATA%\\Roblox\\mcp.bat)")
}

function officialRpc(method, params, timeoutMs) {
    const o = official
    return new Promise((resolve, reject) => {
        if (!o || o.dead) return reject(new ToolError("Roblox's MCP process isn't running"))
        const id = ++o.n
        const timer = setTimeout(() => { o.pending.delete(id); reject(new ToolError(`Roblox's MCP didn't answer ${method} within ${Math.round(timeoutMs / 1000)}s`)) }, timeoutMs)
        o.pending.set(id, { resolve, reject, timer })
        o.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
}

function officialStart() {
    if (official && !official.dead) return official.ready
    const { cmd, args } = officialExe()
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const o = { proc, pending: new Map(), buf: '', n: 0, dead: false, tools: null }
    official = o
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', d => {
        o.buf += d
        let i
        while ((i = o.buf.indexOf('\n')) >= 0) {
            const line = o.buf.slice(0, i).trim()
            o.buf = o.buf.slice(i + 1)
            if (!line) continue
            let m
            try { m = JSON.parse(line) } catch { continue }
            const p = o.pending.get(m.id)
            if (!p) continue
            o.pending.delete(m.id)
            clearTimeout(p.timer)
            if (m.error) p.reject(new ToolError('Roblox MCP: ' + (m.error.message || JSON.stringify(m.error))))
            else p.resolve(m.result)
        }
    })
    proc.stderr.on('data', d => log('official: ' + String(d).trim().slice(0, 300)))
    proc.on('error', e => log('official spawn failed ' + e.message))
    proc.on('exit', code => {
        o.dead = true
        for (const p of o.pending.values()) { clearTimeout(p.timer); p.reject(new ToolError(`Roblox's MCP exited (${code})`)) }
        o.pending.clear()
        log(`official mcp exited ${code}`)
    })
    o.ready = (async () => {
        await officialRpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'studiomcp-hub', version: serverVersion } }, 20000)
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
        const list = await officialRpc('tools/list', {}, 20000)
        o.tools = list.tools
        try {
            const fresh = JSON.stringify(list.tools, null, 1)
            let cur = null
            try { cur = fs.readFileSync(officialToolsFile, 'utf8') } catch {}
            if (cur !== fresh) { fs.writeFileSync(officialToolsFile, fresh); log('official tool list cached') }
        } catch {}
        log(`official mcp ready, ${list.tools.length} tools`)
    })()
    o.ready.catch(e => { log('official start failed ' + e.message); o.dead = true; try { proc.kill() } catch {} })
    return o.ready
}

const normPlace = x => String(x || '').toLowerCase().replace(/\.rbxlx?$/, '')

// our studio ids are ours, roblox's are guids: match by placeId, then file, then name
async function officialStudioId(a, c) {
    if (a.roblox_studio_id) return a.roblox_studio_id
    await officialStart()
    const r = await officialRpc('tools/call', { name: 'list_roblox_studios', arguments: {} }, 20000)
    let list = []
    try { list = JSON.parse(r.content[0].text).studios || [] } catch {}
    if (!list.length) fail("Roblox's MCP sees no Studio. In Studio: File > Studio Settings, search \"MCP\" and turn the Studio MCP server on.")

    let group = null
    try { group = (await resolveTarget({ studio: a.studio, dm: 'edit' }, c)).group } catch {}
    if (group) {
        let hits = []
        if (group.placeId) hits = list.filter(s => s.placeId === group.placeId)
        if (!hits.length && group.launched?.file) hits = list.filter(s => normPlace(s.file) === normPlace(path.basename(group.launched.file)))
        if (!hits.length) hits = list.filter(s => normPlace(s.file) === normPlace(group.place) || normPlace(s.name) === normPlace(group.place))
        if (hits.length === 1) return hits[0].id
    }
    if (list.length === 1) return list[0].id
    fail(`couldn't match this studio to one of Roblox's, pass roblox_studio_id:\n${list.map(s => `${s.id}  ${s.name}${s.file ? ` (${s.file})` : ''}  ${s.mode}`).join('\n')}`)
}

async function runOfficial(name, a, c) {
    if (!useOfficialBridge) fail('the Roblox MCP bridge is switched off (useOfficialBridge in server.js)')
    const id = await officialStudioId(a, c)
    const args = { ...a }
    delete args.studio
    delete args.roblox_studio_id
    delete args.async
    args.studio_id = id
    const r = await officialRpc('tools/call', { name, arguments: args }, officialCallTimeoutMs)
    return { content: r.content || [], isError: !!r.isError }
}

async function toolSave(a, c) {
    // roblox's save_place does cloud places too and never opens a dialog; ctrl+s is the fallback
    if (useOfficialBridge && !a.pid && !a.keys) {
        try {
            const r = await runOfficial('save_place', { studio: a.studio, notes: a.notes }, c)
            if (!r.isError) return r
            log('official save failed: ' + JSON.stringify(r.content).slice(0, 200))
        } catch (e) { log('official save unavailable: ' + e.message) }
    }
    if (!allowRealInput) fail('save_place failed and the Ctrl+S fallback is switched off (it pulls studio in front of the owner). ask the owner to save, or set allowRealInput in server.js')
    const { win } = await windowFor(a, c)
    await helper(['keys', win.hwnd, 'ctrl+s'])
    return text(`sent Ctrl+S to ${win.title}`)
}

// ------ tool table ------
const target = {
    studio: { type: 'string', description: 'studio id, place name or pid (optional when only one is open, or to reuse the last one)' },
    dm: { type: 'string', enum: ['live', 'edit', 'server', 'client'], description: 'datamodel. live = the client while playing, edit otherwise' },
    player: { type: 'string', description: 'which play client when there are several' },
}
const editTarget = { studio: target.studio }
const runTarget = { ...target, dm: { ...target.dm, enum: ['live', 'edit', 'server', 'client', 'both'], description: 'default live (client while playing, else edit); both = server and client side by side' } }
const str = description => ({ type: 'string', description })
const num = description => ({ type: 'number', description })
const bool = description => ({ type: 'boolean', description })
const strList = description => ({ type: 'array', items: { type: 'string' }, description })
const point = description => ({ type: 'array', items: { type: 'number' }, description })
const qualityProp = { type: 'string', enum: ['fast', 'full'], description: 'fast (default) = as studio renders it now, low quality while it is in the background. full = maxes the graphics for the shot (neon glow, lit lights, post effects, draw distance, like a player on high), ~1s slower, then puts it back' }
const editList = { type: 'array', items: { type: 'object', properties: { old: { type: 'string' }, new: { type: 'string' }, all: { type: 'boolean' } }, required: ['old', 'new'] } }

const tools = [
    {
        name: 'studios', run: toolStudios,
        description: 'List connected Studios (id, place, which datamodels are live) and any Studio windows.',
        props: {},
    },
    {
        name: 'run', run: toolRun,
        description: 'Run Luau and return print output + return values. Default dm is live (the play client while playing, else edit). context:"game" runs it as a real Script/LocalScript so require() returns the SAME module tables the game uses (drive the running game: Weapons.Fire(...)); the default plugin context gets its own module copies. until: a condition to wait for afterwards. Shortcuts in code: player, char, hum, root, gui; args holds the args you pass.',
        props: {
            code: str('Luau source'), file: str('read the code from this file instead'), context: { type: 'string', enum: ['plugin', 'game'], description: 'plugin (default) or game' },
            args: { type: 'object', description: 'value available as `args` in the code' }, until: str('after running, wait until this expression is truthy'),
            until_timeout: num('seconds for until, default 10'), timeout: num('seconds, default 30, max 600'), async: bool('return a job id at once, collect with job'),
            persist: bool('context game: leave the script running so connections it made (listeners, hooks) stay alive until play stops'), ...runTarget,
        },
    },
    {
        name: 'wait_until', run: toolWaitUntil,
        description: 'Poll a Luau expression inside Studio every frame until it is truthy, then return its value. One call instead of a sleep/check loop. Errors while polling count as not yet. Example: char and char:GetAttribute("Ready").',
        props: { condition: str('Luau expression, or a block with its own return'), timeout: num('seconds, default 10, max 300'), interval: num('seconds between checks, default every frame'), ...target },
        required: ['condition'],
    },
    {
        name: 'sample', run: toolSample,
        description: 'Record a Luau expression over time: returns [t, value] rows (identical runs collapsed). action runs at t=0, so you can e.g. jump and watch root.Position.Y.',
        props: { expr: str('Luau expression'), seconds: num('default 2, max 60'), hz: num('samples per second, default 10, max 60'), action: str('Luau to start at t=0'), ...target },
        required: ['expr'],
    },
    {
        name: 'tree', run: toolTree,
        description: 'Show the instance hierarchy under a path as an indented "Name : Class" list. Scripts show line counts, [+N] marks unexpanded children.',
        props: { path: str('root path, default the main game services'), depth: num('levels to expand, default 2'), max: num('children listed per instance, default 60'), ...target },
    },
    {
        name: 'find', run: toolFind,
        description: 'Find instances by name substring, class (IsA), tag or attribute.',
        props: {
            root: str('search under this path, default whole game'), name: str('name contains (case-insensitive)'), exact: bool('name must match exactly'),
            class: str('IsA class, e.g. BasePart'), tag: str('CollectionService tag'), attribute: str('has this attribute'), limit: num('default 100'), ...target,
        },
    },
    {
        name: 'get', run: toolGet,
        description: 'Inspect instances: properties that differ from a fresh instance (all:true for every one), attributes, tags, child count.',
        props: { paths: strList('instance paths'), props: strList('only these properties'), all: bool('every readable property'), ...target },
        required: ['paths'],
    },
    {
        name: 'set', run: toolSet,
        description: 'Set properties/attributes. Either items [{path, props}] or path(s) + props applied to each. See value formats in the server instructions.',
        props: {
            items: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, props: { type: 'object' } } }, description: '[{path, props}]' },
            paths: strList('paths that all get the same props'), props: { type: 'object', description: '{Prop: value, "@Attr": value, "$tags": [..]}' }, ...target,
        },
    },
    {
        name: 'create', run: toolCreate,
        description: 'Create instances from a spec tree. Each item: {class, name, props, children:[...]} or {clone: "path", name, props} to copy an existing one.',
        props: { parent: str('parent path, default Workspace'), items: { type: 'array', items: { type: 'object' }, description: 'instance specs' }, ...target },
        required: ['items'],
    },
    {
        name: 'delete', run: toolDelete,
        description: 'Delete instances (undoable with Ctrl+Z).',
        props: { paths: strList('instance paths'), ...target },
        required: ['paths'],
    },
    {
        name: 'select', run: toolSelect,
        description: 'Get the Studio selection, or set it by passing paths.',
        props: { paths: strList('select these'), ...target },
    },
    {
        name: 'read_script', run: toolRead,
        description: 'Read a script with line numbers (includes unsaved editor changes).',
        props: { path: str('script path'), from: num('first line'), to: num('last line'), ...target },
        required: ['path'],
    },
    {
        name: 'write_script', run: toolWrite,
        description: 'Change a script: source replaces everything (and creates the script if missing; class inferred from where it goes unless given), or edits [{old, new, all?}] does exact find/replace. A failed edit reports the closest match and its line. In a Rojo project the mapped file on disk is patched too (disk:false to skip); if disk had already drifted from Studio it is left alone and you are told.',
        props: { path: str('script path'), source: str('full new source'), edits: editList, class: str('Script / LocalScript / ModuleScript when creating'), disk: bool('also write the Rojo-mapped file, default true'), ...editTarget },
        required: ['path'],
    },
    {
        name: 'script_search', run: toolScriptSearch,
        description: 'Find scripts by name (fuzzy). Returns full paths, class and size.',
        props: { query: str('part of a script name'), root: str('only under this path'), limit: num('default 10'), ...editTarget },
        required: ['query'],
    },
    {
        name: 'grep', run: toolGrep,
        description: 'Search all script sources with a JavaScript regex. Returns path:line: text.',
        props: {
            pattern: str('regex'), root: str('only scripts under this path'), literal: bool('treat pattern as plain text'), ignore_case: bool(''),
            context: num('lines of context around hits'), files_only: bool('just list matching scripts'), limit: num(`max hits listed, default ${maxGrepHits}`), ...target,
        },
        required: ['pattern'],
    },
    {
        name: 'diff_script', run: toolDiffScript,
        description: 'Compare a script in Studio against its file on disk (Rojo mapping from sourcemap.json / *.project.json in the working folder).',
        props: { paths: strList('script paths'), ...editTarget },
        required: ['paths'],
    },
    {
        name: 'rojo_status', run: toolRojoStatus,
        description: 'Rojo health: is rojo serve up, is there a ServerStorage.__Rojo_SessionLock (clear_lock:true deletes a stale one), and a drift scan of every mapped script (Studio vs disk).',
        props: { clear_lock: bool('delete the session lock'), scan: bool('drift scan, default true'), verbose: bool('also list studio-only scripts'), ...editTarget },
    },
    {
        name: 'logs', run: toolLogs,
        description: 'Console output, only what is new since your last logs call unless all:true. Default dm live; dm:"both" shows server and client.',
        props: {
            level: { type: 'string', enum: ['error', 'warn', 'info', 'all'], description: 'minimum level (warn = warnings + errors)' }, pattern: str('JS regex, case-insensitive'),
            filter: str('plain substring'), all: bool('ignore the cursor and show the recent tail'), errors_only: bool('same as level warn'), kinds: strList('out, info, warn, error'),
            limit: num('default 100'), clear: bool('empty the buffer afterwards'), ...runTarget,
        },
    },
    {
        name: 'start_play', run: toolStartPlay,
        description: 'Start a playtest and wait until its datamodels are connected. Safe to repeat: already playing or already starting just returns. mode run = server only.',
        props: { mode: { type: 'string', enum: ['play', 'run'] }, force: bool("ignore another session's claim"), ...editTarget },
    },
    {
        name: 'stop_play', run: toolStopPlay,
        description: 'Stop the playtest and return its warnings/errors before they vanish. Safe to repeat. Refuses to stop a playtest someone else (the user, another session) started unless force:true.',
        props: { force: bool('stop it even though you did not start it'), ...editTarget },
    },
    {
        name: 'screenshot', run: toolScreenshot,
        description: 'Capture the 3D viewport (works with Studio unfocused, covered or minimized). Image pixels are "screen space", the same coordinates find_gui returns and click takes. Every image stays in your context for the rest of the session, so check numbers with run/find_gui when that answers it, use region to look at one part sharply, and image:false to just save a file. Studio in the background renders at low graphics quality: fine for UI, positions and "is it there", but judge lighting, neon, VFX or how a map looks with quality:"full". Optionally aim the camera first (focus a Model/Part, or from+at), it is put back afterwards. window:true grabs the whole Studio window instead.',
        props: {
            focus: str('frame this Model/BasePart'), from: point('camera position'), at: point('look at'), keep_camera: bool('leave the camera where it was moved'),
            region: { type: 'array', items: { type: 'number' }, description: 'screen-space [x, y, w, h] to crop, at full sharpness (cheaper than a whole shot)' },
            image: bool('false = save to a file and return the path, no image in context'),
            quality: qualityProp,
            window: bool('whole Studio window'), max_width: num('custom image width (then not screen space)'), pid: num('capture a specific Studio window'), ...target,
        },
    },
    {
        name: 'frames', run: toolFrames,
        description: 'Motion check without video: grab count viewport frames interval_ms apart into one labelled contact sheet. action runs at t=0.',
        props: { count: num('frames, default 9, max 30'), interval_ms: num('default 100'), cols: num('sheet columns'), frame_width: num('px per frame, default 320'), action: str('Luau to start with the first frame'), quality: qualityProp, ...target },
    },
    {
        name: 'find_gui', run: toolFindGui,
        description: 'Find GUI elements by visible text/name (or a path) and return their centre, size (screen space) and whether they are really visible. wait: seconds to wait for it to appear. A ScreenGui path lists its buttons.',
        props: { text: str('text or name to look for'), path: str('exact path, e.g. PlayerGui.Main.Play'), wait: num('seconds to wait for it'), limit: num('default 20'), ...target },
    },
    {
        name: 'click_gui', run: toolClickGui,
        description: 'Click a GUI button by text or path without stealing focus (GUI selection + Enter fires Activated even when Studio is unfocused or the mouse is locked). Waits up to wait seconds for it to show. Non-buttons, or real:true, get a real mouse click.',
        props: { text: str('button text or name'), path: str('button path'), wait: num('seconds to wait for it, default 3'), real: bool('real mouse click instead'), ...target },
    },
    {
        name: 'click', run: toolClick,
        description: "Click at x,y in screen space (the screenshot's pixels) with a real mouse click (takes focus for a moment), or pass text/path to click a GUI button (same as click_gui).",
        props: { x: num('screen space x'), y: num('screen space y'), button: { type: 'string', enum: ['left', 'right'] }, text: str('click this GUI text'), path: str('click this GUI path'), wait: num('seconds to wait for the GUI'), ...target },
    },
    {
        name: 'key', run: toolKey,
        description: "Press keys in the Studio window without taking focus (posted to the window: UserInputService and ContextActionService see them even minimized). key like \"e\", \"space\", \"shift+w\", \"f1\"; action tap (hold_ms) / down / up. sequence [{key, hold_ms, action} | {wait_ms}] for combos. A focused TextBox (chat) is released first. Default character movement ignores posted keys, use walk_to or the game's own input hooks for that. focus:true sends real keystrokes instead.",
        props: {
            key: str('key or combo'), hold_ms: num('tap length, default 50'), action: { type: 'string', enum: ['tap', 'down', 'up'] },
            sequence: { type: 'array', items: { type: 'object' }, description: '[{key, hold_ms, action} or {wait_ms}]' }, release_focus: bool('default true'), focus: bool('real keystrokes, takes focus'), ...target,
        },
    },
    {
        name: 'mouse', run: toolMouse,
        description: 'Hold/press a mouse button without taking focus (fires wherever the game aims, works through first-person mouse lock). For a screen position use click.',
        props: { button: { type: 'string', enum: ['left', 'right'] }, hold_ms: num('default 50'), ...target },
    },
    {
        name: 'walk_to', run: toolWalkTo,
        description: 'Walk the play character to a point or an instance (Humanoid:MoveTo, re-issued until it arrives). Returns where it ended up.',
        props: { path: str('instance to walk to'), x: num(''), y: num(''), z: num(''), speed: num('WalkSpeed multiplier'), timeout: num('seconds, default 15'), ...target },
    },
    {
        name: 'macro', run: toolMacro,
        description: 'Run a saved Luau snippet from <project>/.studiomcp/macros (game shortcuts like dev commands, spawning, god mode). No name = list them with their args.',
        props: { name: str('macro name'), args: { type: 'object', description: 'passed as `args`' }, timeout: num(''), ...target },
    },
    {
        name: 'claim', run: toolClaim,
        description: 'Mark a studio as in use by this session for a while so other sessions sharing it know (shown in every footer; their start/stop_play and close_studio need force). release:true gives it back.',
        props: { note: str('what you are doing'), minutes: num(`default ${claimTtlMs / 60000}`), release: bool(''), force: bool("take over someone else's claim"), ...editTarget },
    },
    {
        name: 'job', run: toolJob,
        description: 'Collect an async job (any tool called with async:true). wait: seconds to wait for it. No id = list jobs.',
        props: { id: str('job id'), wait: num('seconds to wait, default 0') },
    },
    {
        name: 'open_studio', run: toolOpenStudio,
        description: "Open a new Studio window for testing and wait until it connects. Blank baseplate by default; file opens a copy of a .rbxl/.rbxlx (copy:false opens the original); clone copies a running studio's content (scripts, workspace, terrain, lighting...) into a fresh place; place_id opens a published place itself (team create edits are live, use it for playtests). Becomes the default target.",
        props: { place_id: num('published place to open (live, not a copy)'), universe_id: num('its universe, optional'), file: str('place file to open'), copy: bool('open a throwaway copy (default true)'), clone: str('studio to clone'), baseplate: bool('blank place gets a baseplate, default true') },
    },
    {
        name: 'close_studio', run: toolCloseStudio,
        description: 'Close a Studio that open_studio started (temp files get cleaned up). force:true kills any Studio, unsaved work is lost.',
        props: { studio: target.studio, force: bool('allow killing a studio open_studio did not start') },
    },
    {
        name: 'mute', run: toolMute,
        description: `Studio audio, volume-mixer level (the place isn't touched). ${muteStudios ? 'Every studio is muted by default the first time the hub sees it.' : 'Auto-mute is off.'} on:false unmutes, state:true just reports. all:true = every open Studio.`,
        props: { on: bool('true mutes (default), false unmutes'), state: bool('only report'), all: bool('every open Studio'), pid: num('specific Studio process'), ...editTarget },
    },
    {
        name: 'save', run: toolSave,
        description: "Save the place like File > Save (cloud places get a new version, local files are written) with no dialogs, via Roblox's save_place. Falls back to Ctrl+S.",
        props: { notes: str('version notes for cloud places'), keys: bool('force the Ctrl+S route'), pid: num('specific window (Ctrl+S)'), ...editTarget },
    },
    {
        name: 'export_model', run: toolExportModel,
        description: 'Save instances (with all descendants) to a .rbxm file.',
        props: { paths: strList('instances to export'), file: str('output .rbxm path'), ...target },
        required: ['paths', 'file'],
    },
    {
        name: 'import_model', run: toolImportModel,
        description: 'Insert a .rbxm or .rbxmx file into the game.',
        props: { file: str('.rbxm/.rbxmx path'), parent: str('default Workspace'), ...target },
        required: ['file'],
    },
    {
        name: 'pull_scripts', run: toolPullScripts,
        description: 'Write scripts to a folder (Rojo style: .server.luau/.client.luau/.luau, init files for scripts with children) so they can be read and edited with normal file tools.',
        props: { folder: str('output folder'), root: str('only scripts under this path, default whole game'), ...target },
        required: ['folder'],
    },
    {
        name: 'push_scripts', run: toolPushScripts,
        description: 'Send a pull_scripts folder back to Studio: changed scripts are updated, new files become new scripts.',
        props: { folder: str('folder from pull_scripts'), ...target },
        required: ['folder'],
    },
    {
        name: 'batch', run: toolBatch,
        description: 'Run several tool calls in order in one round trip: calls [{tool, args}]. Stops at the first failure unless stop_on_error:false.',
        props: {
            calls: { type: 'array', items: { type: 'object', properties: { tool: { type: 'string' }, args: { type: 'object' } }, required: ['tool'] } },
            stop_on_error: bool('default true'), studio: target.studio,
        },
        required: ['calls'],
    },
]

/*
    roblox's own server does the things a plugin can't: ai generation, creator store search/insert,
    image upload, open cloud, docs. their schemas come from tools/official-tools.json (refreshed
    every time the hub starts the bridge), studio_id gets filled in from our own studio pick.
*/
const forwardedTools = [
    'generate_mesh', 'generate_material', 'generate_texture', 'generate_procedural_model', 'generate_scene', 'generate_animation',
    'generate_avatar', 'auto_setup_avatar', 'segment_mesh', 'wait_job_finished', 'search_asset', 'insert_asset', 'upload_image',
    'store_image', 'open_cloud_invoke', 'http_get', 'skill', 'list_skills', 'create_skill', 'edit_skill', 'subagent', 'submit_feedback',
]

function loadForwarded() {
    let defs = []
    try { defs = JSON.parse(fs.readFileSync(officialToolsFile, 'utf8')) } catch {}
    for (const name of forwardedTools) {
        const d = defs.find(x => x.name === name)
        if (!d) continue
        const schema = JSON.parse(JSON.stringify(d.inputSchema || { type: 'object', properties: {} }))
        if (schema.properties) delete schema.properties.studio_id
        if (schema.required) schema.required = schema.required.filter(r => r !== 'studio_id')
        schema.properties = { ...schema.properties, studio: target.studio, roblox_studio_id: str("Roblox's own studio GUID, only if the automatic match fails") }
        tools.push({ name, schema, run: (a, c) => runOfficial(name, a, c), description: `${d.description} [via Roblox's Studio MCP]` })
    }
}
loadForwarded()

// old names still work, they just aren't listed
const hiddenTools = { play: toolPlay }

const toolByName = Object.fromEntries(tools.map(t => [t.name, t]))
for (const [name, run] of Object.entries(hiddenTools)) toolByName[name] = { name, run }

// huge results go to a file, the model gets the head and the path (and can Read the rest in pages)
function spillBig(r) {
    for (const item of r.content || []) {
        if (item.type !== 'text' || item.text.length <= maxResultChars) continue
        fs.mkdirSync(outDir, { recursive: true })
        const file = path.join(outDir, `out-${Date.now()}-${shortId()}.txt`)
        fs.writeFileSync(file, item.text)
        const lines = item.text.split('\n').length
        item.text = item.text.slice(0, 8000) + `\n\n... ${item.text.length} chars / ${lines} lines total, full result saved to ${file} (read it in pages)`
    }
    return r
}

async function runTool(name, args, c) {
    const t = toolByName[name]
    if (!t) return { ...text(`unknown tool ${name}`), isError: true }
    if (args?.async && name !== 'job' && name !== 'batch') return startJob(name, args, c)
    const start = now()
    delete c.__t
    let r
    try {
        r = await t.run(args || {}, c)
        log(`${name} ok ${now() - start}ms`)
    } catch (e) {
        log(`${name} failed ${now() - start}ms: ${e.message}`)
        if (!(e instanceof ToolError)) log(e.stack)
        r = { ...text(e.message), isError: true }
    }
    r = spillBig(r)
    saveState()
    if (c.__t) {
        const line = statusLine(c.__t.key, c.__t.role)
        if (line) r.content = [...r.content, { type: 'text', text: line, _footer: true }]
    }
    delete c.__t
    return r
}

// ===== stdio / json-rpc =====
const supportedProtocols = ['2025-06-18', '2025-03-26', '2024-11-05']

function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n') }
function replyError(id, code, message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n') }

async function onMessage(msg) {
    const { id, method, params } = msg
    if (method === 'initialize') {
        const name = params?.clientInfo?.name
        if (name) ctx.who = `${name}#${process.pid}`
        const want = params?.protocolVersion
        return reply(id, {
            protocolVersion: supportedProtocols.includes(want) ? want : supportedProtocols[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'studiomcp', version: serverVersion },
            instructions,
        })
    }
    if (method === 'ping') return reply(id, {})
    if (method === 'tools/list') {
        return reply(id, {
            tools: tools.map(t => ({
                name: t.name,
                description: t.description,
                inputSchema: t.schema || { type: 'object', properties: t.props, ...(t.required ? { required: t.required } : {}) },
            })),
        })
    }
    if (method === 'tools/call') {
        let result
        try {
            result = await callTool(params.name, params.arguments || {})
        } catch (e) {
            log('callTool crashed ' + (e.stack || e.message))
            result = { ...text('StudioMCP error: ' + e.message), isError: true }
        }
        if (result?.content) result.content = result.content.map(x => x._footer ? { type: 'text', text: x.text } : x)
        return reply(id, result)
    }
    if (id !== undefined && !method?.startsWith('notifications/')) replyError(id, -32601, `method not found: ${method}`)
}

let buffered = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
    buffered += chunk
    let nl
    while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl).trim()
        buffered = buffered.slice(nl + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { log('bad json from client'); continue }
        onMessage(msg).catch(e => log('onMessage ' + e.message))
    }
})
// `node server.js --hub` = standalone hub with no mcp client, it keeps running when stdin closes
const standalone = process.argv.includes('--hub')
process.stdin.on('end', () => {
    if (standalone) return
    log('client went away, exiting')
    process.exit(0)
})

// one bad request must never take the hub (and every connected studio) down with it
process.on('uncaughtException', e => log('uncaught ' + (e.stack || e.message)))
process.on('exit', () => { try { official?.proc.kill() } catch {} })
process.on('unhandledRejection', e => log('unhandled rejection ' + (e?.stack || e)))

startHub().then(async ok => {
    if (ok) return
    log('hub already running, forwarding calls to it')
    // a standalone hub exists to be the hub, so keep trying until the port frees up
    // fast, so it beats any old forwarder to the port the moment the old hub dies
    while (standalone && !isHub) {
        await sleep(100)
        isHub = await startHub()
    }
})
log(`started v${serverVersion}`)
