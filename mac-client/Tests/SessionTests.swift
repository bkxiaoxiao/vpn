import Foundation

@main struct SessionTests {
    @MainActor static func main() async throws {
        let fixture=Process();fixture.executableURL=URL(fileURLWithPath:"/usr/bin/env");fixture.arguments=["python3","Tests/session-fixture.py"]
        let pipe=Pipe();fixture.standardOutput=pipe;fixture.standardError=FileHandle.nullDevice;try fixture.run()
        defer { fixture.terminate();fixture.waitUntilExit() }
        var bytes=Data();while true {let b=pipe.fileHandleForReading.readData(ofLength:1);if b==Data([10]) || b.isEmpty {break};bytes.append(b)}
        let base="http://127.0.0.1:"+String(decoding:bytes,as:UTF8.self)
        let api=try EnterpriseAPI(address:base)
        let directory=FileManager.default.temporaryDirectory.appendingPathComponent("relay-session-tests-"+UUID().uuidString)
        defer {try? FileManager.default.removeItem(at:directory)}
        let model=AppModel(directory:directory,coreURL:URL(fileURLWithPath:"/opt/homebrew/bin/sing-box"),watcherURL:URL(fileURLWithPath:FileManager.default.currentDirectoryPath+"/Resources/core-watchdog.sh"),opener:{_ in true})
        model.serverAddress=base;model.useSystemProxy=false
        func login() async throws {
            let task=Task {await model.login()}
            for _ in 0..<200 where !model.waitingForBrowser {try await Task.sleep(nanoseconds:10_000_000)}
            assert(model.handleLoginCallback(URL(string:"relay-enterprise://auth/callback?transaction=expected&ticket=test-only-ticket-123456")!))
            await task.value;assert(model.isAuthenticated && !model.routes.isEmpty)
        }
        try await login();await model.connect()
        assert(model.isAuthenticated && !model.isConnected && !model.routes.isEmpty && model.message.contains("登录已保留"))
        print("PASS actual core check failure retains login and authorized routes")
        _ = try await api.request("/test/mode",method:"POST",body:["mode":"valid"])
        await model.connect();assert(model.isAuthenticated && model.isConnected)
        _ = try await api.request("/test/mode",method:"POST",body:["mode":"network"])
        await model.sync();assert(model.isAuthenticated && model.isConnected)
        print("PASS reconnect succeeds without another login; HTTP 503 preserves live connection")
        _ = try await api.request("/test/mode",method:"POST",body:["mode":"revoked"])
        await model.sync();assert(!model.isAuthenticated && !model.isConnected && model.routes.isEmpty)
        assert(!FileManager.default.fileExists(atPath:directory.appendingPathComponent("core-run.json").path))
        print("PASS authoritative device revocation clears session and stops core")
        _ = try await api.request("/test/mode",method:"POST",body:["mode":"valid"])
        try await login();await model.connect();assert(model.isConnected)
        await model.shutdown();assert(!model.isAuthenticated && !model.isConnected)
        let stats=try JSONSerialization.jsonObject(with:await api.request("/test/stats")) as! [String:Int]
        assert(stats["logins"]==2 && stats["logouts"]==1)
        print("PASS graceful quit revokes server session and removes local configuration")
    }
}
