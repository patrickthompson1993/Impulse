import Darwin
import Foundation
import SQLite3

private func expect(_ condition: @autoclosure () throws -> Bool, _ label: String) throws {
    if try !condition() { throw IDEError("Services fixture failed · \(label)") }
}

private func rejects<T>(_ label: String, _ body: () throws -> T) throws {
    do { _ = try body() }
    catch { return }
    throw IDEError("Services should have rejected \(label)")
}

private func rows(_ db: ServicesDatabase, _ query: String) throws -> [[Any]] {
    guard let result = try db.query(query)["rows"] as? [[Any]] else { throw IDEError("Missing result rows.") }
    return result
}

/// Single-use fixture restricted to the ephemeral port assigned by the OS.
/// No dependency on a running application, local database or external network.
private struct LocalServer {
    let port: Int
    init(status: Int, headers: String = "", body: String, receive: @escaping (String) -> Void = { _ in }) throws {
        let descriptor = socket(AF_INET, SOCK_STREAM, 0)
        guard descriptor >= 0 else { throw IDEError.system("Local fixture socket") }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let listening = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { raw in
                Darwin.bind(descriptor, raw, size) == 0 && listen(descriptor, 1) == 0 && getsockname(descriptor, raw, &size) == 0
            }
        }
        guard listening else { Darwin.close(descriptor); throw IDEError.system("Local fixture listen") }
        port = Int(UInt16(bigEndian: address.sin_port))
        DispatchQueue.global().async {
            defer { Darwin.close(descriptor) }
            let client = accept(descriptor, nil, nil)
            guard client >= 0 else { return }
            defer { Darwin.close(client) }
            var flag: Int32 = 1, limit = timeval(tv_sec: 3, tv_usec: 0)
            setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &flag, socklen_t(MemoryLayout.size(ofValue: flag)))
            setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &limit, socklen_t(MemoryLayout.size(ofValue: limit)))
            var incoming = [UInt8](repeating: 0, count: 8192)
            let count = Darwin.read(client, &incoming, incoming.count)
            guard count > 0 else { return }
            receive(String(decoding: incoming.prefix(count), as: UTF8.self))
            let response = "HTTP/1.1 \(status) OK\r\nContent-Type: application/json\r\n\(headers)Connection: close\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)"
            Data(response.utf8).withUnsafeBytes { bytes in
                guard let start = bytes.baseAddress else { return }
                var offset = 0
                while offset < bytes.count {
                    let sent = Darwin.write(client, start.advanced(by: offset), bytes.count - offset)
                    if sent <= 0 { return }
                    offset += sent
                }
            }
        }
    }
}

@main enum ServicesFixtures {
    private static func sql() throws {
        let demo = try ServicesDatabase.sample()
        try expect((try demo.catalog()["tables"] as? [Payload])?.count == 3, "sample schema")
        let info = try demo.inspect("requests")
        try expect((info["foreignKeys"] as? [Payload])?.first?["table"] as? String == "services", "foreign key")
        try expect((info["indexes"] as? [Payload])?.first?["name"] as? String == "request_service", "index")
        try expect(try rows(demo, "SELECT status FROM failures")[0][0] as? Int64 == 503, "view")
        try expect(try rows(demo, "WITH hit AS (SELECT * FROM requests WHERE status=200) SELECT count(*) FROM hit; -- select")[0][0] as? Int64 == 3, "CTE")
        try expect(try rows(demo, "EXPLAIN QUERY PLAN SELECT * FROM requests WHERE service_id=1").count > 0, "explain")
        try expect(try rows(demo, "SELECT 'a;b', NULL, 9223372036854775807, x'00AD'")[0][2] as? String == "9223372036854775807", "wide integer")
        try expect(try rows(demo, "SELECT 1, NULL")[0][1] is NSNull, "null")
        try expect(try rows(demo, "SELECT x'00AD'")[0][0] as? String == "BLOB · 2 bytes", "blob")
        let bounded = try demo.query("WITH RECURSIVE r(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM r) SELECT i FROM r")
        try expect((bounded["rows"] as? [[Any]])?.count == 300 && bounded["truncated"] as? Bool == true, "row bound")
        try expect(try demo.query("SELECT '" + String(repeating:"a",count:4097) + "' AS text")["clipped"] as? Bool == true, "cell bound")
        try rejects("canceled query") { try demo.query("SELECT count(*) FROM requests", cancelled: { true }) }
        for query in [
            "DELETE FROM requests", "SELECT 1; SELECT 2", "SELECT 1; DROP TABLE services", "UPDATE requests SET method='PATCH'",
            "INSERT INTO services VALUES (4,'Test','Test')", "WITH x AS (SELECT 1) DELETE FROM requests RETURNING id",
            "PRAGMA query_only=OFF", "pragma schema_version", "SELECT * FROM pragma_table_info('services')",
            "SELECT load_extension('unavailable')", "SELECT readfile('unavailable')", "CREATE TEMP TABLE tmp (k TEXT)",
            "SELECT ?1", "SELECT 1\0; SELECT 2", "ATTACH DATABASE ':memory:' AS other", "BEGIN", "VACUUM",
            "EXPLAIN DELETE FROM requests", "SELECT randomblob(2)", "SELECT " + String(repeating: "1", count: 65536)
        ] { try rejects(String(query.prefix(80))) { try demo.query(query) } }
        try expect(try rows(demo, "SELECT count(*) FROM requests")[0][0] as? Int64 == 6, "unchanged after denied statements")
        try rejects("unlisted schema name") { try demo.inspect("requests'; DROP TABLE services") }

        let directory = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("impulse-services-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("fixture.db")
        var db: OpaquePointer?
        guard sqlite3_open(file.path, &db) == SQLITE_OK else { throw IDEError("Could not open SQL fixture.") }
        let inserted = sqlite3_exec(db, """
            PRAGMA journal_mode=WAL;
            CREATE TABLE "a'b" ("id" INTEGER PRIMARY KEY, name TEXT NOT NULL, access_token TEXT, body TEXT);
            INSERT INTO "a'b" VALUES (1, 'Echo', 'never-return-this', 'Bearer hidden-key');
            """, nil, nil, nil)
        sqlite3_close(db)
        try expect(inserted == SQLITE_OK, "seed SQLite fixture")
        let original = try Data(contentsOf: file)
        func contents() throws -> [Data] {
            try FileManager.default.contentsOfDirectory(atPath: directory.path).sorted().map { try Data(contentsOf: directory.appendingPathComponent($0)) }
        }
        let entries = try contents()
        let local = try ServicesDatabase.snapshot(file)
        _ = try local.catalog()
        try expect((try local.inspect("a'b")["columns"] as? [Payload])?.count == 4, "identifier quoting")
        let result = try local.query("SELECT name, access_token, body, access_token AS renamed FROM \"a'b\"")
        try expect(result["masked"] as? Bool == true, "redaction flag")
        let preview = String(decoding: try JSONSerialization.data(withJSONObject: result), as: UTF8.self)
        try expect(preview.contains("Echo") && !preview.contains("never-return-this") && !preview.contains("hidden-key"), "masked data including aliases")
        try expect(try Data(contentsOf: file) == original, "source unchanged")
        try expect(try contents() == entries, "SQLite sidecars unchanged")
        let link = directory.appendingPathComponent("alias.db")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)
        try rejects("symbolic link") { try ServicesDatabase.snapshot(link) }
        let journal = URL(fileURLWithPath: file.path + "-wal")
        try Data([1]).write(to: journal)
        try rejects("unchecked journal") { try ServicesDatabase.snapshot(file) }
        let text = directory.appendingPathComponent("text.sqlite")
        try Data(repeating: 42, count: 1024).write(to: text)
        try rejects("non-SQLite file") { try ServicesDatabase.snapshot(text) }
        try original.write(to: directory.appendingPathComponent("data.pdf"))
        try rejects("wrong extension") { try ServicesDatabase.snapshot(directory.appendingPathComponent("data.pdf")) }
    }

    private static func request(_ values: Payload) async throws -> Payload {
        let input = try ServicesRequest(values)
        return try await withCheckedThrowingContinuation { continuation in
            _ = ServicesHTTP.send(input) { continuation.resume(with: $0) }
        }
    }

    private static func network() async throws {
        let valid: Payload = ["method":"POST","path":"/api/music/7?limit=5","port":8080,"body":"{\"title\":\"Night Glass\"}"]
        for bad: Payload in [
            ["method":"CONNECT"],["method":"GET"],["path":"//example.test/"],["path":"/%2Foutside"],
            ["path":"http://example.test/"],["path":"/x#fragment"],["path":"/x%0D%0AHeader"],
            ["path":"/x?private_key=x"],["path":"/x?access_token=x"],["port":80],["port":65536],
            ["body":"{\"secret\":\"hidden\"}"],["body":"{\"\\u0074oken\":\"hidden\"}"],["body":"invalid"]
        ] {
            try rejects("invalid local request fields") { try ServicesRequest(valid.merging(bad) { _, value in value }) }
        }
        let handler = try LocalServer(status: 201, headers: "Set-Cookie: secret=cookie\r\n", body: #"{"message":"ok","nested":[{"access_token":"abc-secret","note":"Bearer auth-value"}]}"#) { incoming in
            precondition(incoming.hasPrefix("POST /api/music/7?limit=5 HTTP/1.1"))
            precondition(!incoming.lowercased().contains("cookie:") && !incoming.lowercased().contains("authorization:"))
        }
        var args = valid
        args["port"] = handler.port
        let result = try await request(args)
        let text = result["body"] as? String ?? ""
        try expect(result["status"] as? Int == 201 && text.contains("ok") && !text.contains("abc-secret") && !text.contains("auth-value"), "HTTP redaction")
        try expect(result["headers"] == nil, "response headers stay private")
        let redirect = try LocalServer(status: 302, headers: "Location: http://127.0.0.1:1/blocked\r\n", body: "")
        let stopped = try await request(["method":"GET", "path":"/", "port":redirect.port])
        try expect(stopped["status"] as? Int == 302, "never follow redirects")
        let plain = try LocalServer(status: 503, body: "sensitive stack trace")
        let omitted = try await request(["method":"GET", "path":"/failure", "port":plain.port])
        try expect(omitted["status"] as? Int == 503 && !(omitted["body"] as? String ?? "").contains("sensitive"), "omit unstructured response")
        let large = try LocalServer(status: 200, body: String(repeating:"z",count:ServicesHTTP.limit + 1))
        var refused = false
        do { _ = try await request(["method":"GET", "path":"/", "port":large.port]) }
        catch { refused = error.localizedDescription.contains("256 KiB") }
        try expect(refused, "bounded HTTP response")
    }

    @MainActor private static func bridge() async throws {
        let service = ImpulseServices()
        func call(_ action: String, _ values: Payload = [:]) async throws -> Payload {
            try await withCheckedThrowingContinuation { continuation in
                let request: Payload = ["action":action,"root":"/sample","session":"fixture"]
                service.handle(request.merging(values) { _, value in value }, activeRoot:"/sample", trusted:false, window:nil, testing:true) { payload, error in
                    if let error { continuation.resume(throwing: IDEError(error)) }
                    else { continuation.resume(returning: payload as? Payload ?? [:]) }
                }
            }
        }
        let catalog = try await call("sample")
        guard let id = catalog["id"] as? String else { throw IDEError("Missing connection handle.") }
        let table = try await call("inspect", ["id":id,"table":"services"])
        try expect((table["columns"] as? [Payload])?.count == 3, "bridge metadata")
        let query = try await call("sql", ["id":id,"sql":"SELECT * FROM services"])
        try expect((query["rows"] as? [[Any]])?.count == 3, "bridge query")
        for (action, args) in [("request",["port":8080]),("sample",["root":"/other"]),("attach",["path":"not-a-chooser"]),
                               ("sql",["id":"expired","sql":"SELECT 1"])] as [(String,Payload)] {
            var refused = false
            do { _ = try await call(action, args) } catch { refused = true }
            try expect(refused, "bridge guard \(action)")
        }
        service.close()
        var refused = false
        do { _ = try await call("sql",["id":id,"sql":"SELECT 1"]) } catch { refused = true }
        try expect(refused, "snapshot expires on workspace changes")
    }

    static func main() async throws {
        try sql()
        try await network()
        try await bridge()
        print("Impulse services passed · SQLite snapshot, schema, query restrictions, bounded loopback HTTP, redaction and bridge lifecycle")
    }
}
