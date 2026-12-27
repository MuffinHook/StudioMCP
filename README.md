# StudioMCP

Custom MCP server for Roblox Studio. One Node file, no npm install, no build step.

```
claude mcp add -s user studiomcp -- node C:\path\to\StudioMCP\server.js
```

The plugin (`plugin/StudioMCP.lua`) copies itself into `%LOCALAPPDATA%\Roblox\Plugins` whenever the hub starts.
Studios that were already open need a restart to load it, and new ones connect within a second of loading.
Play datamodels load it fresh every time play starts. The MCP toolbar button turns it off for that Studio.

## How it works

- Every Claude session spawns `server.js`. The first one binds port 44755 and becomes the **hub**, and the
  others forward their calls to it. If the hub dies, the next call promotes another process (~0.6s).
  A forwarder whose server.js changed on disk since it started never takes over. It starts a fresh
  `--hub` instead, so old code can't end up serving everyone.
  `node server.js --hub` runs a standalone hub that survives stdin closing. `tools/restart_hub.ps1` starts
  a hidden new hub first, then kills the old one, and checks that the new one owns the port (this also
  reinstalls the plugin).
- Each datamodel (edit, play server, play client) long-polls the hub, so commands go out the moment they
  arrive. A typical call takes 10–30ms.
- Play clients can't make HTTP calls, so they're reached through the server plugin over a hidden RemoteEvent.
- Play datamodels have `loadstring` disabled, so `run` falls back to compiling a runtime ModuleScript there.
- Every response ends with a footer: studio, play state (who started it and when), datamodel, fps, claim.
- Play state and claims are saved to `places/state.json`, so they survive a hub restart.
- Results over 40k chars are written to `%TEMP%\studiomcp\out-*.txt`, and the response carries the first
  8k plus the path. Any tool takes `async:true`, which returns a job id for `job`.

### Datamodels
`dm` is `edit`, `server`, `client`, `live` or `both`. `live` is the client while playing, then the server,
then edit. `tree`, `find` and `get` default to `live`, and everything else defaults to `edit`.

### Game context
`run {context:"game"}` runs the code as a real Script/LocalScript, so it shares `require` caches with the
running game (`Weapons.x()` hits the same module tables). `persist:true` keeps the script alive so its
connections survive until play ends. `player`, `char`, `hum`, `root`, `gui` and `args` are predefined.

### Screen space
Screenshots, `find_gui`, `click` and `click_gui` all use one coordinate space: viewport pixels scaled to at
most 960 wide (`maxViewportWidth`). A coordinate read off a screenshot can go straight into `click`.
Screenshots crop the viewport and work while Studio is covered or minimized. `window:true` captures the whole window.
Every image stays in the agent's context, so shots are JPEG and 960 wide (image tokens ~ w*h/750, about 630 a shot).
`region:[x,y,w,h]` crops part of the screen at full sharpness. `image:false` saves to `%TEMP%\studiomcp` and
returns only the path; saved files are cleaned up after a day.
Studio in the background (or a playtest that just started) runs Roblox's automatic graphics at a low level,
often 1 of 21. That means no neon glow, no light from Light instances, no post effects and a short draw
distance, so it looks nothing like the game. `quality:"full"` (screenshot and frames) pins
`QualityLevel`/`EditQualityLevel` at 21 for the shot, waits `fullQualitySettleMs`, then puts them back.
The plugin also puts them back on its own after 20s, and full shots on one Studio take turns. Normal shots
taken below level 10 say so in their note. A Studio's edit datamodel only gets the `quality` op once that
Studio is restarted, but playtests load it fresh each time.
`click_gui` works in the background: it selects the button through GuiService, then posts Enter to the
viewport child window. `key`/`mouse` post to that same child window. UIS sees them, but default character
movement ignores them, so use `walk_to` for movement.

### Never touching the owner's mouse
`allowRealInput = false` (SETTINGS) means nothing moves the real cursor or pulls Studio to the front.
- `click` at x,y, or on a gui that isn't a button, goes through Roblox's own `user_mouse_input`. That
  injects the click inside the engine; a cursor watcher saw zero movement and no focus change. It needs a
  running playtest.
- `key focus:true` and the Ctrl+S fallback in `save` refuse while the setting is off.
- `launchMinimized = true`: `open_studio` starts Studio minimized and not activated. Once it connects, it
  gets shown without activation at the bottom of the window stack, so the viewport lays out at full size
  (a Studio that's only ever been minimized thinks its viewport is 888x635).

### Audio
`muteStudios = true` (SETTINGS): the hub mutes every Studio the first time it sees one, at the Windows
volume-mixer level, so the place and its sounds aren't touched and playtests in that Studio are silent too.
When a Studio's edit datamodel connects, the hub sweeps a few times over the next minute (`muteRetryMs`),
because Studio only opens its audio device a moment after it loads. A pid is only muted once, so unmuting it
(`mute on:false`, or the mixer) sticks. On Windows 11 26200 another process's session refuses
`ISimpleAudioVolume`, so winhelper zeroes the session's channel volumes instead (`IChannelAudioVolume`).
The mixer slider still shows 100 while it's silent, and `mute on:false` puts the channels back to full.

### Official bridge
The hub also runs Studio's own `StudioMCP.exe` and forwards its 22 tools: generate_*, search/insert_asset,
upload/store_image, script_read, multi_edit, http_get, skill, save_place and the rest. `studio_id` is filled
in automatically to match the current studio. Schemas are cached in `tools/official-tools.json`.

### Rojo
`write_script` writes through to the mapped file on disk. It refuses when disk has drifted from Studio, and
it creates the file for a new script. `diff_script` shows Studio vs disk. `rojo_status` checks the serve
port, lists drifted scripts and can `clear_lock` a stale `__Rojo_SessionLock`.

### Macros
`.studiomcp/macros/*.luau` in the project (found from the caller's cwd) become `macro` names. The header
looks like `--! dm=client context=game timeout=60`, `--! desc: ...` and `--! args: ...`.

## Tools

| Tool | What |
|---|---|
| `studios` | connected studios + their live datamodels, plus any Studio windows |
| `run` | Luau with print capture + return values; `context:"game"`, `until`, `file`, `args`, `dm:"both"` |
| `wait_until` | poll a Luau condition until it's truthy, with a timeout |
| `sample` | evaluate an expression every N ms; identical runs collapse |
| `tree`, `find`, `get`, `select` | explore; `get` shows only properties that differ from a fresh instance |
| `set`, `create`, `delete` | batch edits, each one a single undo step |
| `read_script`, `write_script`, `grep`, `script_search` | line-numbered reads; edits (closest-match hint on miss, creates if missing); regex; fuzzy name search |
| `diff_script`, `rojo_status` | Studio vs disk, serve/lock/drift status |
| `logs` | console output since your last call; `level`, `pattern`, `dm`, repeats collapsed |
| `start_play`, `stop_play` | safe to repeat; stop refuses a play someone else started unless `force` |
| `claim` | mark a studio as yours for 15 min (shown in everyone's footer) |
| `screenshot`, `frames` | viewport capture / burst contact sheet, optionally around an action |
| `find_gui`, `click_gui`, `click` | GUI search with screen coords, background button click, real click at x,y or a path |
| `key`, `mouse`, `walk_to` | posted input (sequences, hold, release TextBox focus), humanoid MoveTo |
| `macro`, `job` | project macros / async job results |
| `open_studio` | new Studio: blank baseplate, a copy of a place file, a **clone** of a running studio, or `place_id` (the published place itself: team create edits are live, playtests only) |
| `mute` | Studio audio on/off/state for one Studio, a pid or `all`. Every Studio starts muted |
| `close_studio`, `save` | kill a test studio (temp files cleaned up) / save via save_place, falling back to Ctrl+S |
| `export_model`, `import_model` | `.rbxm` out, `.rbxm`/`.rbxmx` in |
| `pull_scripts`, `push_scripts` | Rojo-style folder on disk, edit with normal file tools, push back |
| `batch` | several calls in one round trip |

Dev helpers:
- `node tools/call.js run "{\"code\":\"return 1\"}"` runs one call through the hub.
- `lune run tools/check_luau.luau plugin/StudioMCP.lua` syntax-checks the plugin. Run it before
  restarting the hub, because a broken plugin silently never connects.
- The log is at `studiomcp.log`.
