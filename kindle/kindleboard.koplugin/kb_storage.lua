local JSON = require("rapidjson")
local Model = require("kb_model")
local Storage = {}
Storage.__index = Storage

function Storage.new(directory, dependencies)
    local deps = dependencies or {}
    return setmetatable({
        path = directory .. "/kindleboard-state.json",
        token_path = directory .. "/kindleboard-token.txt",
        io = deps.io or io, rename = deps.rename or os.rename,
    }, Storage)
end

function Storage:read(path)
    local file, _, code = self.io.open(path, "rb")
    if not file then
        if code == 2 then return nil end
        return nil, "Cannot read KindleBoard settings. Check storage permissions."
    end
    local content = file:read(2500001)
    file:close()
    if not content or #content > 2500000 then return nil, "Local KindleBoard data is too large." end
    return content
end

function Storage:write(path, content)
    local temporary = path .. ".tmp"
    local file = self.io.open(temporary, "wb")
    if not file then return nil, "Cannot create local data. Check free space." end
    local ok = file:write(content)
    local flushed = file:flush()
    local closed = file:close()
    if not ok or not flushed or not closed then
        return nil, "Could not save local data. Do not exit until storage is available."
    end
    local renamed = self.rename(temporary, path)
    if not renamed then return nil, "Could not replace the local data file. Existing data was kept." end
    local has_ffi, ffi = pcall(require, "ffi")
    if has_ffi then
        pcall(function()
            ffi.cdef("int chmod(const char *path, unsigned int mode);")
            ffi.C.chmod(path, 384)
        end)
    end
    return true
end

function Storage:load()
    local content, err = self:read(self.path)
    if not content then return nil, err end
    local state = JSON.decode(content)
    if type(state) ~= "table" or state.schemaVersion ~= 1 or type(state.deviceId) ~= "string"
        or type(state.pending) ~= "table" or type(state.drafts) ~= "table"
        or type(state.nextSequence) ~= "number" or state.nextSequence < 1
        or state.nextSequence % 1 ~= 0 then
        return nil, "Local data is invalid. Back it up before resetting; it may contain pending answers."
    end
    local valid, validation_error = Model.validate(state.cache)
    if not valid then return nil, validation_error end
    valid, validation_error = Model.validate({
        schemaVersion = 1, revision = 0, cards = JSON.array(), responses = state.pending,
    })
    if not valid then return nil, validation_error end
    for _, draft in pairs(state.drafts) do
        if type(draft) ~= "table" or type(draft.selected) ~= "table" then
            return nil, "Invalid local answer draft. Back up the data before resetting."
        end
    end
    JSON.array(state.pending)
    JSON.object(state.drafts)
    return state
end

function Storage:save(state)
    local content = JSON.encode(state)
    if not content then return nil, "Could not encode local state." end
    if #content > 2500000 then return nil, "Local storage limit reached. Sync pending answers first." end
    return self:write(self.path, content)
end

function Storage:readToken()
    local token, err = self:read(self.token_path)
    if err then return nil, err end
    token = token and token:match("^%s*(.-)%s*$") or ""
    if #token > 512 or (token ~= "" and not token:match("^[%w_]+$")) then
        return nil, "Invalid local token file. It must contain only the GitHub token."
    end
    return token
end

function Storage:saveToken(token)
    token = token:match("^%s*(.-)%s*$")
    if #token > 512 or (token ~= "" and not token:match("^[%w_]+$")) then
        return nil, "Invalid token format. Enter only the GitHub token, without spaces."
    end
    return self:write(self.token_path, token)
end

function Storage.randomId()
    local file = io.open("/dev/urandom", "rb")
    if not file then return nil, "Cannot generate a device ID." end
    local bytes = file:read(16)
    file:close()
    if not bytes or #bytes ~= 16 then return nil, "Cannot generate a device ID." end
    return "kindle-" .. (bytes:gsub(".", function(char) return string.format("%02x", char:byte()) end))
end

return Storage
