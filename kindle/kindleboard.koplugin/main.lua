local WidgetContainer = require("ui/widget/container/widgetcontainer")
local Menu = require("ui/widget/menu")
local TextViewer = require("ui/widget/textviewer")
local InputDialog = require("ui/widget/inputdialog")
local ConfirmBox = require("ui/widget/confirmbox")
local InfoMessage = require("ui/widget/infomessage")
local UIManager = require("ui/uimanager")
local NetworkMgr = require("ui/network/manager")
local DataStorage = require("datastorage")
local Device = require("device")
local Version = require("version")
local JSON = require("rapidjson")
local Model = require("kb_model")
local Storage = require("kb_storage")
local Transport = require("kb_transport")
local GitHub = require("kb_github")
local _ = require("gettext")

local KindleBoard = WidgetContainer:extend{
    name = "kindleboard",
    is_doc_only = false,
    plugin_version = "0.1.0",
}

function KindleBoard:init()
    self.ui.menu:registerToMainMenu(self)
    self.storage = Storage.new(DataStorage:getSettingsDir())
    self.status = "Not connected yet."
    self.poll_callback = function()
        if not self.active or self.suspended then return end
        if not self.editing and not self.modal then self:sync(true) end
        self:schedulePoll()
    end
end

function KindleBoard:message(text)
    UIManager:show(InfoMessage:new{ text = text })
end

function KindleBoard:ensureLoaded()
    if self.local_state then return true end
    local state, err = self.storage:load()
    if err then self:message(err); return false end
    if not state then
        local device_id
        device_id, err = Storage.randomId()
        if not device_id then self:message(err); return false end
        state = Model.fresh(device_id)
        local saved
        saved, err = self.storage:save(state)
        if not saved then self:message(err); return false end
    end
    local token
    token, err = self.storage:readToken()
    if not token then self:message(err); return false end
    self.github = GitHub.new(Transport.new(), token)
    self.local_state = state
    return true
end

function KindleBoard:save(next_state)
    local ok, err = self.storage:save(next_state)
    if not ok then self:message(err); return false end
    self.local_state = next_state
    return true
end

function KindleBoard:addToMainMenu(menu_items)
    menu_items.kindleboard = {
        text = _("KindleBoard"),
        sorting_hint = "more_tools",
        sub_item_table = {
            { text = _("Open board"), callback = function() self:openBoard() end },
            { text = _("Set GitHub token"), callback = function() self:setToken() end },
            { text = _("Connection diagnostics"), callback = function() self:diagnostics() end },
        },
    }
end

function KindleBoard:present(widget)
    local previous = self.view
    self.view = nil
    if previous then UIManager:close(previous) end
    self.view = widget
    UIManager:show(widget)
end

function KindleBoard:menu(title, items, closing)
    local menu
    menu = Menu:new{
        title = title, item_table = items, items_max_lines = 2,
        width = Device.screen:getWidth(), height = Device.screen:getHeight(),
        is_borderless = true, is_popout = false,
        onMenuSelect = function(_, item)
            if item.select_enabled ~= false and item.callback then item.callback() end
            return true
        end,
        close_callback = function()
            if self.view ~= menu then return end
            self.view = nil
            if closing then closing() else self:stop() end
        end,
    }
    self:present(menu)
end

function KindleBoard:openBoard()
    if not self:ensureLoaded() then return end
    self.active, self.suspended, self.editing = true, false, false
    self:showFeed()
    NetworkMgr:runWhenConnected(function()
        if self.active then self:sync(false); self:schedulePoll() end
    end)
    self:schedulePoll()
end

function KindleBoard:showFeed()
    self.editing = false
    local state = self.local_state
    local answered = state.filter == "answered"
    local items = {
        {
            text = answered and _("Show inbox") or _("Show answered cards"),
            mandatory = tostring(#Model.cards(state, answered and "inbox" or "answered")),
            callback = function()
                local next_state = Model.clone(self.local_state)
                next_state.filter = answered and "inbox" or "answered"
                if self:save(next_state) then self:showFeed() end
            end,
        },
        {
            text = _("Sync now") .. " (" .. #state.pending .. " pending)",
            callback = function()
                NetworkMgr:runWhenConnected(function() if self.active then self:sync(false) end end)
            end,
        },
        { text = self.status, select_enabled = false },
        { text = _("GitHub token / settings"), callback = function() self:settings() end },
    }
    if self.conflict then
        items[#items + 1] = {
            text = _("Review queued-answer conflict"),
            callback = function() self:resolveConflict() end,
        }
    end
    local cards = Model.cards(state, answered and "answered" or "inbox")
    for _index, entry in ipairs(cards) do
        local card = entry
        local response = Model.latest(state, card.id, card.revision)
        items[#items + 1] = {
            text = (card.historical and "[Earlier] " or "") .. card.title,
            mandatory = response and (response.receivedAt and _("Answered") or _("Pending"))
                or (card.type == "info" and _("Info") or _("Question")),
            callback = function() self:showCard(card) end,
        }
    end
    if #cards == 0 then
        items[#items + 1] = {
            text = answered and _("No answered cards yet.") or _("No new cards. Publish one on the author website."),
            select_enabled = false,
        }
    end
    self.screen_kind = "feed"
    self:menu(answered and _("KindleBoard - Answered") or _("KindleBoard - Inbox"), items)
end

function KindleBoard:showCard(card)
    self.screen_kind = "card"
    local response = Model.latest(self.local_state, card.id, card.revision)
    local text = card.body .. "\n\nRevision " .. card.revision
    if response then
        text = text .. "\n\nYour answer: " .. Model.answerText(response)
            .. "\n" .. response.clientCreatedAt
            .. (response.receivedAt and "\nSynced" or "\nPending sync")
    end
    local buttons = {}
    if card.type ~= "info" then
        buttons[#buttons + 1] = {{
            text = response and _("Edit answer") or _("Answer question"),
            callback = function() self:choose(card) end,
        }}
    end
    buttons[#buttons + 1] = {
        { text = _("Back"), callback = function() self:showFeed() end },
        { text = _("History"), enabled = response ~= nil, callback = function() self:history(card) end },
    }
    self:present(TextViewer:new{
        title = card.title, title_multilines = true, text = text, force_txt = true,
        show_menu = false, buttons_table = buttons,
        close_callback = function() self.view = nil; self:showFeed() end,
    })
end

function KindleBoard:choose(card)
    self.editing = true
    self.screen_kind = "answer"
    local draft_key = Model.key(card)
    local draft = self.local_state.drafts[draft_key]
    if not draft then
        local previous = Model.latest(self.local_state, card.id, card.revision)
        local next_state = Model.clone(self.local_state)
        next_state.drafts[draft_key] = {
            selected = previous and Model.clone(previous.selectedOptionIds) or JSON.array(),
        }
        if not self:save(next_state) then return end
        draft = self.local_state.drafts[draft_key]
    end
    local selected, items = {}, {}
    for _, id in ipairs(draft.selected) do selected[id] = true end
    for _, entry in ipairs(card.options) do
        local option = entry
        items[#items + 1] = {
            text = (selected[option.id] and "[x] " or "[ ] ") .. option.label,
            callback = function()
                local next_state = Model.clone(self.local_state)
                local choices = JSON.array()
                if card.type == "multiple" then
                    for _, candidate in ipairs(card.options) do
                        if (candidate.id == option.id and not selected[candidate.id])
                            or (candidate.id ~= option.id and selected[candidate.id]) then
                            choices[#choices + 1] = candidate.id
                        end
                    end
                else
                    choices[1] = option.id
                end
                next_state.drafts[draft_key].selected = choices
                if self:save(next_state) then self:choose(card) end
            end,
        }
    end
    items[#items + 1] = {
        text = Model.latest(self.local_state, card.id, card.revision) and _("Save changes") or _("Submit answer"),
        callback = function()
            local next_state, err = Model.queue(self.local_state, card,
                self.local_state.drafts[draft_key].selected, os.date("!%Y-%m-%dT%H:%M:%SZ"))
            if not next_state then self:message(err); return end
            if not self:save(next_state) then return end
            self.editing = false
            self:showFeed()
            self:sync(true)
        end,
    }
    items[#items + 1] = {
        text = _("Back (keep draft)"),
        callback = function() self.editing = false; self:showCard(card) end,
    }
    self:menu(card.type == "multiple" and _("Choose one or more") or _("Choose one"),
        items, function() self.editing = false; self:showCard(card) end)
end

function KindleBoard:history(card)
    local lines = {}
    for _, event in ipairs(Model.events(self.local_state)) do
        if event.cardId == card.id and event.cardRevision == card.revision then
            lines[#lines + 1] = event.clientCreatedAt .. " UTC\n"
                .. (event.kind == "edited" and "Edited: " or "Submitted: ")
                .. Model.answerText(event) .. (event.receivedAt and "\nSynced\n" or "\nPending sync\n")
        end
    end
    self:present(TextViewer:new{
        title = _("Answer history"), text = table.concat(lines, "\n"), force_txt = true,
        close_callback = function() self.view = nil; self:showCard(card) end,
    })
end

function KindleBoard:schedulePoll()
    UIManager:unschedule(self.poll_callback)
    if self.active and not self.suspended and self.local_state.autoRefresh ~= false then
        UIManager:scheduleIn(self.github.token ~= "" and 5 or 180, self.poll_callback)
    end
end

function KindleBoard:sync(automatic)
    if self.syncing or self.suspended or not self.github then return end
    if not NetworkMgr:isConnected() then
        local previous_status = self.status
        self.status = "Offline. Cached cards and queued answers are kept."
        if self.active and self.screen_kind == "feed" and previous_status ~= self.status then self:showFeed() end
        if not automatic then self:message(self.status) end
        return
    end
    self.syncing = true
    local ok, next_state, status, code = pcall(self.github.sync, self.github, self.local_state, not automatic)
    self.syncing = false
    if not ok then
        next_state, status = nil, "Sync failed safely. Cached cards and pending answers are kept."
    end
    local previous_status = self.status
    self.status = status
    self.conflict = code == 409
    local changed = next_state and (next_state.cache.revision ~= self.local_state.cache.revision
        or #next_state.pending ~= #self.local_state.pending)
    if next_state and (not changed or self:save(next_state)) then
        self.last_sync = os.date("!%Y-%m-%dT%H:%M:%SZ")
    end
    if self.active and self.screen_kind == "feed" and (changed or previous_status ~= status) then self:showFeed() end
    if not automatic and (not next_state or code) then self:message(status) end
end

function KindleBoard:setToken()
    if not self:ensureLoaded() then return end
    self.modal = true
    local dialog
    local function close()
        UIManager:close(dialog)
        self.modal = false
    end
    dialog = InputDialog:new{
        title = _("GitHub token (stored only on this device)"),
        input = "", text_type = "password",
        description = _("Use a fine-grained token for dorukcanbilen/KindleBoard with Contents read/write. It is saved unencrypted in KOReader settings. Leave empty to forget the saved token."),
        close_callback = function() self.modal = false end,
        buttons = {{
            { text = _("Cancel"), callback = close },
            { text = _("Save locally"), callback = function()
                local token = dialog:getInputText():match("^%s*(.-)%s*$")
                local saved, err = self.storage:saveToken(token)
                if not saved then self:message(err); return end
                self.github = GitHub.new(Transport.new(), token)
                close()
                if self.active then self:sync(true); self:showFeed(); self:schedulePoll() end
            end },
        }},
    }
    UIManager:show(dialog)
    dialog:onShowKeyboard()
end

function KindleBoard:settings()
    local automatic = self.local_state.autoRefresh ~= false
    self.screen_kind = "settings"
    self:menu(_("KindleBoard settings"), {
        { text = _("Set / forget GitHub token"), callback = function() self:setToken() end },
        { text = (automatic and "[x] " or "[ ] ") .. _("Auto refresh while board is open"),
            callback = function()
                local next_state = Model.clone(self.local_state)
                next_state.autoRefresh = not automatic
                if self:save(next_state) then self:schedulePoll(); self:settings() end
            end },
        { text = _("Connection diagnostics"), callback = function() self:diagnostics() end },
        { text = _("Back"), callback = function() self:showFeed() end },
    }, function() self:showFeed() end)
end

function KindleBoard:diagnostics()
    if not self:ensureLoaded() then return end
    local state = self.local_state
    local text = "KindleBoard " .. self.plugin_version
        .. "\nKOReader " .. Version:getShortVersion()
        .. "\nDevice: " .. tostring(Device.model)
        .. "\nScreen: " .. Device.screen:getWidth() .. " x " .. Device.screen:getHeight()
        .. "\nRepository: dorukcanbilen/KindleBoard (main)"
        .. "\nToken configured: " .. (self.github.token ~= "" and "yes" or "no")
        .. "\nDevice ID: " .. state.deviceId
        .. "\nCached cards: " .. #state.cache.cards
        .. "\nContent revision: " .. state.cache.revision
        .. "\nPending answers: " .. #state.pending
        .. "\nLast check (UTC): " .. (self.last_sync or "not checked this session")
        .. "\nStatus: " .. self.status
        .. "\n\nWhile open: 5-second authenticated sync; public reads every 3 minutes."
        .. "\nTLS: peer certificate + hostname verification required."
        .. "\nSleep-time waking is NOT enabled in this test build."
        .. "\n\nLocal data: " .. self.storage.path
        .. "\nLocal token: " .. self.storage.token_path
        .. "\nDo not share the token file or upload it to GitHub."
    local viewer
    viewer = TextViewer:new{
        title = _("KindleBoard diagnostics"), text = text, force_txt = true,
        close_callback = function()
            self.view = nil
            if self.active then self:showFeed() end
        end,
    }
    self.screen_kind = "diagnostics"
    self:present(viewer)
end

function KindleBoard:resolveConflict()
    local pending = self.local_state.pending[1]
    if not pending then return end
    local current
    for _, event in ipairs(self.local_state.cache.responses) do
        if event.deviceId == pending.deviceId and event.cardId == pending.cardId
            and event.cardRevision == pending.cardRevision then current = event end
    end
    UIManager:show(ConfirmBox:new{
        text = "Saved: " .. (current and Model.answerText(current) or "None")
            .. "\nQueued: " .. Model.answerText(pending)
            .. "\n\nSave queued answers as new edits after the current answers? Existing history is kept.",
        ok_text = _("Save as new edits"),
        ok_callback = function()
            local next_state, err = Model.rebase(self.local_state)
            if not next_state then self:message(err); return end
            if self:save(next_state) then self.conflict = false; self:sync(true); self:showFeed() end
        end,
    })
end

function KindleBoard:stop()
    self.active, self.editing = false, false
    UIManager:unschedule(self.poll_callback)
end

function KindleBoard:onSuspend()
    self.suspended = true
    UIManager:unschedule(self.poll_callback)
end

function KindleBoard:onResume()
    self.suspended = false
    if self.active then self:schedulePoll() end
end

function KindleBoard:onCloseDocument() self:stop() end
function KindleBoard:onClose() self:stop() end
function KindleBoard:onExit() self:stop() end

return KindleBoard
