--[[
    StudioMCP plugin
    talks to the StudioMCP hub (server.js) over localhost long-polling.

    every datamodel runs its own copy of this (edit, play server, play client) and registers
    separately. the hub groups them back into one studio by launch marker / place name.

    flow: poll -> hub holds the request open until a command shows up -> spawn a thread per
    command -> that thread posts its own result -> meanwhile we're already polling again.
    nothing waits on anything else, so a slow command never blocks a fast one.
]]

------==== [SETTINGS] ====------
local hubUrl = "http://127.0.0.1:44755"   -- has to match hubPort in server.js
local retryDelay = 2                       -- seconds between reconnect tries while the hub is down
local maxLogEntries = 3000                 -- console lines kept per datamodel (oldest drop off)
local maxRunOutput = 100000                -- chars of print output kept per run call
local encodeDepth = 6                      -- how deep returned tables get walked before giving up
local maxEncodeItems = 2000                -- entries per returned table before it gets clipped
local fullQualityHold = 20                 -- seconds a full quality shot can keep the graphics maxed before it goes back on its own (hub died mid shot)
local pluginVersion = "1.2.0"
--------------------------------

-- Services
local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")
local LogService = game:GetService("LogService")
local Selection = game:GetService("Selection")
local ChangeHistoryService = game:GetService("ChangeHistoryService")

local function tryService(name)
    local ok, s = pcall(function() return game:GetService(name) end)
    return ok and s or nil
end

local ScriptEditorService = tryService("ScriptEditorService")
local SerializationService = tryService("SerializationService")
local EncodingService = tryService("EncodingService")
local ReflectionService = tryService("ReflectionService")
local StudioTestService = tryService("StudioTestService")

local sid = HttpService:GenerateGUID(false)
local alive = true
local enabled = plugin:GetSetting("StudioMCP_Enabled") ~= false

local role = "edit"
if not RunService:IsEdit() then
    role = RunService:IsClient() and "client" or "server"
end

-- the hub copies this marker into places it launches so it can tell its studios apart
local markerName = "__StudioMCP_Launch"

-- services worth walking when someone asks about "the whole game" (the rest is engine junk)
local gameRoots = {
    "Workspace", "Lighting", "MaterialService", "ReplicatedFirst", "ReplicatedStorage",
    "ServerScriptService", "ServerStorage", "StarterGui", "StarterPack", "StarterPlayer",
    "Teams", "SoundService", "TextChatService",
}

-- what gets copied when a studio is cloned into a fresh one
local cloneContainers = {
    "Workspace", "Lighting", "MaterialService", "ReplicatedFirst", "ReplicatedStorage",
    "ServerScriptService", "ServerStorage", "StarterGui", "StarterPack", "StarterPlayer",
    "StarterPlayer.StarterPlayerScripts", "StarterPlayer.StarterCharacterScripts",
    "Teams", "SoundService", "TextChatService",
}
local cloneProps = {"Workspace", "Workspace.Terrain", "Lighting", "StarterPlayer", "SoundService", "Players"}

-- children that are never wiped or copied when cloning (engine owned, or handled separately)
local keepChildren = {
    Camera = true,
    Terrain = true,
    StarterPlayerScripts = true,
    StarterCharacterScripts = true,
    [markerName] = true,
}

-- props that only add noise to a diff-vs-default listing
local noisyProps = {
    Rotation = true, BrickColor = true, Mass = true, AssemblyMass = true, AssemblyCenterOfMass = true,
    CenterOfMass = true, AssemblyRootPart = true, ExtentsCFrame = true, ExtentsSize = true,
    ResizeIncrement = true, ResizeableFaces = true, ReceiveAge = true, LocalTransparencyModifier = true,
    SourceAssetId = true, UniqueId = true, HistoryId = true, AbsolutePosition = true, AbsoluteSize = true,
    AbsoluteRotation = true, AbsoluteContentSize = true, TextBounds = true, TextFits = true,
    LinkedSource = true, Source = true, CurrentEditor = true, GuiState = true,
    Name = true, Parent = true, CurrentPhysicalProperties = true, SpecificGravity = true,
}

local serviceAliases = {workspace = "Workspace", game = nil}

------ Logs ------
local logs, logSeq = {}, 0
local kindNames = {
    [Enum.MessageType.MessageOutput]  = "out",
    [Enum.MessageType.MessageInfo]    = "info",
    [Enum.MessageType.MessageWarning] = "warn",
    [Enum.MessageType.MessageError]   = "error",
}

local function pushLog(msg, kind, t)
    logSeq += 1
    table.insert(logs, {seq = logSeq, t = t or os.time(), kind = kindNames[kind] or "out", msg = msg})
    if #logs > maxLogEntries then table.remove(logs, 1) end
end

-- log history is process wide, only the edit copy backfills it or every play dm gets the edit spam too
if role == "edit" then
    local ok, history = pcall(function() return LogService:GetLogHistory() end)
    if ok then
        for _, h in history do pushLog(h.message, h.messageType, h.timestamp) end
    end
end

LogService.MessageOut:Connect(function(msg, kind) pushLog(msg, kind) end)

------ Funcs ------
local function resolve(path)
    if path == nil or path == "" or path == "game" then return game end
    if typeof(path) == "Instance" then return path end
    local parts = string.split(tostring(path), ".")
    if parts[1] == "game" then table.remove(parts, 1) end

    local cur = game
    local i = 1

    -- client shorthands, the player's name changes per account so models shouldn't have to know it
    local me = game:GetService("Players").LocalPlayer
    if me and parts[1] == "LocalPlayer" then cur, i = me, 2 end
    if me and (parts[1] == "PlayerGui" or parts[1] == "PlayerScripts" or parts[1] == "Character") then
        cur = parts[1] == "Character" and me.Character or me:FindFirstChild(parts[1])
        if not cur then error("not found: " .. tostring(path) .. " (LocalPlayer has no " .. parts[1] .. " yet)", 0) end
        i = 2
    end
    while i <= #parts do
        local found, used
        -- shortest name first, then try gluing dots back in so "Part.001" style names still resolve
        for j = i, #parts do
            local name = table.concat(parts, ".", i, j)
            local child = cur:FindFirstChild(name)
            if not child and cur == game then
                local ok, s = pcall(function() return game:GetService(serviceAliases[name] or name) end)
                if ok then child = s end
            end
            if child then found, used = child, j break end
        end
        if not found then
            error("not found: " .. tostring(path) .. " (no '" .. parts[i] .. "' under " .. (cur == game and "game" or cur:GetFullName()) .. ")", 0)
        end
        cur = found
        i = used + 1
    end
    return cur
end

local function rootList(path)
    if path ~= nil and path ~= "" and path ~= "game" then return {resolve(path)} end
    local list = {}
    for _, name in gameRoots do
        local s = tryService(name)
        if s then table.insert(list, s) end
    end
    return list
end

local function r(n) return math.floor(n * 1000 + 0.5) / 1000 end

local encoders = {
    Vector3      = function(v) return {r(v.X), r(v.Y), r(v.Z)} end,
    Vector2      = function(v) return {r(v.X), r(v.Y)} end,
    Vector3int16 = function(v) return {v.X, v.Y, v.Z} end,
    Vector2int16 = function(v) return {v.X, v.Y} end,
    Color3       = function(v) return "#" .. v:ToHex() end,
    BrickColor   = function(v) return v.Name end,
    EnumItem     = function(v) return v.Name end,
    Enum         = function(v) return tostring(v) end,
    UDim         = function(v) return {r(v.Scale), v.Offset} end,
    UDim2        = function(v) return {r(v.X.Scale), v.X.Offset, r(v.Y.Scale), v.Y.Offset} end,
    NumberRange  = function(v) return {r(v.Min), r(v.Max)} end,
    Rect         = function(v) return {v.Min.X, v.Min.Y, v.Max.X, v.Max.Y} end,
    Instance     = function(v) return v:GetFullName() end,
    Font         = function(v) return {v.Family, v.Weight.Name, v.Style.Name} end,
    CFrame = function(v)
        local rx, ry, rz = v:ToOrientation()
        return {r(v.X), r(v.Y), r(v.Z), r(math.deg(rx)), r(math.deg(ry)), r(math.deg(rz))}
    end,
    NumberSequence = function(v)
        local t = {}
        for _, k in v.Keypoints do table.insert(t, {r(k.Time), r(k.Value), r(k.Envelope)}) end
        return t
    end,
    ColorSequence = function(v)
        local t = {}
        for _, k in v.Keypoints do table.insert(t, {r(k.Time), "#" .. k.Value:ToHex()}) end
        return t
    end,
    PhysicalProperties = function(v)
        return {r(v.Density), r(v.Friction), r(v.Elasticity), r(v.FrictionWeight), r(v.ElasticityWeight)}
    end,
}

local function encode(v, depth)
    local kind = typeof(v)
    if kind == "number" then
        if v ~= v or v == math.huge or v == -math.huge then return tostring(v) end
        return v
    end
    if kind == "string" or kind == "boolean" then return v end
    if kind == "nil" then return "nil" end
    local enc = encoders[kind]
    if enc then
        local ok, out = pcall(enc, v)
        if ok then return out end
        return tostring(v)
    end
    if kind ~= "table" then return tostring(v) end

    depth = depth or 0
    if depth >= encodeDepth then return "<table, too deep>" end

    local count = 0
    for _ in v do count += 1 end
    local isArray = count > 0 and count == #v

    local out = {}
    local n = 0
    for k, val in v do
        n += 1
        if n > maxEncodeItems then
            if not isArray then out["..."] = (count - maxEncodeItems) .. " more" end
            break
        end
        if isArray then out[k] = encode(val, depth + 1) else out[tostring(k)] = encode(val, depth + 1) end
    end
    return out
end

local function toColor(v)
    if typeof(v) == "string" then return Color3.fromHex(v) end
    if v[1] > 1 or v[2] > 1 or v[3] > 1 then return Color3.fromRGB(v[1], v[2], v[3]) end
    return Color3.new(v[1], v[2], v[3])
end

local function enumName(v) return (tostring(v):match("([^%.]+)$")) end

local decoders = {
    Vector3      = function(v) return Vector3.new(v[1], v[2], v[3]) end,
    Vector2      = function(v) return Vector2.new(v[1], v[2]) end,
    Vector3int16 = function(v) return Vector3int16.new(v[1], v[2], v[3]) end,
    Vector2int16 = function(v) return Vector2int16.new(v[1], v[2]) end,
    Color3       = toColor,
    BrickColor   = function(v) return BrickColor.new(v) end,
    UDim         = function(v) return UDim.new(v[1], v[2]) end,
    UDim2        = function(v) return UDim2.new(v[1], v[2], v[3], v[4]) end,
    Rect         = function(v) return Rect.new(v[1], v[2], v[3], v[4]) end,
    Instance     = function(v) return resolve(v) end,
    CFrame = function(v, cur)
        if #v == 3 then return CFrame.new(v[1], v[2], v[3]) * cur.Rotation end
        if #v == 6 then
            return CFrame.new(v[1], v[2], v[3]) * CFrame.fromOrientation(math.rad(v[4]), math.rad(v[5]), math.rad(v[6]))
        end
        return CFrame.new(table.unpack(v))
    end,
    EnumItem = function(v, cur)
        if typeof(v) == "number" then return cur.EnumType:FromValue(v) end
        return cur.EnumType[enumName(v)]
    end,
    NumberRange = function(v)
        if typeof(v) == "number" then return NumberRange.new(v) end
        return NumberRange.new(v[1], v[2] or v[1])
    end,
    NumberSequence = function(v)
        if typeof(v) == "number" then return NumberSequence.new(v) end
        local keys = {}
        for _, k in v do table.insert(keys, NumberSequenceKeypoint.new(k[1], k[2], k[3] or 0)) end
        return NumberSequence.new(keys)
    end,
    ColorSequence = function(v)
        if typeof(v) == "string" then return ColorSequence.new(toColor(v)) end
        local keys = {}
        for _, k in v do table.insert(keys, ColorSequenceKeypoint.new(k[1], toColor(k[2]))) end
        return ColorSequence.new(keys)
    end,
    Font = function(v)
        if typeof(v) == "string" then return Font.new(v) end
        return Font.new(v[1], Enum.FontWeight[v[2] or "Regular"], Enum.FontStyle[v[3] or "Normal"])
    end,
    PhysicalProperties = function(v)
        if typeof(v) == "string" then return PhysicalProperties.new(Enum.Material[enumName(v)]) end
        return PhysicalProperties.new(table.unpack(v))
    end,
}

local function setProp(inst, key, value)
    if key:sub(1, 1) == "@" then
        local name = key:sub(2)
        local cur = inst:GetAttribute(name)
        local kind = typeof(cur)
        if value == "nil" then value = nil end
        if value ~= nil and decoders[kind] and typeof(value) ~= kind then value = decoders[kind](value, cur) end
        inst:SetAttribute(name, value)
        return
    end
    if key == "$tags" then
        for _, tag in value do inst:AddTag(tag) end
        return
    end

    local cur = inst[key]
    local kind = typeof(cur)
    if value == "nil" and kind ~= "string" then value = nil end
    if value ~= nil and typeof(value) ~= kind then
        local dec = decoders[kind]
        if dec then
            value = dec(value, cur)
        elseif cur == nil and typeof(value) == "string" then
            value = resolve(value) -- nil Instance refs like PrimaryPart have no type to go off
        end
    end
    inst[key] = value
end

local function applyProps(inst, props)
    local errs = {}
    if not props then return errs end
    for k, v in props do
        if k == "Parent" then continue end
        local ok, err = pcall(setProp, inst, k, v)
        if not ok then table.insert(errs, k .. ": " .. tostring(err)) end
    end
    if props.Parent then
        local ok, err = pcall(setProp, inst, "Parent", props.Parent)
        if not ok then table.insert(errs, "Parent: " .. tostring(err)) end
    end
    return errs
end

-- wraps edits in one undo step so the user can ctrl+z whatever the model did
local function recorded(name, fn)
    local rec
    if role == "edit" then
        local ok, id = pcall(function() return ChangeHistoryService:TryBeginRecording("MCP " .. name) end)
        if ok then rec = id end
    end
    local ok, err = pcall(fn)
    if rec then ChangeHistoryService:FinishRecording(rec, Enum.FinishRecordingOperation.Commit) end
    if not ok then error(err, 0) end
end

local function readSource(s)
    if ScriptEditorService then
        local ok, src = pcall(function() return ScriptEditorService:GetEditorSource(s) end)
        if ok and src then return src end
    end
    return s.Source
end

local function writeSource(s, src)
    if ScriptEditorService and role == "edit" then
        local ok = pcall(function() ScriptEditorService:UpdateSourceAsync(s, function() return src end) end)
        if ok then return end
    end
    s.Source = src
end

local function lineCount(src)
    return select(2, string.gsub(src, "\n", "")) + 1
end

local propCache = {}
local function propsOf(className)
    if propCache[className] then return propCache[className] end
    local names = {}
    local ok, list = pcall(function() return ReflectionService:GetPropertiesOfClass(className) end)
    if ok and list then
        for _, p in list do
            local first = p.Name:sub(1, 1)
            if first ~= first:upper() then continue end -- lowercase ones are deprecated aliases
            table.insert(names, p.Name)
        end
    end
    table.sort(names)
    propCache[className] = names
    return names
end

local defaultCache = {}
local function defaultOf(className)
    if defaultCache[className] == nil then
        local ok, inst = pcall(Instance.new, className)
        defaultCache[className] = ok and inst or false
    end
    return defaultCache[className] or nil
end

local function describe(inst, wanted, all)
    local out = {path = inst:GetFullName(), class = inst.ClassName, props = {}}
    local base = (not all and not wanted) and defaultOf(inst.ClassName) or nil
    for _, name in wanted or propsOf(inst.ClassName) do
        if not wanted and not all and noisyProps[name] then continue end
        local ok, v = pcall(function() return inst[name] end)
        if not ok then
            if wanted then out.props[name] = "<unreadable>" end
            continue
        end
        if base then
            local okB, dv = pcall(function() return base[name] end)
            if okB and dv == v then continue end
        end
        out.props[name] = encode(v)
    end
    local attrs = inst:GetAttributes()
    if next(attrs) then out.attributes = encode(attrs) end
    local tags = inst:GetTags()
    if #tags > 0 then out.tags = tags end
    out.children = #inst:GetChildren()
    if inst:IsA("LuaSourceContainer") then out.lines = lineCount(readSource(inst)) end
    return out
end

local function b64encode(buf) return buffer.tostring(EncodingService:Base64Encode(buf)) end
local function b64decode(str) return EncodingService:Base64Decode(buffer.fromstring(str)) end

local function serialize(list)
    return b64encode(SerializationService:SerializeInstancesAsync(list))
end

local function boundsOf(inst)
    if inst:IsA("Model") then
        local cf, size = inst:GetBoundingBox()
        return cf.Position, size
    end
    if inst:IsA("BasePart") then return inst.Position, inst.Size end
    error(inst:GetFullName() .. " has no bounds (not a Model or BasePart)", 0)
end

------ Ops ------
local ops = {}

ops.info = function()
    return {
        place = game.Name, placeId = game.PlaceId, gameId = game.GameId, role = role,
        selection = #Selection:Get(), studioVersion = version(), pluginVersion = pluginVersion,
    }
end

local Players = game:GetService("Players")
local GuiService = game:GetService("GuiService")
local pluginEnv = getfenv(1)

-- short names that work inside wait_until / sample / run expressions, looked up fresh every time
local liveNames = {
    player = function() return Players.LocalPlayer end,
    char   = function() local p = Players.LocalPlayer return p and p.Character end,
    hum    = function() local p = Players.LocalPlayer local c = p and p.Character return c and c:FindFirstChildOfClass("Humanoid") end,
    root   = function() local p = Players.LocalPlayer local c = p and p.Character return c and c:FindFirstChild("HumanoidRootPart") end,
    gui    = function() local p = Players.LocalPlayer return p and p:FindFirstChild("PlayerGui") end,
}

local function liveEnv(extra)
    return setmetatable(extra or {}, {__index = function(_, k)
        local f = liveNames[k]
        if f then return f() end
        return pluginEnv[k]
    end})
end

local function compile(code)
    local ok, fn, err = pcall(loadstring, code, "=run")
    if ok and fn then return fn end
    if ok then return nil, err end

    --[[
        play datamodels have loadstring switched off (and LoadStringEnabled isn't settable there),
        but a ModuleScript built at runtime still compiles when required. code goes on the same
        line as the wrapper so error line numbers still match what was sent.
    ]]
    local m = Instance.new("ModuleScript")
    m.Name = "run"
    m.Source = "return function(...) " .. code .. "\nend"
    local seq = logSeq
    local okR, f = pcall(require, m)
    if okR and typeof(f) == "function" then return f end

    -- require only says "experienced an error", the real parse error lands in the output a frame or so later
    local why = {}
    for _ = 1, 10 do
        for _, e in logs do
            if e.seq > seq and e.kind == "error" then table.insert(why, e.msg) end
        end
        if #why > 0 then break end
        task.wait()
    end
    return nil, #why > 0 and table.concat(why, "\n") or tostring(f)
end

ops.run = function(a)
    local fn, cerr = compile(a.code)
    if not fn then error("compile error: " .. tostring(cerr), 0) end

    local out, size = {}, 0
    local function capture(prefix, ...)
        local parts = table.pack(...)
        for i = 1, parts.n do parts[i] = tostring(parts[i]) end
        local line = prefix .. table.concat(parts, " ", 1, parts.n)
        size += #line
        if size < maxRunOutput then table.insert(out, line) end
    end

    local env = liveEnv({
        print = function(...) capture("", ...) print(...) end,
        warn = function(...) capture("[warn] ", ...) warn(...) end,
        args = a.args,
    })
    setfenv(fn, env)

    local res
    recorded("run", function()
        res = table.pack(xpcall(fn, debug.traceback))
    end)

    local output = table.concat(out, "\n")
    if size >= maxRunOutput then output ..= "\n... output clipped at " .. maxRunOutput .. " chars" end
    if not res[1] then return {ok = false, output = output, error = tostring(res[2])} end

    local returns = {}
    for i = 2, res.n do returns[i - 1] = encode(res[i]) end
    return {ok = true, output = output, returns = returns}
end

ops.tree = function(a)
    local depth = a.depth or 2
    local maxChildren = a.max or 60
    local lines = {}

    local function walk(inst, level)
        local kids = inst:GetChildren()
        local line = string.rep("  ", level) .. inst.Name .. " : " .. inst.ClassName
        if inst:IsA("LuaSourceContainer") then line ..= " (" .. lineCount(readSource(inst)) .. " lines)" end
        if level >= depth and #kids > 0 then line ..= " [+" .. #kids .. "]" end
        table.insert(lines, line)
        if level >= depth then return end
        for i, child in kids do
            if i > maxChildren then
                table.insert(lines, string.rep("  ", level + 1) .. "... " .. (#kids - maxChildren) .. " more")
                break
            end
            walk(child, level + 1)
        end
    end

    if a.path == nil or a.path == "" or a.path == "game" then
        for _, s in rootList(nil) do walk(s, 0) end
    else
        walk(resolve(a.path), 0)
    end
    return table.concat(lines, "\n")
end

ops.find = function(a)
    local limit = a.limit or 100
    local name = a.name and a.name:lower()
    local out, total = {}, 0
    for _, root in rootList(a.root) do
        for _, d in root:GetDescendants() do
            if a.class and not d:IsA(a.class) then continue end
            if name then
                if a.exact and d.Name:lower() ~= name then continue end
                if not a.exact and not d.Name:lower():find(name, 1, true) then continue end
            end
            if a.tag and not d:HasTag(a.tag) then continue end
            if a.attribute and d:GetAttribute(a.attribute) == nil then continue end
            total += 1
            if total <= limit then table.insert(out, d:GetFullName() .. " : " .. d.ClassName) end
        end
    end
    return {matches = out, total = total}
end

ops.get = function(a)
    local out = {}
    for _, p in a.paths do
        local ok, inst = pcall(resolve, p)
        if not ok then
            table.insert(out, {path = p, error = tostring(inst)})
            continue
        end
        table.insert(out, describe(inst, a.props, a.all))
    end
    return out
end

ops.set = function(a)
    local count, errs = 0, {}
    recorded("set", function()
        for _, item in a.items do
            local ok, inst = pcall(resolve, item.path)
            if not ok then
                table.insert(errs, tostring(inst))
                continue
            end
            for _, e in applyProps(inst, item.props) do table.insert(errs, item.path .. "." .. e) end
            count += 1
        end
    end)
    return {updated = count, errors = errs}
end

local function build(spec, errs)
    local inst
    if spec.clone then
        inst = resolve(spec.clone):Clone()
    else
        inst = Instance.new(spec.class)
    end
    if spec.name then inst.Name = spec.name end
    for _, e in applyProps(inst, spec.props) do table.insert(errs, (spec.name or inst.Name) .. "." .. e) end
    for _, child in spec.children or {} do
        local ok, c = pcall(build, child, errs)
        if ok then c.Parent = inst else table.insert(errs, tostring(c)) end
    end
    return inst
end

ops.create = function(a)
    local parent = resolve(a.parent)
    local made, errs = {}, {}
    recorded("create", function()
        for _, spec in a.items do
            local ok, inst = pcall(build, spec, errs)
            if not ok then
                table.insert(errs, tostring(inst))
                continue
            end
            inst.Parent = parent
            table.insert(made, inst:GetFullName())
        end
    end)
    return {created = made, errors = errs}
end

ops.delete = function(a)
    local done, errs = {}, {}
    recorded("delete", function()
        for _, p in a.paths do
            local ok, err = pcall(function()
                local inst = resolve(p)
                if inst == game or inst.Parent == game then error("refusing to delete " .. p, 0) end
                inst.Parent = nil -- not Destroy, so ctrl+z can bring it back
            end)
            if ok then table.insert(done, p) else table.insert(errs, tostring(err)) end
        end
    end)
    return {deleted = done, errors = errs}
end

ops.read = function(a)
    local s = resolve(a.path)
    if not s:IsA("LuaSourceContainer") then error(a.path .. " is a " .. s.ClassName .. ", not a script", 0) end
    local lines = string.split(readSource(s), "\n")
    local from = math.max(a.from or 1, 1)
    local to = math.min(a.to or #lines, #lines)
    local out = {}
    for i = from, to do table.insert(out, i .. "\t" .. lines[i]) end
    return {path = s:GetFullName(), class = s.ClassName, lines = #lines, text = table.concat(out, "\n")}
end

ops.write = function(a)
    local result
    recorded("write", function()
        local ok, s = pcall(resolve, a.path)
        local created = false
        if not ok then
            if not a.class then error(tostring(s) .. " (pass class to create it)", 0) end
            local parentPath, name = a.path:match("^(.*)%.([^%.]+)$")
            if not parentPath then parentPath, name = "", a.path end
            local parent = resolve(parentPath)
            s = Instance.new(a.class)
            s.Name = name
            s.Parent = parent
            created = true
        end
        if not s:IsA("LuaSourceContainer") then error(a.path .. " is a " .. s.ClassName .. ", not a script", 0) end

        local new = a.source
        if new == nil and a.edits then
            new = readSource(s)
            for i, e in a.edits do
                local first = string.find(new, e.old, 1, true)
                if not first then error("edit " .. i .. ": old text not found", 0) end
                if e.all then
                    local parts = {}
                    local pos = 1
                    while true do
                        local at = string.find(new, e.old, pos, true)
                        if not at then break end
                        table.insert(parts, new:sub(pos, at - 1))
                        table.insert(parts, e.new)
                        pos = at + #e.old
                    end
                    table.insert(parts, new:sub(pos))
                    new = table.concat(parts)
                else
                    if string.find(new, e.old, first + 1, true) then
                        error("edit " .. i .. ": old text matches more than once, add more context or set all", 0)
                    end
                    new = new:sub(1, first - 1) .. e.new .. new:sub(first + #e.old)
                end
            end
        end
        if new == nil then new = created and "" or readSource(s) end

        writeSource(s, new)
        result = {path = s:GetFullName(), class = s.ClassName, lines = lineCount(new), created = created}
    end)
    return result
end

ops.sources = function(a)
    local out = {}
    for _, root in rootList(a.root) do
        if root:IsA("LuaSourceContainer") then table.insert(out, {root:GetFullName(), readSource(root)}) end
        for _, d in root:GetDescendants() do
            if not d:IsA("LuaSourceContainer") then continue end
            table.insert(out, {d:GetFullName(), readSource(d)})
        end
    end
    return out
end

ops.logs = function(a)
    local since = a.since or 0
    local filter = a.filter and a.filter:lower()
    local out = {}
    for _, e in logs do
        if e.seq <= since then continue end
        if a.kinds and not table.find(a.kinds, e.kind) then continue end
        if filter and not e.msg:lower():find(filter, 1, true) then continue end
        table.insert(out, e)
    end
    local limit = a.limit or 200
    if #out > limit then out = table.move(out, #out - limit + 1, #out, 1, {}) end
    if a.clear then logs = {} end
    return {entries = out, cursor = logSeq}
end

ops.select = function(a)
    if a.paths then
        local list = {}
        for _, p in a.paths do table.insert(list, resolve(p)) end
        Selection:Set(list)
    end
    local cur = {}
    for _, s in Selection:Get() do table.insert(cur, s:GetFullName() .. " : " .. s.ClassName) end
    return cur
end

ops.play = function(a)
    if role ~= "edit" then error("play has to start from the edit datamodel", 0) end
    local method = a.mode == "run" and "ExecuteRunModeAsync" or "ExecutePlayModeAsync"
    task.spawn(function()
        -- right after a stop the old test is still winding down for a second or two, so retry that one
        for _ = 1, 20 do
            local ok, err = pcall(function() return StudioTestService[method](StudioTestService, {}) end)
            if ok then return end
            if not tostring(err):find("still in progress", 1, true) then
                pushLog("StudioMCP play failed: " .. tostring(err), Enum.MessageType.MessageError)
                return
            end
            task.wait(0.5)
        end
        pushLog("StudioMCP play failed: previous test never finished", Enum.MessageType.MessageError)
    end)
    return "starting"
end

ops.stop = function()
    -- EndTest only does anything from inside the play server datamodel
    StudioTestService:EndTest("stopped by mcp")
    return "stopping"
end

ops.camera = function(a)
    local cam = workspace.CurrentCamera
    local prev = encoders.CFrame(cam.CFrame)
    if a.cframe then
        cam.CFrame = decoders.CFrame(a.cframe, cam.CFrame)
    elseif a.focus then
        local center, size = boundsOf(resolve(a.focus))
        local dir = Vector3.new(1, 0.7, 1).Unit
        cam.CFrame = CFrame.lookAt(center + dir * (size.Magnitude * 1.2 + 6), center)
    elseif a.from then
        local at = a.at or {0, 0, 0}
        cam.CFrame = CFrame.lookAt(Vector3.new(a.from[1], a.from[2], a.from[3]), Vector3.new(at[1], at[2], at[3]))
    end
    return {previous = prev}
end

ops.mark = function(a)
    local rs = game:GetService("ReplicatedStorage")
    local m = rs:FindFirstChild(markerName) or Instance.new("StringValue")
    m.Name = markerName
    m.Value = a.id
    m.Parent = rs
    return "marked"
end

ops.export = function(a)
    local list = {}
    for _, p in a.paths do table.insert(list, resolve(p)) end
    return {data = serialize(list), count = #list}
end

ops.import = function(a)
    local parent = resolve(a.parent)
    local list
    if a.data then
        list = SerializationService:DeserializeInstancesAsync(b64decode(a.data))
    else
        list = game:GetObjects(a.asset) -- rbxasset:// fallback for xml files
    end
    local names = {}
    recorded("import", function()
        for _, inst in list do
            inst.Parent = parent
            table.insert(names, inst:GetFullName() .. " : " .. inst.ClassName)
        end
    end)
    return names
end

local function scriptTree(inst)
    local node = {name = inst.Name, class = inst.ClassName}
    if inst:IsA("LuaSourceContainer") then node.source = readSource(inst) end
    for _, child in inst:GetChildren() do
        local sub = scriptTree(child)
        if not sub then continue end
        node.children = node.children or {}
        table.insert(node.children, sub)
    end
    if node.source or node.children then return node end
    return nil -- branch with no scripts in it, not worth a folder
end

ops.pullScripts = function(a)
    local out = {}
    for _, root in rootList(a.root) do
        local node = scriptTree(root)
        if node then
            node.path = root:GetFullName()
            table.insert(out, node)
        end
    end
    return out
end

ops.pushScripts = function(a)
    local stats = {updated = {}, created = {}, unchanged = 0}
    local function apply(node, inst)
        if node.source then
            if not inst:IsA("LuaSourceContainer") then error(inst:GetFullName() .. " is not a script", 0) end
            if readSource(inst) ~= node.source then
                writeSource(inst, node.source)
                table.insert(stats.updated, inst:GetFullName())
            else
                stats.unchanged += 1
            end
        end
        for _, child in node.children or {} do
            local target = inst:FindFirstChild(child.name)
            if not target then
                target = Instance.new(child.class or "Folder")
                target.Name = child.name
                if child.source then target.Source = child.source end
                target.Parent = inst
                table.insert(stats.created, target:GetFullName())
                if child.source then
                    child = table.clone(child)
                    child.source = nil -- already set, skip the compare
                end
            end
            apply(child, target)
        end
    end
    recorded("push scripts", function()
        for _, node in a.roots do apply(node, resolve(node.path)) end
    end)
    return stats
end

ops.snapshot = function()
    local containers = {}
    for _, path in cloneContainers do
        local ok, target = pcall(resolve, path)
        if not ok then continue end
        local list = {}
        for _, child in target:GetChildren() do
            if keepChildren[child.Name] then continue end
            if not child.Archivable then continue end
            table.insert(list, child)
        end
        if #list == 0 then continue end
        local okS, data = pcall(serialize, list)
        if okS then table.insert(containers, {path = path, data = data, count = #list}) end
        task.wait()
    end

    local props = {}
    for _, path in cloneProps do
        local ok, inst = pcall(resolve, path)
        if not ok then continue end
        local bag = {}
        for _, name in propsOf(inst.ClassName) do
            if name == "Name" or name == "Parent" then continue end
            local okR, v = pcall(function() return inst[name] end)
            if not okR or typeof(v) == "Instance" or v == nil then continue end
            bag[name] = encode(v)
        end
        props[path] = bag
    end

    local terrain
    local okT, region = pcall(function() return workspace.Terrain:CopyRegion(workspace.Terrain.MaxExtents) end)
    if okT and region then
        local okS, data = pcall(serialize, {region})
        if okS then terrain = data end
    end

    return {containers = containers, props = props, terrain = terrain}
end

ops.restore = function(a)
    local errs = {}
    for _, c in a.containers do
        local ok, err = pcall(function()
            local target = resolve(c.path)
            for _, child in target:GetChildren() do
                if keepChildren[child.Name] then continue end
                pcall(function() child:Destroy() end)
            end
            for _, inst in SerializationService:DeserializeInstancesAsync(b64decode(c.data)) do
                if pcall(function() inst.Parent = target end) then continue end
                -- engine owned singletons (ChatWindowConfiguration etc) can't move, copy their props over instead
                local existing = target:FindFirstChild(inst.Name)
                if not existing or existing.ClassName ~= inst.ClassName then continue end
                for _, name in propsOf(inst.ClassName) do
                    if name == "Parent" or name == "Name" then continue end
                    pcall(function() existing[name] = inst[name] end)
                end
            end
        end)
        if not ok then table.insert(errs, c.path .. ": " .. tostring(err)) end
        task.wait()
    end
    for path, bag in a.props or {} do
        local ok, inst = pcall(resolve, path)
        if not ok then continue end
        for name, v in bag do pcall(setProp, inst, name, v) end
    end
    if a.terrain then
        local ok, err = pcall(function()
            local region = SerializationService:DeserializeInstancesAsync(b64decode(a.terrain))[1]
            -- copied from MaxExtents, so it goes back at MaxExtents.Min (same in every place)
            workspace.Terrain:PasteRegion(region, workspace.Terrain.MaxExtents.Min, true)
        end)
        if not ok then table.insert(errs, "terrain: " .. tostring(err)) end
    end
    return {errors = errs}
end

------ Live ops ------
-- stuff that pokes a running game: waiting, sampling, gui hunting, walking, running as a real script

--[[ fps over the last second, sent back with every result so the hub can show it. counted on rendered
    frames where there are any: a studio in the background renders at ~14 while Heartbeat still says 60 ]]
local fps = 0
do
    local frames, since = 0, os.clock()
    local tick = if role == "server" then RunService.Heartbeat else RunService.RenderStepped
    tick:Connect(function()
        frames += 1
        local t = os.clock()
        if t - since < 1 then return end
        fps = math.floor(frames / (t - since) + 0.5)
        frames, since = 0, t
    end)
end

-- "x.y > 3" or a block with its own return, whichever compiles
local function compileExpr(expr)
    local fn = compile("return " .. expr)
    if fn then return fn end
    return compile(expr)
end

ops.waitUntil = function(a)
    local fn, err = compileExpr(a.expr)
    if not fn then error("compile error: " .. tostring(err), 0) end
    setfenv(fn, liveEnv())
    local timeout, interval = a.timeout or 10, a.interval or 0
    local start = os.clock()
    local polls, lastErr, lastVal = 0, nil, nil
    while true do
        polls += 1
        local ok, v = pcall(fn)
        if ok and v then return {met = true, value = encode(v), elapsed = r(os.clock() - start), polls = polls} end
        if ok then lastVal = v else lastErr = tostring(v) end
        if os.clock() - start >= timeout then
            return {met = false, value = encode(lastVal), lastError = lastErr, elapsed = r(os.clock() - start), polls = polls}
        end
        if interval > 0 then task.wait(interval) else task.wait() end
    end
end

ops.sample = function(a)
    local fn, err = compileExpr(a.expr)
    if not fn then error("compile error: " .. tostring(err), 0) end
    setfenv(fn, liveEnv())
    local action
    if a.action then
        local aerr
        action, aerr = compile(a.action)
        if not action then error("action compile error: " .. tostring(aerr), 0) end
        setfenv(action, liveEnv())
    end

    local seconds, hz = math.min(a.seconds or 2, 60), math.clamp(a.hz or 10, 1, 60)
    local out = {}
    local start = os.clock()
    if action then task.spawn(action) end
    local nextT = 0
    while os.clock() - start <= seconds do
        local ok, v = pcall(fn)
        table.insert(out, {r(os.clock() - start), ok and encode(v) or ("error: " .. tostring(v))})
        nextT += 1 / hz
        local dt = nextT - (os.clock() - start)
        if dt > 0 then task.wait(dt) else task.wait() end
    end
    return out
end

-- viewport size + the topbar inset, so the hub can map gui space onto screenshot pixels
ops.view = function()
    local cam = workspace.CurrentCamera
    local inset = GuiService:GetGuiInset()
    local r = settings().Rendering
    local level = if RunService:IsRunning() then r.QualityLevel else r.EditQualityLevel
    return {w = cam.ViewportSize.X, h = cam.ViewportSize.Y, insetX = inset.X, insetY = inset.Y, fps = fps, quality = if level == Enum.QualityLevel.Automatic then r.AutoFRMLevel else level.Value}
end

--[[ full quality for a screenshot. studio in the background renders at ~14 fps, so roblox's automatic
    graphics drops to level 1: no neon glow, no light from Light instances, no post effects, short draw
    distance. players on a decent pc see level ~15-21. this pins both quality settings at 21 for the
    shot and puts back whatever was there. settings() is the whole studio process, so overlapping
    shots share one hold (count) and a timer puts it back if the hub never says "off" ]]
local qualityHolds, qualitySaved, qualityGen = 0, nil, 0

local function releaseQuality()
    if not qualitySaved then return end
    local r = settings().Rendering
    pcall(function() r.QualityLevel = qualitySaved.play end)
    pcall(function() r.EditQualityLevel = qualitySaved.edit end)
    qualitySaved, qualityHolds = nil, 0
end

ops.quality = function(a)
    local r = settings().Rendering
    if not a.on then
        qualityHolds = math.max(0, qualityHolds - 1)
        if qualityHolds == 0 then releaseQuality() end
        return "restored"
    end
    if qualityHolds == 0 then qualitySaved = {play = r.QualityLevel, edit = r.EditQualityLevel} end
    qualityHolds += 1
    r.QualityLevel = Enum.QualityLevel.Level21
    r.EditQualityLevel = Enum.QualityLevel.Level21
    qualityGen += 1
    local gen = qualityGen
    task.delay(fullQualityHold, function()
        if qualityGen == gen then releaseQuality() end
    end)
    return "full"
end

local function guiRoots()
    local p = Players.LocalPlayer
    local pg = p and p:FindFirstChild("PlayerGui")
    if pg then return {pg} end
    return {game:GetService("StarterGui")}
end

-- really on screen: every ancestor visible, screen gui enabled, and some size to it
local function isShown(g)
    if g.AbsoluteSize.X < 1 or g.AbsoluteSize.Y < 1 then return false end
    local cur = g
    while cur and cur ~= game do
        if cur:IsA("GuiObject") and not cur.Visible then return false end
        if cur:IsA("LayerCollector") and not cur.Enabled then return false end
        if cur:IsA("PlayerGui") or cur:IsA("StarterGui") then break end
        cur = cur.Parent
    end
    local vs = workspace.CurrentCamera.ViewportSize
    local pos, size = g.AbsolutePosition, g.AbsoluteSize
    local inset = GuiService:GetGuiInset()
    local x, y = pos.X + inset.X, pos.Y + inset.Y
    return x + size.X > 0 and y + size.Y > 0 and x < vs.X and y < vs.Y
end

local function buttonOf(g)
    local cur = g
    while cur and cur:IsA("GuiObject") do
        if cur:IsA("GuiButton") then return cur end
        cur = cur.Parent
    end
    return nil
end

local function guiInfo(g)
    local inset = GuiService:GetGuiInset()
    local pos, size = g.AbsolutePosition, g.AbsoluteSize
    local btn = buttonOf(g)
    local okT, txt = pcall(function() return g.Text end)
    return {
        path = g:GetFullName(), class = g.ClassName, text = okT and txt or nil,
        x = math.floor(pos.X + inset.X + size.X / 2), y = math.floor(pos.Y + inset.Y + size.Y / 2),
        w = math.floor(size.X), h = math.floor(size.Y), visible = isShown(g),
        button = btn and btn:GetFullName() or nil,
    }
end

-- text matches exactly (case-insensitive) beat substring matches, shown beats hidden, buttons beat labels
local function findGuis(a)
    if a.path then
        local inst = resolve(a.path)
        if inst:IsA("LayerCollector") then
            local list = {}
            for _, d in inst:GetDescendants() do
                if d:IsA("GuiObject") then table.insert(list, d) end
            end
            return list, true
        end
        return {inst}, false
    end

    local want = tostring(a.text or ""):lower()
    if want == "" then error("pass text or path", 0) end
    local hits = {}
    for _, root in guiRoots() do
        for _, d in root:GetDescendants() do
            if not d:IsA("GuiObject") then continue end
            local okT, txt = pcall(function() return d.Text end)
            local t = okT and typeof(txt) == "string" and txt:lower() or ""
            local score
            if t == want then score = 0
            elseif d.Name:lower() == want then score = 1
            elseif t ~= "" and t:find(want, 1, true) then score = 2
            elseif d.Name:lower():find(want, 1, true) then score = 3
            end
            if not score then continue end
            if not isShown(d) then score += 10 end
            if not buttonOf(d) then score += 0.5 end
            table.insert(hits, {d, score})
        end
    end
    table.sort(hits, function(x, y) return x[2] < y[2] end)
    local list = {}
    for _, h in hits do table.insert(list, h[1]) end
    return list, false
end

ops.findGui = function(a)
    local deadline = os.clock() + (a.wait or 0)
    local list, isLayer
    repeat
        local ok, res, layer = pcall(findGuis, a)
        if ok then list, isLayer = res, layer end
        if list and #list > 0 then break end
        task.wait(0.1)
    until os.clock() > deadline
    if not list or #list == 0 then return {} end

    -- a whole screen gui: just its buttons, they're what anyone wants to click
    local out = {}
    for _, g in list do
        if isLayer and not g:IsA("GuiButton") then continue end
        table.insert(out, guiInfo(g))
        if #out >= (a.limit or 20) then break end
    end
    return out
end

local selectedRestore = nil

-- point gamepad selection at the button; the hub then posts Enter, which fires Activated even unfocused
ops.guiSelect = function(a)
    local deadline = os.clock() + (a.wait or 0)
    local target, lastErr
    repeat
        local ok, list, isLayer = pcall(findGuis, a)
        if ok then
            -- a whole ScreenGui only makes sense to click when it has exactly one visible button
            if isLayer then
                local btns = {}
                for _, g in list do
                    if g:IsA("GuiButton") and isShown(g) then table.insert(btns, g) end
                end
                if #btns == 1 then target = btns[1] end
                if #btns > 1 then
                    local names = {}
                    for i = 1, math.min(#btns, 15) do table.insert(names, btns[i]:GetFullName()) end
                    error(a.path .. " is a ScreenGui with " .. #btns .. " visible buttons, click one of them:\n" .. table.concat(names, "\n"), 0)
                end
            else
                for _, g in list do
                    if isShown(g) or a.hidden then target = g break end
                end
            end
        else
            lastErr = list
        end
        if target then break end
        task.wait(0.1)
    until os.clock() > deadline
    if not target then error("no visible gui matches " .. tostring(a.text or a.path) .. (lastErr and (" (" .. tostring(lastErr) .. ")") or ""), 0) end

    -- a row/frame that isn't a button itself: use the one visible button inside it (a toggle, a RUN button)
    if not buttonOf(target) then
        local inner = {}
        for _, d in target:GetDescendants() do
            if d:IsA("GuiButton") and isShown(d) then table.insert(inner, d) end
        end
        if #inner == 1 then target = inner[1] end
        if #inner > 1 then
            local names = {}
            for i = 1, math.min(#inner, 15) do table.insert(names, inner[i]:GetFullName()) end
            error(target:GetFullName() .. " has " .. #inner .. " visible buttons inside, click one of them:\n" .. table.concat(names, "\n"), 0)
        end
    end

    local inf = guiInfo(target)
    local btn = buttonOf(target)
    if not btn then
        inf.noButton = true
        return inf
    end
    selectedRestore = {btn, btn.Selectable}
    btn.Selectable = true
    GuiService.SelectedObject = btn
    inf.selected = btn:GetFullName()
    return inf
end

ops.guiRelease = function()
    if GuiService.SelectedObject and selectedRestore and GuiService.SelectedObject == selectedRestore[1] then
        GuiService.SelectedObject = nil
    end
    if selectedRestore then
        pcall(function() selectedRestore[1].Selectable = selectedRestore[2] end)
        selectedRestore = nil
    end
    return "ok"
end

-- anything typing into a textbox (chat, a search field) eats posted keys
ops.releaseFocus = function()
    local ok, box = pcall(function() return game:GetService("UserInputService"):GetFocusedTextBox() end)
    if ok and box then
        pcall(function() box:ReleaseFocus() end)
        return "released " .. box:GetFullName()
    end
    return "nothing focused"
end

ops.walkTo = function(a)
    local p = Players.LocalPlayer
    if not p then error("walk_to needs a play client", 0) end
    local c = p.Character
    local hum = c and c:FindFirstChildOfClass("Humanoid")
    local rootPart = c and c:FindFirstChild("HumanoidRootPart")
    if not hum or not rootPart then error("character isn't spawned", 0) end

    local goal
    if a.path then
        local inst = resolve(a.path)
        goal = inst:IsA("Model") and inst:GetPivot().Position or inst.Position
    else
        goal = Vector3.new(a.x or 0, a.y or rootPart.Position.Y, a.z or 0)
    end

    local oldSpeed = hum.WalkSpeed
    if a.speed then hum.WalkSpeed = oldSpeed * a.speed end
    local done, reached = false, false
    local conn = hum.MoveToFinished:Connect(function(ok) done, reached = true, ok end)
    hum:MoveTo(goal)
    local start = os.clock()
    local timeout = a.timeout or 15
    -- MoveTo gives up by itself after 8s, so keep re-issuing it until we arrive or time out
    while not done and os.clock() - start < timeout do
        task.wait(0.25)
        if not done and os.clock() - start > 7 then hum:MoveTo(goal) end
    end
    conn:Disconnect()
    hum.WalkSpeed = oldSpeed
    local pos = rootPart.Position
    return {reached = reached, position = encode(pos), distance = r((Vector3.new(goal.X, pos.Y, goal.Z) - pos).Magnitude), elapsed = r(os.clock() - start)}
end

--[[
    game context: the code goes into a real Script (server) or LocalScript (client) so require()
    hands back the same module tables the game's own scripts are using. the plugin's require gets
    its own separate copies, which is why calling Weapons.x() from plain run did nothing.
    the wrapper sits on line 1 so error line numbers still match what was sent. results come back
    over a BindableEvent, compile errors are fished out of the output by the script's unique name.
]]
ops.runGame = function(a)
    local holder, cls
    if role == "server" then
        cls, holder = "Script", game:GetService("ServerScriptService")
    elseif role == "client" then
        local p = Players.LocalPlayer
        cls, holder = "LocalScript", p and (p:FindFirstChild("PlayerScripts") or p:WaitForChild("PlayerScripts", 5))
    else
        error("context game needs a playtest, edit mode has no game scripts running (use the default plugin context)", 0)
    end
    if not holder then error("no PlayerScripts to run in yet", 0) end

    local name = "__mcp_" .. HttpService:GenerateGUID(false):sub(1, 8)
    local ev = Instance.new("BindableEvent")
    ev.Name = "__r"
    local s = Instance.new(cls)
    s.Name = name
    s.Archivable = false
    if a.args ~= nil then s:SetAttribute("__args", HttpService:JSONEncode(a.args)) end
    s.Source = 'local __r=script:WaitForChild("__r");local __o={};local args=script:GetAttribute("__args");if args then args=game:GetService("HttpService"):JSONDecode(args) end;'
        .. 'local function __c(p,...) local t=table.pack(...) for i=1,t.n do t[i]=tostring(t[i]) end table.insert(__o,p..table.concat(t," ",1,t.n)) end;'
        .. 'local print=function(...) __c("",...) print(...) end;local warn=function(...) __c("[warn] ",...) warn(...) end;'
        -- same shortcuts as plugin context; char/hum/root are whatever they were when the code started
        .. 'local player=game:GetService("Players").LocalPlayer;local char=player and player.Character;local hum=char and char:FindFirstChildOfClass("Humanoid");'
        .. 'local root=char and char:FindFirstChild("HumanoidRootPart");local gui=player and player:FindFirstChild("PlayerGui");'
        .. 'local __res=table.pack(xpcall(function() ' .. a.code .. '\nend,debug.traceback));__r:Fire(__o,__res.n,table.unpack(__res,1,__res.n))'

    local got
    ev.Event:Connect(function(o, n, ...) got = {o, n, table.pack(...)} end)
    ev.Parent = s
    local seq = logSeq
    s.Parent = holder

    local start = os.clock()
    local timeout = a.timeout or 30
    local compileErr
    while not got and os.clock() - start < timeout do
        task.wait()
        for _, e in logs do
            if e.seq > seq and e.kind == "error" and e.msg:find(name, 1, true) then compileErr = e.msg break end
        end
        if compileErr then break end
    end
    -- destroying the script also kills every connection it made, persist keeps hooks/listeners alive till play ends
    if not a.persist or compileErr then s:Destroy() end

    if compileErr then error("compile error: " .. compileErr:gsub("[%w%._]*" .. name, "code"), 0) end
    if not got then error("game script didn't finish within " .. timeout .. "s (it may still be running)", 0) end
    local output = table.concat(got[1], "\n")
    local res = got[3]
    if not res[1] then return {ok = false, output = output, error = tostring(res[2])} end
    local returns = {}
    for i = 2, got[2] do returns[i - 1] = encode(res[i]) end
    return {ok = true, output = output, returns = returns}
end

ops.source = function(a)
    local s = resolve(a.path)
    if not s:IsA("LuaSourceContainer") then error(a.path .. " is a " .. s.ClassName .. ", not a script", 0) end
    return {path = s:GetFullName(), class = s.ClassName, source = readSource(s)}
end

-- every script's path, class and size, cheap enough for fuzzy search on the hub side
ops.scripts = function(a)
    local out = {}
    for _, root in rootList(a.root) do
        for _, d in root:GetDescendants() do
            if not d:IsA("LuaSourceContainer") then continue end
            table.insert(out, {d:GetFullName(), d.ClassName, #readSource(d)})
        end
    end
    return out
end

------ Comms ------
--[[
    play clients can't make http requests at all ("can only be executed by game server"), so the
    server copy of this plugin relays for them over a hidden RemoteEvent:
    hub -> server plugin (op "relay") -> FireClient -> client plugin runs the op -> FireServer back
]]
local relayName = "__StudioMCP_Relay"
local clientsReady = {}    -- player -> true once their client plugin said hello
local relayWaits = {}      -- relay id -> waiting thread
local relayCounter = 0
local clientFps = {}       -- player name -> fps their client last reported
local pushInfo             -- forward declared, tells the hub the client list changed

local function clientNames()
    local names = {}
    for p in clientsReady do
        if p.Parent then table.insert(names, p.Name) end
    end
    table.sort(names)
    return names
end

local function info()
    local marker = game:GetService("ReplicatedStorage"):FindFirstChild(markerName)
    return {
        sid = sid, role = role, place = game.Name, placeId = game.PlaceId, gameId = game.GameId,
        launch = marker and marker.Value or nil, version = pluginVersion,
        clients = role == "server" and clientNames() or nil,
    }
end

local function post(route, body)
    return HttpService:RequestAsync({
        Url = hubUrl .. route,
        Method = "POST",
        Headers = {["Content-Type"] = "application/json"},
        Body = body,
    })
end

pushInfo = function()
    pcall(post, "/info", HttpService:JSONEncode(info()))
end

local function runOp(op, args)
    local fn = ops[op]
    if not fn then return false, "plugin has no op '" .. tostring(op) .. "' (old plugin version?)" end
    return xpcall(fn, function(e) return tostring(e) end, args or {})
end

if role == "server" then
    local relay = Instance.new("RemoteEvent")
    relay.Name = relayName
    relay.Archivable = false
    relay.Parent = game:GetService("ReplicatedStorage")

    relay.OnServerEvent:Connect(function(player, kind, id, ok, result, cfps)
        if cfps then clientFps[player.Name] = cfps end
        if kind == "hello" then
            clientsReady[player] = true
            pushInfo()
            return
        end
        local waiter = relayWaits[id]
        if not waiter then return end
        relayWaits[id] = nil
        task.spawn(waiter, ok, result)
    end)

    game:GetService("Players").PlayerRemoving:Connect(function(p)
        clientsReady[p] = nil
        pushInfo()
    end)

    ops.relay = function(a)
        local target
        for p in clientsReady do
            if p.Parent and (not a.player or p.Name:lower() == tostring(a.player):lower()) then target = p break end
        end
        if not target then error("no client " .. (a.player and ("named " .. a.player) or "") .. " is connected", 0) end

        relayCounter += 1
        local id = relayCounter
        relayWaits[id] = coroutine.running()
        local timeout = a.timeout or 60
        task.delay(timeout, function()
            local waiter = relayWaits[id]
            if not waiter then return end
            relayWaits[id] = nil
            task.spawn(waiter, false, "client didn't answer within " .. timeout .. "s")
        end)
        relay:FireClient(target, id, a.op, a.args)
        local ok, result = coroutine.yield()
        if not ok then error(result, 0) end
        return result
    end
end

if role == "client" then
    task.spawn(function()
        local relay = game:GetService("ReplicatedStorage"):WaitForChild(relayName, 60)
        if not relay then return end -- server copy of the plugin isn't there (disabled?), nothing to talk to
        relay.OnClientEvent:Connect(function(id, op, args)
            local ok, result = runOp(op, args)
            relay:FireServer("result", id, ok, ok and result or tostring(result), fps)
        end)
        relay:FireServer("hello")
    end)
end

local function handle(cmd)
    local ok, result = runOp(cmd.op, cmd.args)
    local body = {sid = sid, id = cmd.id, ok = ok, fps = fps, clientFps = role == "server" and clientFps or nil}
    if ok then body.result = result else body.error = tostring(result) end
    local encOk, json = pcall(function() return HttpService:JSONEncode(body) end)
    if not encOk then
        json = HttpService:JSONEncode({sid = sid, id = cmd.id, ok = false, error = "couldn't encode result: " .. tostring(json)})
    end
    pcall(post, "/result", json)
end

-- toolbar toggle, edit dm only (play dms would stack duplicate buttons)
if role == "edit" then
    local toolbar = plugin:CreateToolbar("StudioMCP")
    local button = toolbar:CreateButton("StudioMCP", "Connect this Studio to the StudioMCP hub", "rbxassetid://4458901886", "MCP")
    button.ClickableWhenViewportHidden = true
    button:SetActive(enabled)
    button.Click:Connect(function()
        enabled = not enabled
        plugin:SetSetting("StudioMCP_Enabled", enabled)
        button:SetActive(enabled)
        print("[StudioMCP] " .. (enabled and "connected" or "disconnected"))
        if not enabled then pcall(post, "/bye", HttpService:JSONEncode({sid = sid})) end
    end)
end

plugin.Unloading:Connect(function()
    alive = false
    pcall(post, "/bye", HttpService:JSONEncode({sid = sid}))
end)

-- ===== main loop =====
-- clients have no http, everything reaches them through the relay above
if role == "client" then return end

local wasConnected = false
while alive do
    if not enabled then
        task.wait(1)
        continue
    end

    local ok, res = pcall(post, "/poll", HttpService:JSONEncode(info()))
    if not ok or not res.Success then
        if wasConnected then print("[StudioMCP] lost the hub, retrying") end
        wasConnected = false
        task.wait(retryDelay)
        continue
    end
    if not wasConnected and role == "edit" then print("[StudioMCP] connected") end
    wasConnected = true

    local decodeOk, data = pcall(function() return HttpService:JSONDecode(res.Body) end)
    if decodeOk and data.cmds then
        for _, cmd in data.cmds do task.spawn(handle, cmd) end
    end
end
