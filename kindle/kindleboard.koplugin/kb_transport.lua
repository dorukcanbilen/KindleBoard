local Transport = {}
local HOST = "api.github.com"
local PATH = "/repos/dorukcanbilen/KindleBoard/contents/data/state.json"

function Transport.matchesHost(host, name)
    if type(name) ~= "string" then return false end
    host, name = host:lower(), name:lower()
    if host == name then return true end
    if name:sub(1, 2) ~= "*." then return false end
    local suffix = name:sub(2)
    if suffix:find("*", 1, true) or host:sub(-#suffix) ~= suffix then return false end
    local prefix = host:sub(1, #host - #suffix)
    return prefix ~= "" and not prefix:find(".", 1, true)
end

function Transport.verifyHost(cert, host)
    if not cert then return false end
    local extensions = cert:extensions() or {}
    local san = extensions["2.5.29.17"]
    if san and san.dNSName then
        local names = type(san.dNSName) == "table" and san.dNSName or { san.dNSName }
        for _, name in ipairs(names) do
            if Transport.matchesHost(host, name) then return true end
        end
        return false
    end
    for _, field in ipairs(cert:subject() or {}) do
        if field.name == "commonName" then return Transport.matchesHost(host, field.value) end
    end
    return false
end

function Transport.new(dependencies)
    local deps = dependencies or {}
    local http = deps.http or require("socket.http")
    local ssl = deps.ssl or require("ssl")
    local socket = deps.socket or require("socket")
    local socketutil = deps.socketutil or require("socketutil")
    local ltn12 = deps.ltn12 or require("ltn12")
    local ca_file = deps.ca_file or "data/ca-bundle.crt"
    local instance = {}
    local current_socket

    local function secureSocket()
        local wrapper = { connection = assert(socket.tcp()) }
        current_socket = wrapper
        function wrapper:settimeout(...) return self.connection:settimeout(...) end
        function wrapper:send(...) return self.connection:send(...) end
        function wrapper:receive(...) return self.connection:receive(...) end
        function wrapper:getfd(...) return self.connection:getfd(...) end
        function wrapper:dirty(...) return self.connection:dirty(...) end
        function wrapper:close() return self.connection:close() end
        function wrapper:connect(host, port)
            if host ~= HOST or tonumber(port) ~= 443 then return nil, "Unexpected TLS destination." end
            local connected, err = self.connection:connect(host, port)
            if not connected then return nil, err end
            local tls, tls_error = ssl.wrap(self.connection, {
                mode = "client", protocol = "tlsv1_2", verify = "peer", cafile = ca_file,
            })
            if not tls then self:close(); return nil, tls_error end
            self.connection = tls
            tls:settimeout(5)
            tls:sni(host)
            local handshake, handshake_error = tls:dohandshake()
            if not handshake then self:close(); return nil, handshake_error end
            if not Transport.verifyHost(tls:getpeercertificate(), host) then
                self:close()
                return nil, "TLS hostname verification failed."
            end
            return 1
        end
        return wrapper
    end

    function instance:request(method, payload, token, etag)
        local body = payload or ""
        local response, bytes = {}, 0
        local headers = {
            host = HOST, accept = "application/vnd.github+json",
            ["user-agent"] = "KindleBoard/0.1.0 (KOReader)",
            ["x-github-api-version"] = "2022-11-28",
        }
        if token ~= "" then headers.authorization = "Bearer " .. token end
        if etag then headers["if-none-match"] = etag end
        if method == "PUT" then
            headers["content-type"] = "application/json"
            headers["content-length"] = tostring(#body)
        end
        local old_block, old_total = socketutil.block_timeout, socketutil.total_timeout
        socketutil:set_timeout(5, 15)
        local bounded_sink = socketutil.table_sink(response)
        -- LuaSocket handles HTTP framing; the custom socket always verifies TLS before sending headers.
        local ok, success, code, response_headers = pcall(http.request, {
            url = "http://" .. HOST .. ":443" .. PATH .. (method == "GET" and "?ref=main" or ""),
            method = method, headers = headers, redirect = false, create = secureSocket,
            source = method == "PUT" and ltn12.source.string(body) or nil,
            sink = function(chunk, err)
                if chunk then bytes = bytes + #chunk end
                if bytes > 1250000 then return nil, "Response too large." end
                return bounded_sink(chunk, err)
            end,
        })
        socketutil:set_timeout(old_block, old_total)
        if current_socket then
            pcall(current_socket.close, current_socket)
            current_socket = nil
        end
        if not ok or not success then
            return nil, "Network/TLS request failed. Check Wi-Fi, device clock, and KOReader's CA bundle."
        end
        return { status = tonumber(code), headers = response_headers or {}, body = table.concat(response) }
    end
    return instance
end

return Transport
