import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import fengari from 'fengari';
import luaparse from 'luaparse';
import { applyMutation, validateState } from '../public/model.js';

const { lua, lauxlib, lualib, to_luastring, to_jsstring } = fengari;
const plugin = 'kindle/kindleboard.koplugin';
const fixture = { schemaVersion: 1, revision: 0, cards: [], responses: [] };
applyMutation(fixture, 'cards', 'POST', {
  title: 'Ready for caf\u00e9?', body: 'A question from the web.', type: 'yes-no',
}, { id: 'card-one', now: '2026-12-02T15:00:00.000Z' });
applyMutation(fixture, 'cards', 'POST', {
  title: 'Choose several', type: 'multiple', options: ['First', 'Second'],
}, { id: 'card-two', now: '2026-12-02T15:01:00.000Z' });
applyMutation(fixture, 'cards', 'POST', {
  title: 'A notice', type: 'info',
}, { id: 'card-info', now: '2026-12-02T15:02:00.000Z' });

function tag(L, index) {
  const absolute = lua.lua_absindex(L, index);
  if (!lua.lua_getmetatable(L, absolute)) return null;
  lua.lua_getfield(L, -1, to_luastring('__jsontype'));
  const type = lua.lua_isstring(L, -1) ? to_jsstring(lua.lua_tostring(L, -1)) : null;
  lua.lua_pop(L, 2);
  return type;
}

function fromLua(L, index) {
  const absolute = lua.lua_absindex(L, index);
  switch (lua.lua_type(L, absolute)) {
    case lua.LUA_TNIL: return null;
    case lua.LUA_TBOOLEAN: return lua.lua_toboolean(L, absolute);
    case lua.LUA_TNUMBER: return lua.lua_tonumber(L, absolute);
    case lua.LUA_TSTRING: return to_jsstring(lua.lua_tolstring(L, absolute));
    case lua.LUA_TTABLE: {
      const kind = tag(L, absolute);
      if (kind === 'null') return null;
      if (kind === 'array' || (kind !== 'object' && lua.lua_rawlen(L, absolute) > 0)) {
        const values = [];
        for (let index = 1; index <= lua.lua_rawlen(L, absolute); index++) {
          lua.lua_rawgeti(L, absolute, index);
          values.push(fromLua(L, -1));
          lua.lua_pop(L, 1);
        }
        return values;
      }
      const result = {};
      lua.lua_pushnil(L);
      while (lua.lua_next(L, absolute)) {
        result[fromLua(L, -2)] = fromLua(L, -1);
        lua.lua_pop(L, 1);
      }
      return result;
    }
    default: throw new Error('Unsupported Lua test value.');
  }
}

function pushLua(L, value) {
  if (value === null || value === undefined) {
    lua.lua_getglobal(L, to_luastring('_json_null'));
  } else if (typeof value === 'string') {
    lua.lua_pushstring(L, to_luastring(value));
  } else if (typeof value === 'number') {
    lua.lua_pushnumber(L, value);
  } else if (typeof value === 'boolean') {
    lua.lua_pushboolean(L, value);
  } else {
    lua.lua_newtable(L);
    const index = lua.lua_gettop(L);
    if (Array.isArray(value)) {
      value.forEach((entry, offset) => { pushLua(L, entry); lua.lua_rawseti(L, index, offset + 1); });
    } else {
      for (const [key, entry] of Object.entries(value)) {
        pushLua(L, entry);
        lua.lua_setfield(L, index, to_luastring(key));
      }
    }
    lua.lua_newtable(L);
    lua.lua_pushstring(L, to_luastring(Array.isArray(value) ? 'array' : 'object'));
    lua.lua_setfield(L, -2, to_luastring('__jsontype'));
    lua.lua_setmetatable(L, index);
  }
}

function evaluate(source, globals = {}) {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const execute = (text) => {
    const result = lauxlib.luaL_dostring(L, to_luastring(text));
    assert.equal(result, lua.LUA_OK, result === lua.LUA_OK ? '' : to_jsstring(lua.lua_tostring(L, -1)));
  };
  const register = (name, callback) => {
    lua.lua_pushcfunction(L, callback);
    lua.lua_setglobal(L, to_luastring(name));
  };
  register('_encode', (L) => {
    pushLua(L, JSON.stringify(fromLua(L, 1)));
    return 1;
  });
  register('_decode', (L) => {
    try { pushLua(L, JSON.parse(to_jsstring(lua.lua_tolstring(L, 1)))); }
    catch { lua.lua_pushnil(L); }
    return 1;
  });
  register('_b64', (L) => {
    pushLua(L, Buffer.from(lua.lua_tolstring(L, 1)).toString('base64'));
    return 1;
  });
  register('_unb64', (L) => {
    const value = Buffer.from(to_jsstring(lua.lua_tolstring(L, 1)), 'base64');
    lua.lua_pushlstring(L, value, value.length);
    return 1;
  });
  execute(`
    package.path = "./${plugin}/?.lua;" .. package.path
    _json_null = setmetatable({}, { __jsontype = "null" })
    package.preload.rapidjson = function()
      return {
        null = _json_null, encode = _encode, decode = _decode,
        array = function(t) return setmetatable(t or {}, { __jsontype = "array" }) end,
        object = function(t) return setmetatable(t or {}, { __jsontype = "object" }) end,
      }
    end
    package.preload.mime = function() return { b64 = _b64, unb64 = _unb64 } end
  `);
  for (const [key, value] of Object.entries({ REMOTE: fixture, ...globals })) {
    pushLua(L, value);
    lua.lua_setglobal(L, to_luastring(key));
  }
  execute(`
    JSON = require("rapidjson")
    Model = require("kb_model")
    assert(Model.validate(REMOTE))
    function fakeTransport()
      local transport = { remote = Model.clone(REMOTE), calls = 0, puts = 0 }
      function transport:request(method, payload, token, etag)
        self.calls = self.calls + 1
        if self.failure then return nil, "Offline" end
        if self.rateLimited then
          return {status=403,headers={["x-ratelimit-remaining"]="0",["retry-after"]="120"},body="{}"}
        end
        if method == "GET" then
          local content = JSON.encode(self.remote)
          return {status=200,headers={etag="etag-"..self.remote.revision},body=JSON.encode({
            sha="sha-"..self.remote.revision,encoding="base64",size=#content,content=_b64(content)
          })}
        end
        self.puts = self.puts + 1
        if token == "" then return {status=401,headers={},body="{}"} end
        local body = JSON.decode(payload)
        if self.conflict then
          self.conflict = false
          self.remote.revision = self.remote.revision + 1
          self.remote.otherWriter = "preserved"
          return {status=409,headers={},body="{}"}
        end
        assert(body.sha == "sha-"..self.remote.revision)
        self.remote = JSON.decode(_unb64(body.content))
        if self.loseAcknowledgement then
          self.loseAcknowledgement = false
          return nil, "Acknowledgement lost"
        end
        return {status=200,headers={},body="{}"}
      end
      return transport
    end
  `);
  execute(source);
  const result = fromLua(L, -1);
  lua.lua_close(L);
  return result;
}

test('all packaged Lua modules parse as Lua 5.1 for KOReader LuaJIT compatibility', async () => {
  for (const file of await readdir(plugin)) {
    if (file.endsWith('.lua')) {
      luaparse.parse(await readFile(`${plugin}/${file}`, 'utf8'), { luaVersion: '5.1' });
    }
  }
});

test('native queued submissions and edits interoperate with the browser model and preserve history', () => {
  const state = evaluate(`
    local local_state = Model.fresh("kindle-test")
    local_state.cache = Model.clone(REMOTE)
    local card = REMOTE.cards[3]
    local_state = assert(Model.queue(local_state, card, {"yes"}, "2026-12-02T16:00:00.000Z"))
    local_state = assert(Model.queue(local_state, card, {"no"}, "2026-12-02T16:01:00.000Z"))
    assert(#local_state.pending == 2 and local_state.nextSequence == 3)
    local merged = REMOTE
    for _, event in ipairs(local_state.pending) do
      merged = assert(Model.merge(merged, event, "2026-12-02T16:02:00.000Z"))
    end
    local duplicate, _, _, unchanged = Model.merge(merged, local_state.pending[1], "later")
    assert(unchanged and duplicate.revision == merged.revision)
    return merged
  `);
  validateState(state);
  assert.deepEqual(state.responses.map((event) => event.kind), ['submitted', 'edited']);
  assert.equal(state.responses[0].previousEventId, null);
  assert.equal(state.responses[0].question.title, 'Ready for caf\u00e9?');
  assert.equal(state.cards.find((card) => card.type === 'info').options.length, 0);
  const last = state.responses.at(-1);
  const result = applyMutation(state, 'responses', 'POST', {
    id: 'browser-edit', deviceId: last.deviceId, cardId: last.cardId, cardRevision: last.cardRevision,
    previousEventId: last.id, selectedOptionIds: ['yes'], clientCreatedAt: '2026-12-02T16:03:00.000Z',
  }, { id: 'unused', now: '2026-12-02T16:04:00.000Z' });
  assert.equal(result.value.kind, 'edited');
  assert.equal(state.responses.length, 3);
});

test('native choices reject invalid answers and retain old drafts and answers across question revisions', () => {
  evaluate(`
    local local_state = Model.fresh("kindle-test")
    local_state.cache = Model.clone(REMOTE)
    local card = REMOTE.cards[3]
    assert(not Model.queue(local_state, card, {}, "now"))
    assert(not Model.queue(local_state, card, {"yes","no"}, "now"))
    assert(not Model.queue(local_state, card, {"unknown"}, "now"))
    assert(not Model.queue(local_state, REMOTE.cards[1], {"yes"}, "now"))
    assert(Model.queue(local_state, REMOTE.cards[2], {"option-1","option-2"}, "now"))
    assert(not Model.queue(local_state, REMOTE.cards[2], {"option-1","option-1"}, "now"))
    local_state.drafts[Model.key(card)] = {selected={"yes"}}
    local revised = Model.clone(card)
    revised.revision = 2
    revised.title = "New question"
    revised.versions[2] = Model.clone(revised.versions[1])
    revised.versions[2].revision = 2
    local_state.cache.cards[3] = revised
    assert(#Model.cards(local_state, "inbox") == 4)
    local_state = assert(Model.queue(local_state, card, {"yes"}, "original-action-time"))
    local answered = Model.cards(local_state, "answered")
    assert(#answered == 1 and answered[1].revision == 1 and answered[1].historical)
    return true
  `);
});

test('native conflict rebase preserves existing history and never discards a colliding queued event', () => {
  evaluate(`
    local local_state = Model.fresh("kindle-test")
    local_state.cache = Model.clone(REMOTE)
    local_state = assert(Model.queue(local_state, REMOTE.cards[3], {"yes"}, "offline-time"))
    local competing = Model.clone(local_state.pending[1])
    competing.selectedOptionIds = {"no"}
    local_state.cache = assert(Model.merge(REMOTE, competing, "remote-time"))
    local _, err, code = Model.merge(local_state.cache, local_state.pending[1], "now")
    assert(err and code == 409)
    local rebased = assert(Model.rebase(local_state))
    assert(#rebased.pending == 1)
    assert(rebased.pending[1].id ~= competing.id)
    assert(rebased.pending[1].previousEventId == competing.id)
    assert(rebased.pending[1].clientCreatedAt == "offline-time")
    local merged = assert(Model.merge(rebased.cache, rebased.pending[1], "sync-time"))
    assert(#merged.responses == 2 and merged.responses[2].kind == "edited")
    return true
  `);
});

test('native GitHub sync handles SHA races and lost acknowledgements without duplicate answers', () => {
  for (const failure of ['conflict', 'loseAcknowledgement']) {
    const result = evaluate(`
      local GitHub = require("kb_github")
      local transport = fakeTransport()
      transport.${failure} = true
      local local_state = Model.fresh("kindle-test")
      local_state.cache = Model.clone(REMOTE)
      local_state = assert(Model.queue(local_state, REMOTE.cards[3], {"yes"}, "2026-12-02T16:00:00Z"))
      local github = GitHub.new(transport, "test-token", function() return 1800000000 end)
      local synced, status, code = github:sync(local_state)
      assert(synced and not code, status)
      assert(#synced.pending == 0 and #local_state.pending == 1)
      assert(#transport.remote.responses == 1)
      assert(transport.puts == ${failure === 'conflict' ? '2' : '1'})
      return transport.remote
    `);
    validateState(result);
    if (failure === 'conflict') assert.equal(result.otherWriter, 'preserved');
    assert.equal(result.responses.length, 1);
  }
});

test('native public refresh throttles, manual refresh bypasses cache, and rate limits keep queues intact', () => {
  evaluate(`
    local GitHub = require("kb_github")
    local transport = fakeTransport()
    local github = GitHub.new(transport, "", function() return 1800000000 end)
    local state = Model.fresh("kindle-test")
    local initial = assert(github:sync(state))
    assert(github:sync(initial))
    assert(transport.calls == 1)
    assert(github:sync(initial, true))
    assert(transport.calls == 2)
    local queued = assert(Model.queue(initial, REMOTE.cards[3], {"yes"}, "2026-12-02T16:00:00Z"))
    local pending, _, code = github:sync(queued)
    assert(code == 401 and #pending.pending == 1 and transport.puts == 0)
    github.token = "test-token"
    transport.rateLimited = true
    local failed, _, limited = github:sync(queued)
    assert(not failed and limited == 429 and #queued.pending == 1)
    local calls = transport.calls
    github:sync(queued)
    assert(transport.calls == calls)
    return true
  `);
});

test('native atomic storage survives restart, rejects corrupt data, and does not replace data on write failure', () => {
  evaluate(`
    local Storage = require("kb_storage")
    local files, fail_rename = {}, false
    local fs = {}
    function fs.open(path, mode)
      if mode == "rb" and not files[path] then return nil,"missing",2 end
      if mode == "wb" then files[path] = "" end
      return {
        read = function() return files[path] end,
        write = function(_, content) files[path] = files[path]..content; return true end,
        flush = function() return true end,
        close = function() return true end,
      }
    end
    local function rename(from, to)
      if fail_rename then return nil end
      files[to], files[from] = files[from], nil
      return true
    end
    local store = Storage.new("/settings", {io=fs,rename=rename})
    assert(store:load() == nil)
    local state = Model.fresh("kindle-test")
    state.cache = Model.clone(REMOTE)
    state = assert(Model.queue(state, REMOTE.cards[3], {"yes"}, "2026-12-02T16:00:00Z"))
    assert(store:save(state))
    local restored = assert(store:load())
    assert(#restored.pending == 1 and restored.nextSequence == 2)
    assert(store:saveToken("test_token"))
    assert(store:readToken() == "test_token")
    assert(not files[store.path]:find("test_token",1,true))
    local before = files[store.path]
    fail_rename = true
    assert(not store:save(Model.fresh("other-device")))
    assert(files[store.path] == before)
    files[store.path] = "corrupted"
    local corrupted, err = store:load()
    assert(not corrupted and err and files[store.path] == "corrupted")
    return true
  `);
});

test('TLS validates peer chains and SAN hostnames before allowing authorization headers on the wire', () => {
  evaluate(`
    local Transport = require("kb_transport")
    assert(Transport.matchesHost("api.github.com","*.github.com"))
    assert(not Transport.matchesHost("evil.api.github.com","*.github.com"))
    assert(not Transport.matchesHost("github.com","*.github.com"))
    assert(not Transport.matchesHost("api.github.com.evil","*.github.com"))
    local function cert(name)
      return {
        extensions=function() return {["2.5.29.17"]={dNSName={name}}} end,
        subject=function() return {{name="commonName",value="api.github.com"}} end,
      }
    end
    assert(not Transport.verifyHost(cert("wrong.example"),"api.github.com"))
    local name, sent, closed = "*.github.com", false, false
    local tls = {
      settimeout=function() end,
      sni=function(_,host) assert(host=="api.github.com") end,
      dohandshake=function() return 1 end,
      getpeercertificate=function() return cert(name) end,
      close=function() closed=true end,
    }
    local timeout_enabled = false
    local socketutil = {
      block_timeout=60,total_timeout=-1,
      set_timeout=function(self,b,t)
        self.block_timeout=b; self.total_timeout=t; timeout_enabled=t==15
      end,
      table_sink=function(target)
        assert(timeout_enabled,"Total timeout must be enabled before creating the sink")
        return function(chunk) if chunk then target[#target+1]=chunk end; return 1 end
      end,
    }
    local transport = Transport.new{
      socket={tcp=function() return {
        settimeout=function() end, connect=function() return 1 end, close=function() closed=true end
      } end},
      ssl={wrap=function(_,parameters)
        assert(parameters.verify=="peer" and parameters.protocol=="tlsv1_2")
        assert(parameters.cafile=="data/ca-bundle.crt")
        return tls
      end},
      socketutil=socketutil,
      ltn12={source={string=function() end}},
      http={request=function(request)
        assert(request.redirect==false)
        local connection=request.create()
        local connected=connection:connect("api.github.com",443)
        if not connected then return nil,"TLS failed" end
        sent=request.headers.authorization=="Bearer test-token"
        request.sink("{}")
        return 1,200,{}
      end},
    }
    assert(transport:request("GET",nil,"test-token"))
    assert(sent and closed and socketutil.block_timeout==60 and socketutil.total_timeout==-1)
    sent, closed, name = false, false, "wrong.example"
    assert(not transport:request("GET",nil,"test-token"))
    assert(not sent and closed)
    return true
  `);
});

test('native plugin UI opens cards, saves selections, configures a masked token, syncs and cancels polling on exit', () => {
  evaluate(`
    local transport = fakeTransport()
    package.loaded.kb_transport = {new=function() return transport end}
    local saved = Model.fresh("kindle-ui")
    saved.cache = Model.clone(REMOTE)
    local token = ""
    package.loaded.kb_storage = {
      new=function() return {
        path="/settings/kindleboard-state.json",token_path="/settings/kindleboard-token.txt",
        load=function() return Model.clone(saved) end,
        save=function(_,next_state) saved=Model.clone(next_state); return true end,
        readToken=function() return token end,
        saveToken=function(_,value) token=value; return true end,
      } end,
    }
    local class = {}
    function class:extend(value) value.__index=value; return setmetatable(value,{__index=self}) end
    function class:new(value) value=value or {}; setmetatable(value,{__index=self}); if value.init then value:init() end; return value end
    local widget = {new=function(_,value)
      value.onShowKeyboard=function() end
      return value
    end}
    local ui = {tasks={},shown={}}
    function ui:show(value) self.shown[value]=true; self.latest=value end
    function ui:close(value) assert(self.shown[value],"Widget closed twice"); self.shown[value]=nil end
    function ui:unschedule(callback) self.tasks[callback]=nil end
    function ui:scheduleIn(seconds,callback) self.tasks[callback]=seconds end
    package.loaded["ui/widget/container/widgetcontainer"]=class
    for _,name in ipairs({"menu","textviewer","inputdialog","confirmbox","infomessage"}) do
      package.loaded["ui/widget/"..name]=widget
    end
    package.loaded["ui/uimanager"]=ui
    package.loaded["ui/network/manager"]={
      isConnected=function() return true end,
      runWhenConnected=function(_,callback) callback() end,
    }
    package.loaded.datastorage={getSettingsDir=function() return "/settings" end}
    package.loaded.device={model="Kindle test",screen={getWidth=function() return 600 end,getHeight=function() return 800 end}}
    package.loaded.version={getShortVersion=function() return "v2026.07.1" end}
    package.loaded.gettext=function(value) return value end
    local Plugin=require("main")
    local registered
    local board=Plugin:new{ui={menu={registerToMainMenu=function(_,value) registered=value end}}}
    assert(registered==board)
    local menus={}
    board:addToMainMenu(menus)
    assert(menus.kindleboard.sub_item_table[1].text=="Open board")
    board:openBoard()
    assert(board.active and ui.tasks[board.poll_callback]==180)
    local function click(title)
      for _,item in ipairs(board.view.item_table) do
        if item.text==title then item.callback(); return end
      end
      error("No menu item: "..title)
    end
    click("Ready for caf\\195\\169?")
    board.view.buttons_table[1][1].callback()
    local calls=transport.calls
    board.poll_callback()
    assert(transport.calls==calls)
    click("[ ] Yes")
    click("Submit answer")
    assert(#saved.pending==1 and board.github.token=="")
    board:setToken()
    local dialog=ui.latest
    assert(dialog.text_type=="password")
    dialog.getInputText=function() return "test-token" end
    dialog.buttons[1][2].callback()
    assert(#saved.pending==0 and #transport.remote.responses==1)
    assert(not JSON.encode(saved):find("test-token",1,true))
    board:onSuspend()
    assert(not ui.tasks[board.poll_callback])
    board:onResume()
    assert(ui.tasks[board.poll_callback]==5)
    board:stop()
    assert(not board.active and not ui.tasks[board.poll_callback])
    return true
  `);
});

test('installable archive has a plugin root and excludes device credentials and runtime state', () => {
  execFileSync(process.execPath, ['scripts/package-kindle.js']);
  const entries = execFileSync('unzip', ['-Z1', 'dist/kindleboard-koplugin-v0.1.0.zip'], { encoding: 'utf8' })
    .trim().split('\n');
  assert.ok(entries.includes('kindleboard.koplugin/main.lua'));
  assert.ok(entries.includes('kindleboard.koplugin/INSTALL.txt'));
  assert.ok(entries.every((entry) => entry.startsWith('kindleboard.koplugin/')));
  assert.ok(entries.every((entry) => !/token|state\.json|node_modules|\.git\//.test(entry)));
});
