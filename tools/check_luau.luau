-- syntax check a luau file without studio: lune run tools/check_luau.luau <file>
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local process = require("@lune/process")
for _, f in process.args do
    local ok, err = pcall(luau.compile, fs.readFile(f))
    print((ok and "ok   " or "FAIL ") .. f .. (ok and "" or ("\n" .. tostring(err))))
    if not ok then process.exit(1) end
end
