local JSON = require("rapidjson")
local mime = require("mime")
local Model = require("kb_model")
local GitHub = {}
GitHub.__index = GitHub

function GitHub.new(transport, token, clock)
    return setmetatable({
        transport = transport, token = token or "", clock = clock or os.time,
        blocked_until = 0, fetched_at = 0,
    }, GitHub)
end

function GitHub:request(method, payload, conditional)
    if self.clock() < self.blocked_until then
        return nil, "GitHub rate limited. Retry after " .. os.date("%H:%M", self.blocked_until) .. ".", 429
    end
    local response, err = self.transport:request(method, payload, self.token,
        conditional and self.etag or nil)
    if not response then return nil, err end
    local status, headers = response.status, response.headers
    if status == 429 or (status == 403
        and (headers["x-ratelimit-remaining"] == "0" or headers["retry-after"])) then
        self.blocked_until = math.max(self.clock() + 60,
            tonumber(headers["x-ratelimit-reset"]) or 0,
            self.clock() + (tonumber(headers["retry-after"]) or 0))
        return nil, "GitHub rate limited. Keep pending answers and retry later.", 429
    end
    if status ~= 200 and status ~= 201 and status ~= 304 then
        local messages = {
            [401] = "Invalid or expired token. Set a new token in KindleBoard.",
            [403] = "Access denied. The token needs Contents read/write access to KindleBoard.",
            [404] = "Repository data is missing or the token cannot access it.",
            [409] = "The repository changed while saving.",
            [422] = "GitHub rejected the write. Check token permissions and try again.",
        }
        return nil, messages[status] or "GitHub request failed; pending answers are kept.", status
    end
    return response
end

function GitHub:fetch(force)
    if not force and self.document and self.token == "" and self.clock() - self.fetched_at < 180 then
        return Model.clone(self.document)
    end
    local response, err, code = self:request("GET", nil, not force)
    if not response then return nil, err, code end
    if response.status == 304 and self.document then return Model.clone(self.document) end
    local envelope = JSON.decode(response.body)
    if type(envelope) ~= "table" or type(envelope.content) ~= "string"
        or envelope.encoding ~= "base64" or type(envelope.sha) ~= "string"
        or type(envelope.size) ~= "number" or envelope.size > 850000 then
        return nil, "GitHub data is invalid or exceeds the 850 KB POC limit.", 413
    end
    local content = mime.unb64(envelope.content:gsub("%s", ""))
    if not content or #content > 850000 then return nil, "Invalid GitHub data encoding.", 400 end
    local state, validation_error = Model.validate(JSON.decode(content))
    if not state then return nil, validation_error, 400 end
    self.document = { state = state, sha = envelope.sha }
    self.etag = response.headers.etag
    self.fetched_at = self.clock()
    return Model.clone(self.document)
end

function GitHub:sync(local_state, force)
    local latest_document
    for attempt = 1, 4 do
        local document, err, code = self:fetch(force or #local_state.pending > 0)
        if not document then return nil, err, code end
        latest_document = document
        local updated = Model.clone(local_state)
        updated.cache = Model.clone(document.state)
        if #local_state.pending == 0 then return updated, "Connected to GitHub." end
        if self.token == "" then return updated, "Questions updated. Set a token to sync queued answers.", 401 end
        local merged = document.state
        for _, event in ipairs(local_state.pending) do
            merged, err, code = Model.merge(merged, event, os.date("!%Y-%m-%dT%H:%M:%SZ", self.clock()))
            if not merged then return updated, err, code end
        end
        if merged.revision == document.state.revision then
            updated.pending = JSON.array()
            return updated, "All answers synced."
        end
        local content = JSON.encode(merged)
        if not content or #content > 850000 then return updated, "Repository storage limit reached.", 413 end
        local payload = JSON.encode({
            message = "KindleBoard: record Kindle answers [skip ci]", branch = "main",
            sha = document.sha, content = mime.b64(content),
        })
        local written
        written, err, code = self:request("PUT", payload)
        if written then
            self.document, self.etag = nil, nil
            updated.cache = merged
            updated.pending = JSON.array()
            return updated, "All answers synced."
        end
        if code == 401 or code == 403 or code == 404 or code == 429 then return updated, err, code end
        self.document, self.etag = nil, nil
        if attempt == 4 then
            local confirmed = self:fetch(true)
            if confirmed then
                local all_present = true
                for _, event in ipairs(local_state.pending) do
                    local _, _, _, duplicate = Model.merge(confirmed.state, event, event.clientCreatedAt)
                    if not duplicate then all_present = false end
                end
                if all_present then
                    updated.cache, updated.pending = confirmed.state, JSON.array()
                    return updated, "All answers synced."
                end
            end
            return updated, err or "Could not confirm upload. Answers remain queued.", code
        end
    end
    local updated = Model.clone(local_state)
    updated.cache = latest_document.state
    return updated, "Upload not confirmed. Answers remain queued."
end

return GitHub
