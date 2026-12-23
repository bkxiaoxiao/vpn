import Foundation

@main struct CoreRoutingTests {
    struct Fixture: Decodable { let a: Int; let b: Int; let unavailable: Int; let direct: Int }
    @MainActor static func policy(_ ports: [String: Int], expires: Date = Date().addingTimeInterval(300), pools: [[String: Any]]? = nil) throws -> Policy {
        let tags = ["测试 / A ?#%", "测试 B", "不可达"]
        let outbounds = zip(tags, [ports["a"]!, ports["b"]!, ports["unavailable"]!]).map { tag, port -> [String: Any] in
            ["type": "http", "tag": tag, "server": "127.0.0.1", "server_port": port]
        }
        var data: [String: Any] = ["authentication": "feishu", "revision": 1, "expiresAt": ISO8601DateFormatter().string(from: expires), "config": ["outbounds": outbounds]]
        if let pools { data["resourcePools"] = pools }
        return try Policy(data: JSONSerialization.data(withJSONObject: data))
    }
    static func traffic(_ port: Int, target: String = "http://relay.test.invalid/check") throws -> String {
        let curl = Process(); curl.executableURL = URL(fileURLWithPath: "/usr/bin/curl")
        curl.arguments = ["--silent", "--show-error", "--noproxy", "", "--proxy", "http://127.0.0.1:\(port)", "--max-time", "5", target]
        let output = Pipe(); curl.standardOutput = output; curl.standardError = FileHandle.nullDevice
        try curl.run(); let body = output.fileHandleForReading.readDataToEndOfFile(); curl.waitUntilExit()
        guard curl.terminationStatus == 0 else { throw RelayFailure("Local proxy fixture request failed") }
        return String(decoding: body, as: UTF8.self)
    }
    @MainActor static func main() async throws {
        let instant = Date(timeIntervalSince1970: 10_000)
        var snapshot = RouteLatencySnapshot()
        assert(snapshot.needsRefresh(at: instant))
        snapshot.updatedAt = instant; snapshot.values["a"] = .measured(42)
        assert(!snapshot.needsRefresh(at: instant.addingTimeInterval(3599)))
        assert(snapshot.needsRefresh(at: instant.addingTimeInterval(3600)))
        assert(snapshot.needsRefresh(at: instant.addingTimeInterval(-1)))
        assert(snapshot.label(for: "a", measuring: false) == "42 ms")
        assert(RouteLatency.unreachable.label == "超时/不可达")
        print("PASS hourly freshness boundary, clock changes and honest latency labels")

        let fixture = Process(); fixture.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        fixture.arguments = ["python3", "Tests/core-fixture.py"]
        let output = Pipe(); fixture.standardOutput = output; fixture.standardError = FileHandle.nullDevice
        try fixture.run(); defer { fixture.terminate(); fixture.waitUntilExit() }
        var line = Data()
        while true { let byte = output.fileHandleForReading.readData(ofLength: 1); if byte.isEmpty || byte == Data([10]) { break }; line.append(byte) }
        let settings = try JSONDecoder().decode(Fixture.self, from: line)
        let ports = ["a": settings.a, "b": settings.b, "unavailable": settings.unavailable]
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("relay-routing-tests-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        let engine = ProxyEngine(directory: directory, coreURL: URL(fileURLWithPath: "/opt/homebrew/bin/sing-box"), watcherURL: URL(fileURLWithPath: FileManager.default.currentDirectoryPath + "/Resources/core-watchdog.sh"))
        defer { engine.stop() }
        let authorized = try policy(ports)
        assert(authorized.pools.count == 1 && authorized.pools[0].id == "legacy")
        let grouped = try policy(ports, pools: [["id": "asia", "name": "亚洲", "routes": [authorized.routes[0]]], ["id": "world", "name": "欧美", "routes": [authorized.routes[1], authorized.routes[2]]]])
        assert(grouped.pools[0].routes == [authorized.routes[0]] && grouped.pools[1].routes.count == 2)
        for groups in [
            [["id": "bad", "name": "Bad", "routes": ["unauthorized"]]],
            [["id": "incomplete", "name": "Incomplete", "routes": [authorized.routes[0]]]],
            [["id": "same", "name": "A", "routes": authorized.routes], ["id": "same", "name": "B", "routes": authorized.routes]],
        ] { do { _ = try policy(ports, pools: groups); fatalError("Invalid resource pools accepted") } catch {} }
        snapshot.poolUpdates["asia"] = instant
        assert(!snapshot.needsRefresh(pool: "asia", at: instant.addingTimeInterval(3599)))
        assert(snapshot.needsRefresh(pool: "world", at: instant) && snapshot.needsRefresh(pool: "asia", at: instant.addingTimeInterval(3600)))
        print("PASS resource-pool membership, legacy compatibility, invalid-group rejection and independent hourly freshness")
        try await engine.start(policy: authorized, route: authorized.routes[0])
        let port = engine.port, run = engine.runId
        let firstTraffic = try traffic(port)
        assert(firstTraffic == "route-a")
        try await engine.select(authorized.routes[1])
        let current = try await engine.currentRoute()
        assert(current == authorized.routes[1] && engine.port == port && engine.runId == run)
        let switchedTraffic = try traffic(port)
        assert(switchedTraffic == "route-b")
        print("PASS live selector switches actual traffic without restarting core or changing proxy port")
        do { try await engine.select("unauthorized"); fatalError("Unauthorized route selected") } catch {}
        let file = directory.appendingPathComponent("core-run.json")
        let config = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! [String: Any]
        let api = (config["experimental"] as! [String: Any])["clash_api"] as! [String: Any]
        assert((api["external_controller"] as! String).hasPrefix("127.0.0.1:"))
        assert((api["secret"] as! String).count > 32)
        let permissions = try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as! NSNumber
        assert(permissions.intValue & 0o777 == 0o600)
        let controllerPort = Int((api["external_controller"] as! String).split(separator: ":").last!)!
        let selector = (config["route"] as! [String: Any])["final"] as! String
        let wrongSecret = CoreController(port: controllerPort, secret: "wrong-secret", selector: selector)
        do { _ = try await wrongSecret.selected(); fatalError("Unauthenticated controller access succeeded") } catch {}
        print("PASS authorized members only, loopback controller and protected random secret")
        let target = URL(string: "https://www.apple.com/library/test/success.html")!
        for route in authorized.routes.prefix(2) {
            let measured = await engine.measureLatency(route, target: target)
            guard case .measured(let milliseconds) = measured, milliseconds >= 35 else {
                throw RelayFailure("Expected an actual HTTPS delay, received \(measured)")
            }
        }
        let failed = await engine.measureLatency(authorized.routes[2], target: target)
        assert(failed == .unreachable)
        let afterProbes = try await engine.currentRoute()
        assert(afterProbes == current && engine.runId == run && engine.port == port)
        print("PASS per-outbound latency and failure handling leave active selection unchanged")
        let probeDirectory = directory.appendingPathComponent("manual-latency")
        try FileManager.default.createDirectory(at: probeDirectory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let probe = ProxyEngine(directory: probeDirectory, coreURL: URL(fileURLWithPath: "/opt/homebrew/bin/sing-box"), watcherURL: URL(fileURLWithPath: FileManager.default.currentDirectoryPath + "/Resources/core-watchdog.sh"))
        try await probe.start(policy: grouped, route: grouped.pools[0].routes[0])
        for tag in grouped.pools[0].routes { guard case .measured = await probe.measureLatency(tag, target: target) else { throw RelayFailure("Pool probe failed") } }
        let activeAfterManual = try await engine.currentRoute()
        assert(activeAfterManual == current && engine.runId == run && engine.port == port)
        probe.stop()
        assert(!probe.running && !FileManager.default.fileExists(atPath: probeDirectory.appendingPathComponent("core-run.json").path))
        print("PASS isolated manual pool probe leaves active route/port unchanged and removes temporary credentials")
        try engine.renewAuthorization(policy(ports, expires: Date().addingTimeInterval(600)))
        assert(engine.runId == run)
        var displayData:[String:Any] = ["authentication":"feishu","revision":2,"expiresAt":ISO8601DateFormatter().string(from:Date().addingTimeInterval(600)),"config":authorized.config,"routeMetadata":[["tag":authorized.routes[0],"name":"Friendly route","countryCode":"US","quotaAvailable":true]]]
        let colorful=try Policy(data:JSONSerialization.data(withJSONObject:displayData))
        assert(colorful.routePresentation[authorized.routes[0]]?.asset == "us")
        assert(colorful.routePresentation[authorized.routes[0]]?.compactTitle(delay:"1956 ms") == "🟢 US · Friendly route · 1956 ms")
        assert(colorful.routePresentation[authorized.routes[0]]?.compactTitle(delay:"超时/不可达",failed:true) == "🔴 US · Friendly route · 超时/不可达")
        try engine.renewAuthorization(colorful);assert(engine.runId == run)
        displayData["routeMetadata"]=[["tag":authorized.routes[0],"name":"Friendly route","countryCode":"US","quotaAvailable":false]]
        let gray=try Policy(data:JSONSerialization.data(withJSONObject:displayData));try engine.renewAuthorization(gray)
        assert(gray.routePresentation[authorized.routes[0]]?.asset == "us-gray" && engine.runId == run)
        displayData["routeMetadata"]=[["tag":"unauthorized","name":"Bad","quotaAvailable":true]]
        do {_ = try Policy(data:JSONSerialization.data(withJSONObject:displayData));fatalError("Unauthorized metadata accepted")}catch{}
        var rotatedPorts=ports;rotatedPorts["a"]=ports["b"]
        try await engine.start(policy:policy(rotatedPorts),route:authorized.routes[0],reusePort:port)
        assert(engine.port==port && engine.runId != run)
        let rotatedTraffic=try traffic(port);assert(rotatedTraffic=="route-b")
        print("PASS metadata-only changes preserve runtime; rotated route reloads on the same local proxy port")
        engine.stop(); assert(!engine.running && engine.port == 0 && engine.runId == nil)
        assert(!FileManager.default.fileExists(atPath: file.path))
        print("PASS renewed authorization preserves core; stopping removes control state and credentials")
        let bundle = LocalApplication(name: "Example", path: "/Applications/Example (Test).app", bundle: true)
        let regex = try NSRegularExpression(pattern: bundle.pattern)
        let inside = "/Applications/Example (Test).app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper"
        let outside = "/Applications/Example (Test).app.evil/Contents/MacOS/Helper"
        assert(regex.firstMatch(in: inside, range: NSRange(inside.startIndex..., in: inside)) != nil)
        assert(regex.firstMatch(in: outside, range: NSRange(outside.startIndex..., in: outside)) == nil)
        do { _ = try AppRoutingSettings(mode: .include).route(selector: "proxy", direct: "direct"); fatalError("Empty inclusion accepted") } catch {}
        let curl = LocalApplication(name: "curl", path: "/usr/bin/curl", bundle: false)
        let other = LocalApplication(name: "other", path: "/usr/bin/false", bundle: false)
        for (mode, app, expected) in [(AppRoutingMode.include, curl, "route-a"), (.include, other, "direct"), (.exclude, curl, "direct"), (.exclude, other, "route-a"), (.include, bundle, "direct")] {
            try await engine.start(policy: authorized, route: authorized.routes[0], appRouting: AppRoutingSettings(mode: mode, applications: [app]))
            let actual = try traffic(engine.port, target: "http://127.0.0.1:\(settings.direct)/check")
            guard actual == expected else { throw RelayFailure("Application routing \(mode): expected \(expected), received \(actual)") }
            engine.stop()
        }
        print("PASS actual process inclusion/exclusion, exact bundle helper boundaries and empty-inclusion guard")
    }
}
