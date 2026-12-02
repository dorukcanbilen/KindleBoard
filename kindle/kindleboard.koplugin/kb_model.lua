local JSON = require("rapidjson")
local Model = {}

function Model.clone(value)
    if type(value) ~= "table" or value == JSON.null then return value end
    local copy = {}
    for key, entry in pairs(value) do copy[key] = Model.clone(entry) end
    return setmetatable(copy, getmetatable(value))
end

local function key(card)
    return card.id .. ":" .. card.revision
end

local function validVersion(version)
    if type(version) ~= "table" or type(version.title) ~= "string"
        or type(version.body) ~= "string" or type(version.options) ~= "table"
        or type(version.revision) ~= "number"
        or not ({ info = true, ["yes-no"] = true, single = true, multiple = true })[version.type] then
        return false
    end
    for _, option in ipairs(version.options) do
        if type(option) ~= "table" or type(option.id) ~= "string"
            or type(option.label) ~= "string" then return false end
    end
    JSON.array(version.options)
    return true
end

function Model.validate(state)
    if type(state) ~= "table" or state.schemaVersion ~= 1
        or type(state.revision) ~= "number" or type(state.cards) ~= "table"
        or type(state.responses) ~= "table" then
        return nil, "Unsupported GitHub data. Keep the last cached board."
    end
    JSON.array(state.cards)
    JSON.array(state.responses)
    if state.recentOperations then
        if type(state.recentOperations) ~= "table" then return nil, "Invalid operation history." end
        JSON.array(state.recentOperations)
    end
    for _, card in ipairs(state.cards) do
        if not validVersion(card) or type(card.id) ~= "string"
            or type(card.versions) ~= "table" then return nil, "Invalid card data." end
        JSON.array(card.versions)
        for _, version in ipairs(card.versions) do
            if not validVersion(version) then return nil, "Invalid question revision." end
        end
    end
    for _, event in ipairs(state.responses) do
        if type(event) ~= "table" or type(event.id) ~= "string"
            or type(event.deviceId) ~= "string" or type(event.cardId) ~= "string"
            or type(event.cardRevision) ~= "number" or type(event.selectedOptionIds) ~= "table"
            or type(event.question) ~= "table" or not validVersion(event.question) then
            return nil, "Invalid answer history."
        end
        JSON.array(event.selectedOptionIds)
    end
    return state
end

function Model.fresh(device_id)
    return {
        schemaVersion = 1, deviceId = device_id, nextSequence = 1,
        pending = JSON.array(), drafts = JSON.object(), filter = "inbox",
        cache = { schemaVersion = 1, revision = -1, cards = JSON.array(), responses = JSON.array() },
    }
end

function Model.events(local_state)
    local result, seen = {}, {}
    for _, event in ipairs(local_state.cache.responses) do
        if event.deviceId == local_state.deviceId then
            result[#result + 1] = event
            seen[event.id] = true
        end
    end
    for _, event in ipairs(local_state.pending) do
        if not seen[event.id] then result[#result + 1] = event end
    end
    return result
end

function Model.latest(local_state, card_id, revision)
    local result
    for _, event in ipairs(Model.events(local_state)) do
        if event.cardId == card_id and event.cardRevision == revision then result = event end
    end
    return result
end

function Model.cards(local_state, filter)
    local result = {}
    for _, card in ipairs(local_state.cache.cards) do
        if filter == "inbox" and not card.archived
            and not Model.latest(local_state, card.id, card.revision) then
            result[#result + 1] = card
        end
        for index = #card.versions, 1, -1 do
            local version = Model.clone(card.versions[index])
            version.id = card.id
            version.historical = card.archived or card.revision ~= version.revision
            local answered = Model.latest(local_state, card.id, version.revision)
            if (filter == "answered" and answered)
                or (filter == "inbox" and version.historical and not answered
                    and local_state.drafts[key(version)]) then
                result[#result + 1] = version
            end
        end
    end
    return result
end

local function validateSelection(card, selected)
    if card.type == "info" then return nil, "Information cards do not accept answers." end
    if type(selected) ~= "table" or #selected == 0 then return nil, "Select at least one option." end
    if card.type ~= "multiple" and #selected ~= 1 then return nil, "Select exactly one option." end
    local allowed, seen = {}, {}
    for _, option in ipairs(card.options) do allowed[option.id] = true end
    for _, id in ipairs(selected) do
        if not allowed[id] or seen[id] then return nil, "Invalid or duplicate option." end
        seen[id] = true
    end
    return true
end

function Model.queue(local_state, card, selected, now)
    local valid, err = validateSelection(card, selected)
    if not valid then return nil, err end
    local next_state = Model.clone(local_state)
    local previous = Model.latest(local_state, card.id, card.revision)
    local event = {
        id = local_state.deviceId .. "-" .. local_state.nextSequence,
        deviceId = local_state.deviceId, cardId = card.id, cardRevision = card.revision,
        previousEventId = previous and previous.id or JSON.null,
        selectedOptionIds = JSON.array(Model.clone(selected)),
        clientCreatedAt = now, kind = previous and "edited" or "submitted",
        question = {
            title = card.title, body = card.body, type = card.type,
            options = Model.clone(card.options), revision = card.revision,
            publishedAt = card.publishedAt or card.createdAt,
        },
    }
    next_state.nextSequence = next_state.nextSequence + 1
    next_state.pending[#next_state.pending + 1] = event
    next_state.drafts[key(card)] = nil
    return next_state
end

function Model.merge(remote, event, now)
    for _, saved in ipairs(remote.responses) do
        if saved.id == event.id then
            local same = saved.deviceId == event.deviceId and saved.cardId == event.cardId
                and saved.cardRevision == event.cardRevision
                and saved.previousEventId == event.previousEventId
                and saved.clientCreatedAt == event.clientCreatedAt
                and #saved.selectedOptionIds == #event.selectedOptionIds
            for index, value in ipairs(saved.selectedOptionIds) do
                same = same and event.selectedOptionIds[index] == value
            end
            if not same then return nil, "An event ID has conflicting data.", 409 end
            return remote, nil, nil, true
        end
    end
    local version
    for _, card in ipairs(remote.cards) do
        if card.id == event.cardId then
            for _, entry in ipairs(card.versions) do
                if entry.revision == event.cardRevision then version = entry end
            end
        end
    end
    if not version then return nil, "The original question revision is missing.", 404 end
    local valid, err = validateSelection(version, event.selectedOptionIds)
    if not valid then return nil, err, 400 end
    local previous
    for _, saved in ipairs(remote.responses) do
        if saved.deviceId == event.deviceId and saved.cardId == event.cardId
            and saved.cardRevision == event.cardRevision then previous = saved end
    end
    if (previous and previous.id or JSON.null) ~= event.previousEventId then
        return nil, "An answer changed elsewhere. Review the pending conflict before retrying.", 409
    end
    local next_state = Model.clone(remote)
    local saved = Model.clone(event)
    saved.receivedAt = now
    saved.sequence = #next_state.responses + 1
    saved.kind = previous and "edited" or "submitted"
    saved.question = Model.clone(version)
    next_state.responses[#next_state.responses + 1] = saved
    next_state.revision = next_state.revision + 1
    return next_state
end

function Model.answerText(event)
    local labels, result = {}, {}
    for _, option in ipairs(event.question.options) do labels[option.id] = option.label end
    for _, id in ipairs(event.selectedOptionIds) do result[#result + 1] = labels[id] or id end
    return table.concat(result, ", ")
end

function Model.rebase(local_state)
    local next_state = Model.clone(local_state)
    local projected = Model.clone(next_state.cache)
    local pending = JSON.array()
    for _, original in ipairs(local_state.pending) do
        local _, _, _, confirmed = Model.merge(projected, original, original.clientCreatedAt)
        if not confirmed then
            local event = Model.clone(original)
            local previous
            for _, saved in ipairs(projected.responses) do
                if saved.deviceId == event.deviceId and saved.cardId == event.cardId
                    and saved.cardRevision == event.cardRevision then previous = saved end
            end
            event.id = next_state.deviceId .. "-" .. next_state.nextSequence
            next_state.nextSequence = next_state.nextSequence + 1
            event.previousEventId = previous and previous.id or JSON.null
            local merged, err = Model.merge(projected, event, event.clientCreatedAt)
            if not merged then return nil, err end
            projected = merged
            pending[#pending + 1] = event
        end
    end
    next_state.pending = pending
    return next_state
end

Model.key = key
return Model
