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
        let graph = try demo.relationships()
        let edges = graph["links"] as? [Payload] ?? []
        try expect(edges.count == 1 && graph["partial"] as? Bool == false, "complete sample relationship graph")
        try expect(edges[0]["from"] as? String == "requests" && edges[0]["column"] as? String == "service_id" &&
                   edges[0]["table"] as? String == "services" && edges[0]["target"] as? String == "id", "oriented key")
        try rejects("cancel schema graph") { try demo.relationships { true } }
        let info = try demo.inspect("requests")
        try expect((info["foreignKeys"] as? [Payload])?.first?["table"] as? String == "services", "foreign key")
        let bindings:[Payload] = [
            ["name":"name","kind":"text","value":"L'écho :name"],
            ["name":"unit","kind":"decimal","value":"1.5"],
            ["name":"event","kind":"integer","value":"9223372036854775807"]
        ]
        let parameters = try demo.query("SELECT :name, :unit + :unit, :event, ':other' /* :comment */",bindings:bindings)
        let values = (parameters["rows"] as? [[Any]])?.first
        try expect(values?[0] as? String == "L'écho :name" && values?[1] as? Double == 3.0 &&
                   values?[2] as? String == "9223372036854775807","SQLite bound repeated UTF-8 and 64-bit values")
        try rejects("missing :name") { try demo.query("SELECT :name") }
        try rejects("extra parameters") { try demo.query("SELECT :event",bindings:bindings) }
        try rejects("unnamed") { try demo.query("SELECT ?") }
        try rejects("overflow") { try demo.query("SELECT :n",bindings:[["name":"n","kind":"integer","value":"9223372036854775808"]]) }
        try rejects("credential inputs") { try demo.query("SELECT :token",bindings:[["name":"token","kind":"text","value":"a"]]) }
        try rejects("parameter syntax") { try demo.query("SELECT @n",bindings:[["name":"n","kind":"integer","value":"0"]]) }
        let schemaDDL = [
            "CREATE TABLE alerts(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, request_id INTEGER REFERENCES requests(id));",
            "CREATE TABLE IF NOT EXISTS alerts(id INTEGER);",
            "ALTER TABLE \"requests\" ADD COLUMN priority INTEGER NOT NULL DEFAULT 10;",
            "CREATE INDEX by_priority ON requests(priority DESC, status);",
            "CREATE INDEX IF NOT EXISTS by_priority ON requests(priority);"
        ]
        let migration = try demo.previewMigration(schemaDDL)
        let steps = migration["steps"] as? [Payload] ?? []
        try expect(migration["rolledBack"] as? Bool == true && steps.count == 5,"migration automatic rollback")
        try expect(steps[0]["table"] as? String == "alerts" && (steps[0]["columns"] as? [Payload])?.count == 3,"new table")
        try expect(steps[1]["skipped"] as? Bool == true && steps[4]["skipped"] as? Bool == true,"existing objects skipped")
        try expect((steps[2]["columns"] as? [Payload])?.first?["name"] as? String == "priority","added column")
        try expect(steps[3]["index"] as? String == "by_priority","added index")
        let diff = migration["diff"] as? [Payload] ?? []
        try expect(migration["changes"] as? Int == 3 && diff.count == 2, "schema changes grouped by table")
        let after = diff[1]["after"] as? Payload
        try expect((diff[0]["before"] as? Payload)?.isEmpty == true &&
                   ((after?["indexes"] as? [Payload])?.contains { $0["name"] as? String == "by_priority" }) == true,
                   "new table and resulting index visible")
        guard let review = migration["reviewToken"] as? String else { throw IDEError("Missing review token.") }
        try rejects("wrong review token") { try demo.stageMigration("stale") }
        let (proposedSchema, proposal) = try demo.stageMigration(review)
        try expect(proposal["kind"] as? String == "MIGRATION" && proposal["rolledBack"] as? Bool == false,
                   "stage previously reviewed schema changes")
        try expect(try rows(proposedSchema,"SELECT priority FROM requests LIMIT 1")[0][0] as? Int64 == 10,
                   "staged defaults visible")
        try rejects("token consumed") { try demo.stageMigration(review) }
        try proposedSchema.finish(accept:false)
        try rejects("migration rollback discards table") { try proposedSchema.query("SELECT * FROM alerts") }
        let unchangedSchema = try demo.previewMigration(["CREATE TABLE IF NOT EXISTS requests(id INT)"])
        try expect(unchangedSchema["reviewToken"] == nil,"unchanged review has no token")
        let expired = try demo.previewMigration(schemaDDL)
        for sql in ["UPDATE requests SET status=200","CREATE TABLE duplicate AS SELECT * FROM requests",
                    "DROP TABLE services","CREATE TRIGGER fake AFTER INSERT ON requests BEGIN SELECT 1; END",
                    "CREATE TABLE d(id INT); DELETE FROM requests","ALTER TABLE requests DROP COLUMN status",
                    "ALTER TABLE requests RENAME TO hidden","CREATE VIRTUAL TABLE demo USING fts5(text)",
                    "CREATE UNIQUE INDEX unique_status ON requests(status)",
                    "ALTER TABLE requests ADD COLUMN needed TEXT NOT NULL"] {
            try rejects("restricted schema preview") { try demo.previewMigration(["CREATE TABLE first(id INT)",sql]) }
        }
        try rejects("failed review invalidates previous token") { try demo.stageMigration(expired["reviewToken"] as? String ?? "") }
        try rejects("script cap") { try demo.previewMigration(Array(repeating:"CREATE TABLE tmp(id INT)",count:17)) }
        try rejects("canceled dry run") { try demo.previewMigration(["CREATE TABLE tmp(id INT)"],cancelled:{true}) }
        try rejects("rolled back table") { try demo.query("SELECT id FROM alerts") }
        try rejects("rolled back first statement") { try demo.query("SELECT id FROM first") }
        try rejects("rolled back column") { try demo.query("SELECT priority FROM requests") }
        let requestIndex = (info["indexes"] as? [Payload])?.first
        try expect(requestIndex?["name"] as? String == "request_service", "index")
        try expect((requestIndex?["fields"] as? [Payload])?.compactMap { $0["name"] as? String } == ["service_id","status"], "SQLite ordered index fields")
        try expect((info["foreignKeys"] as? [Payload])?.first?["single"] as? Bool == true, "single column foreign key")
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

        let restored = try demo.previewMigration(schemaDDL)
        let (migrated, _) = try demo.stageMigration(restored["reviewToken"] as? String ?? "")
        try rejects("uncommitted schema export") { try migrated.export(in:directory) }
        try migrated.finish(accept:true)
        let (withAlert, _) = try migrated.stage("INSERT INTO alerts(name,request_id) VALUES('check',2)")
        try withAlert.finish(accept:true)
        guard let renamed = try withAlert.export(in:directory)["name"] as? String else { throw IDEError("Missing file") }
        let restoredFile = try ServicesDatabase.snapshot(directory.appendingPathComponent(renamed))
        try expect(try rows(restoredFile,"SELECT priority FROM requests JOIN alerts ON request_id=requests.id")[0][0] as? Int64 == 10,
                   "export retains migration, defaults and subsequent edit")
        let nextReview = try demo.previewMigration(schemaDDL)
        let (update, summary) = try demo.stage("UPDATE requests SET status=200 WHERE status=503")
        try rejects("staging a row invalidates migration review") { try demo.stageMigration(nextReview["reviewToken"] as? String ?? "") }
        try expect(summary["table"] as? String == "requests" && summary["changes"] as? Int == 1, "write summary")
        try expect(summary["rowids"] as? [String] == ["4"], "changed row identities")
        try expect(try rows(update,"SELECT count(*) FROM failures")[0][0] as? Int64 == 0, "read staged data")
        try expect(try rows(demo,"SELECT count(*) FROM failures")[0][0] as? Int64 == 1, "stage isolated")
        try rejects("ordinary query can't write staged data") { try update.query("DELETE FROM services") }
        try rejects("uncommitted export") { try update.export(in:directory) }
        try update.finish(accept:false)
        try expect(try rows(update,"SELECT count(*) FROM failures")[0][0] as? Int64 == 1, "transaction rollback")
        try rejects("second rollback") { try update.finish(accept:false) }
        let (insert, _) = try demo.stage("INSERT INTO services VALUES(4,'Builder','Platform')")
        try insert.finish(accept:true)
        try expect(try rows(insert,"SELECT count(*) FROM services")[0][0] as? Int64 == 4, "transaction commit")
        try expect(try rows(demo,"SELECT count(*) FROM services")[0][0] as? Int64 == 3, "commit isolated")
        let (deleted, deletion) = try insert.stage("DELETE FROM requests")
        try expect(deletion["changes"] as? Int == 6 && (deletion["rowids"] as? [String])?.count == 6, "delete preview")
        try deleted.finish(accept:true)
        let exported = try deleted.export(in:directory)
        guard let exportedName = exported["name"] as? String else { throw IDEError("Missing export name") }
        let exportedFile = directory.appendingPathComponent(exportedName)
        let reopened = try ServicesDatabase.snapshot(exportedFile)
        try expect(try rows(reopened,"SELECT count(*) FROM services")[0][0] as? Int64 == 4, "reopen cumulative changes")
        try expect(try rows(reopened,"SELECT count(*) FROM requests")[0][0] as? Int64 == 0, "reopen deletion")
        try expect((try FileManager.default.attributesOfItem(atPath: exportedFile.path)[.posixPermissions] as? NSNumber)?.intValue == 384, "private export mode")
        for command in [
            "DROP TABLE services", "CREATE TABLE t(id INTEGER)", "BEGIN", "COMMIT", "PRAGMA writable_schema=ON",
            "ATTACH DATABASE ':memory:' AS other", "UPDATE requests SET status=0; DELETE FROM requests",
            "UPDATE requests SET status=0 RETURNING id", "SELECT 1", "EXPLAIN DELETE FROM requests",
            "INSERT INTO requests VALUES(7,799,'GET','/',200,21)", "DELETE FROM services", "SELECT load_extension('unavailable')",
            "UPDATE requests SET status=randomblob(10)", "UPDATE sqlite_master SET name='bad'", "UPDATE requests SET status=?1",
            "UPDATE requests SET status=0\0; DELETE FROM requests", "INSERT INTO services VALUES(2,'Collision','App')"
        ] { try rejects("declined proposal "+command) { try demo.stage(command) } }
        try rejects("canceled proposal") { try demo.stage("DELETE FROM requests",cancelled:{ true }) }
        try expect(try rows(demo,"SELECT count(*) FROM requests")[0][0] as? Int64 == 6, "denied writes isolated")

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
        let (change, _) = try local.stage("UPDATE \"a'b\" SET name='Moved' WHERE id=1")
        try change.finish(accept:true)
        try expect(try rows(change,"SELECT name FROM \"a'b\"")[0][0] as? String == "Moved", "write on snapshot")
        try rejects("deny sensitive conditions") { try local.stage("DELETE FROM \"a'b\" WHERE access_token LIKE 'never%'") }
        let result = try local.query("SELECT name, access_token, body, access_token AS renamed FROM \"a'b\"")
        try expect(result["masked"] as? Bool == true, "redaction flag")
        let origins = result["origins"] as? [[String:String]]
        try expect(origins?.first?["table"] == "a'b" && origins?.first?["column"] == "name",
                   "SQLite return direct column origin")
        try expect(origins?.last?.isEmpty == true, "hide redacted aliases")
        let calc = try local.query("SELECT name AS person, id+1 AS next FROM \"a'b\"")["origins"] as? [[String:String]]
        try expect(calc?.first?["column"] == "name" && calc?.last?.isEmpty == true, "omit expression origins")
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

    private static func actuatorRequest(_ args: Payload) async throws -> Payload {
        let inspector = try ServicesActuator(args)
        let input = try inspector.request(args)
        return try await withCheckedThrowingContinuation { continuation in
            _ = ServicesHTTP.send(input, inspector:inspector) { continuation.resume(with:$0) }
        }
    }

    private static func actuator() async throws {
        try rejects("no environment endpoint") { try ServicesActuator(["kind":"env"]) }
        for path in ["//example", "/.env", "/actuator?scope=all","/actuator#ignore", "/abc/../evil","/a/b/","/x%2fy","/access_key"] {
            try rejects("no arbitrary Actuator paths") {
                try ServicesActuator.health.request(["base":path,"port":8090])
            }
        }
        let health = try LocalServer(status:503,body: #"{"status":"DOWN","components":{"db":{"status":"OUT_OF_SERVICE","details":{"error":"secret error"}},"apiToken":{"status":"UP"}},"note":"private"}"#) { request in
            precondition(request.hasPrefix("GET /svc/actuator/health HTTP/1.1"))
        }
        let result = try await actuatorRequest(["base":"/svc/actuator","kind":"health","port":health.port])
        let report = result["report"] as? Payload, parts = report?["entries"] as? [Payload] ?? []
        try expect(result["status"] as? Int == 503 && result["body"] == nil && report?["state"] as? String == "DOWN" &&
                   parts.count == 1 && parts.first?["name"] as? String == "db" && parts.first?["state"] as? String == "OUT_OF_SERVICE",
                   "health signal without details")
        let root: Payload = ["contexts":["lab":["beans":[
            "normal":["type":"lab.Normal","scope":"singleton","aliases":["safe","secretBean"],
                      "dependencies":["other","tokenProvider"],"resource":"local-file-path","path":String(repeating:"z",count:300000)],
            "password":["type":"lab.Filtered"]
        ]]]]
        let contextFixture: Payload = ["contexts":[
            "rootToken":["beans":["loader":["type":"demo.Loader","aliases":["reader"]]]],
            "childPassword":["beans":["writer":["type":"demo.Writer","dependencies":["reader"]]],"parentId":"rootToken"]
        ]]
        let projected = try ServicesActuator.beans.project(JSONSerialization.data(withJSONObject:contextFixture))
        let links = projected["entries"] as? [Payload] ?? []
        let parents = projected["parents"] as? [Int] ?? []
        let reader = links.first { $0["name"] as? String == "loader" }?["slot"] as? Int
        let writer = links.first { $0["name"] as? String == "writer" }?["slot"] as? Int
        let sanitized = String(decoding:try JSONSerialization.data(withJSONObject:projected),as:UTF8.self)
        try expect(parents.count == 2 && writer != nil && reader != nil && reader != writer &&
                   writer.map { parents[$0] } == reader && !sanitized.contains("rootToken") && !sanitized.contains("childPassword"),
                   "bean contexts use private ordinals and preserve parent relationships")
        let data = try JSONSerialization.data(withJSONObject:root)
        let beans = try LocalServer(status:200,body:String(decoding:data,as:UTF8.self))
        let body = try await actuatorRequest(["base":"/actuator","kind":"beans","port":beans.port])
        let mapped = body["report"] as? Payload, visible = mapped?["entries"] as? [Payload] ?? []
        let serialized = try JSONSerialization.data(withJSONObject:[result,body])
        let text = String(decoding:serialized,as:UTF8.self)
        try expect(visible.count == 1 && visible.first?["name"] as? String == "normal" &&
                   visible.first?["dependencies"] as? [String] == ["other"] &&
                   visible.first?["aliases"] as? [String] == ["safe"] && mapped?["partial"] as? Bool == true && serialized.count<1024 &&
                   !text.contains("local-file-path") && !text.contains("secret") && !text.contains("private"), "filter bean and health metadata")
        let handler: Payload = ["handlerMethod":["className":"lab.Controller","name":"item","resource":"private"],
                                "requestMappingConditions":["patterns":["/item/{id}","/unsafe?apiKey=x"],"methods":["GET","PATCH"]]]
        let mappings: Payload = ["contexts":["app":["mappings":["dispatcherHandlers":["reactive":[["details":handler]]]]]]]
        let parsed = try ServicesActuator.mappings.project(JSONSerialization.data(withJSONObject:mappings))
        let routes = parsed["entries"] as? [Payload] ?? []
        try expect(routes.count == 2 && routes.first?["verb"] as? String == "GET" && routes.last?["verb"] as? String == "PATCH" &&
                   routes.first?["path"] as? String == "/item/{id}" && parsed["partial"] as? Bool == true, "safe WebFlux mapping projection")
        try rejects("reject the wrong Actuator endpoint") { try ServicesActuator.mappings.project(data) }
        let forbidden = try LocalServer(status:403,body:#"{"reason":"internal"}"#)
        let denied = try await actuatorRequest(["base":"/actuator","kind":"mappings","port":forbidden.port])
        try expect(denied["status"] as? Int == 403 && denied["report"] == nil && denied["body"] == nil, "no error body returned")
    }

    @MainActor private static func network() async throws {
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
        let first = try LocalServer(status: 200, body: #"{"id":123,"secret":"private"}"#) { incoming in
            precondition(incoming.hasPrefix("GET /metadata HTTP/1.1"))
        }
        let second = try LocalServer(status: 409, body: #"{"conflict":true}"#) { incoming in
            precondition(incoming.hasPrefix("POST /runs HTTP/1.1"))
        }
        let requests: [Payload] = [
            ["method":"GET","path":"/metadata","port":first.port],
            ["method":"POST","path":"/runs","body":"{\"run\":1}","port":second.port]
        ]
        let suite = try ServicesHTTPSuite(["requests":requests])
        try expect(suite.modifies == 1 && suite.review.contains("/metadata") && suite.review.contains("run"), "review full suite before sending")
        let checks: Payload = await withCheckedContinuation { continuation in
            suite.run(active: { true }, started: { _ in }, done: { continuation.resume(returning: $0) })
        }
        let answers = checks["results"] as? [Payload] ?? []
        try expect(answers.compactMap { $0["status"] as? Int } == [200,409] &&
            !(answers.first?["body"] as? String ?? "").contains("private"), "collection order, HTTP errors and redaction")
        let cancelled: Payload = await withCheckedContinuation { continuation in
            suite.run(active: { false }, started: { _ in fatalError("must not start a canceled collection") },
                      done: { continuation.resume(returning: $0) })
        }
        try expect(cancelled["cancelled"] as? Bool == true, "cancel before next request")
        try rejects("no empty collection") { try ServicesHTTPSuite(["requests":[Payload]()]) }
        try rejects("no overlong collection") { try ServicesHTTPSuite(["requests":Array(repeating: valid, count:17)]) }
        try rejects("validate last request before sending first") {
            try ServicesHTTPSuite(["requests":requests + [["method":"GET","path":"/bad?token=no","port":first.port]]])
        }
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
        let migration = try await call("migration",["id":id,"statements":["CREATE TABLE check_run(x INT)"]])
        try expect(migration["rolledBack"] as? Bool == true,"bridge schema preview")
        let stagedSchema = try await call("stageMigration",["id":id,"reviewToken":migration["reviewToken"]!,
                                                               "statements":["CREATE TABLE ignored(x INT)"]])
        _ = try await call("commit",["id":id,"token":stagedSchema["token"]!])
        _ = try await call("inspect",["id":id,"table":"check_run"])
        var changed = false
        do { _ = try await call("inspect",["id":id,"table":"ignored"]); changed = true } catch {}
        try expect(!changed,"review bound to exact SQL")
        _ = try await call("discard", ["id":id])
        do { _ = try await call("inspect",["id":id,"table":"check_run"]); changed = true } catch {}
        try expect(!changed,"discard restores original schema")
        let proposed = try await call("stage", ["id":id,"sql":"DELETE FROM requests WHERE status=503"])
        guard let token = proposed["token"] as? String else { throw IDEError("Missing stage token.") }
        let compare: Payload = ["id":id,"sql":"SELECT count(*) FROM failures"]
        func failures(_ value: Payload) -> Int { Int((value["rows"] as? [[Any]])?.first?.first as? Int64 ?? -1) }
        let before = try await call("sql",compare.merging(["before":true]) { _, value in value })
        let after = try await call("sql",compare)
        try expect(failures(before) == 1 && failures(after) == 0, "preview both versions")
        for action in ["commit","rollback","migration","stageMigration","stage","discard","exportCopy"] {
            var refused = false
            do { _ = try await call(action, ["id":id, "token":"stale", "sql":"DELETE FROM requests"]) } catch { refused = true }
            try expect(refused, "reject invalid transition \(action)")
        }
        _ = try await call("rollback",["id":id,"token":token])
        let rolled = try await call("sql",compare)
        try expect(failures(rolled) == 1, "bridge rollback")
        let another = try await call("stage",["id":id,"sql":"UPDATE requests SET status=418"])
        _ = try await call("commit", ["id":id,"token":another["token"]!])
        let committed = try await call("sql",compare)
        try expect(failures(committed) == 6, "bridge commit")
        _ = try await call("discard", ["id":id])
        let original = try await call("sql",compare)
        try expect(failures(original) == 1, "bridge discard")
        for (action, args) in [("request",["port":8080]),("suite",["requests":[]]),("pgOpen",["port":5432]),("pgPage",["id":"na"]),("pgInspect",["table":"accounts"]),("pgRefresh",[:]),("sample",["root":"/other"]),("attach",["path":"not-a-chooser"]),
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

    private static func postgres() throws {
        // The fast suite always checks argument validation. A separate opt-in
        // exercise owns a disposable local server, never a developer's data.
        for username in ["", "user@remote", "db user", "a\n", "x=password", "x\\y"] {
            try rejects("PostgreSQL parameter") {
                try ServicesPostgres(database:"postgres", role:username, schema:"public", port:5432, password:"", cancelled:{false})
            }
        }
        try rejects("PostgreSQL low port") {
            try ServicesPostgres(database:"postgres", role:"reader", schema:"public", port:22, password:"", cancelled:{false})
        }
        try rejects("PostgreSQL canceled before opening") {
            try ServicesPostgres(database:"postgres", role:"reader", schema:"public", port:5432, password:"", cancelled:{true})
        }
        guard ProcessInfo.processInfo.environment["IMPULSE_PG_FIXTURE"] == "1" else { return }
        let fm = FileManager.default
        let binPaths = ["/opt/homebrew", "/usr/local"].flatMap { prefix in
            (14...19).reversed().map { "\(prefix)/opt/postgresql@\($0)/bin" }
        }
        guard let bin = binPaths.first(where: { fm.isExecutableFile(atPath:$0+"/postgres") }) else {
            throw IDEError("The PostgreSQL fixture needs Homebrew PostgreSQL 14+.")
        }
        let directory = URL(fileURLWithPath:"/private/tmp/impulse-pg-" + UUID().uuidString)
        try fm.createDirectory(at:directory,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        defer { try? fm.removeItem(at:directory) }
        let data = directory.appendingPathComponent("data")
        func process(_ name: String, _ args: [String]) -> Process {
            let p = Process()
            p.executableURL = URL(fileURLWithPath:bin+"/"+name)
            p.currentDirectoryURL = directory
            p.arguments = args
            p.environment = ["PATH":bin+":/usr/bin:/bin","HOME":directory.path,"LANG":"C","LC_ALL":"C"]
            p.standardInput = FileHandle.nullDevice
            p.standardOutput = FileHandle.nullDevice
            p.standardError = FileHandle.nullDevice
            return p
        }
        func run(_ name: String, _ args: [String]) throws {
            let p = process(name,args)
            try p.run()
            p.waitUntilExit()
            try expect(p.terminationStatus==0,"fixture \(name)")
        }
        try run("initdb",["--no-sync","--auth-host=reject","--auth-local=trust","--locale=C","-E","UTF8","-D",data.path,"-U","fixture_owner"])
        try ("local all fixture_owner trust\nhost postgres impulse_reader 127.0.0.1/32 trust\nhost postgres impulse_password 127.0.0.1/32 scram-sha-256\nhost all all 0.0.0.0/0 reject\n")
            .write(to:data.appendingPathComponent("pg_hba.conf"),atomically:true,encoding:.utf8)
        let descriptor = socket(AF_INET,SOCK_STREAM,0)
        guard descriptor >= 0 else { throw IDEError.system("PostgreSQL fixture socket") }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let available = withUnsafeMutablePointer(to:&address) { pointer in
            pointer.withMemoryRebound(to:sockaddr.self,capacity:1) { raw in
                Darwin.bind(descriptor,raw,size)==0 && getsockname(descriptor,raw,&size)==0
            }
        }
        Darwin.close(descriptor)
        guard available else { throw IDEError.system("PostgreSQL fixture bind") }
        let port = Int(UInt16(bigEndian:address.sin_port))
        let server = process("postgres",["-D",data.path,"-h","127.0.0.1","-k",directory.path,"-p",String(port),"-F"])
        try server.run()
        defer {
            if server.isRunning { server.interrupt(); server.waitUntilExit() }
        }
        let pid = data.appendingPathComponent("postmaster.pid")
        var ready = false
        for _ in 0..<150 {
            if !server.isRunning { break }
            if let status = try? String(contentsOf:pid,encoding:.utf8), status.contains("ready") { ready=true; break }
            usleep(40_000)
        }
        try expect(ready,"disposable PostgreSQL server")
        func setup(_ source: String) throws {
            // Fixture secrets only travel through this private pipe. No role
            // password goes to an argument, temp script or captured output.
            let script = Pipe()
            let p = process("psql",["-X","-w","-q","-v","ON_ERROR_STOP=1","-h",directory.path,
                                     "-p",String(port),"-U","fixture_owner","-d","postgres","-f","-"])
            p.standardInput = script
            try p.run()
            try script.fileHandleForWriting.write(contentsOf:Data(source.utf8))
            try script.fileHandleForWriting.close()
            p.waitUntilExit()
            try expect(p.terminationStatus==0,"fixture setup")
        }
        try setup("""
            CREATE ROLE impulse_reader LOGIN NOSUPERUSER NOREPLICATION;
            CREATE TYPE colour AS ENUM ('violet', 'orange');
            CREATE TABLE accounts (id bigint PRIMARY KEY, title text, access_token text, size int GENERATED ALWAYS AS (length(title)) STORED);
            CREATE INDEX account_names ON accounts(title DESC, lower(title)) WHERE id > 0;
            INSERT INTO accounts SELECT n, 'Person '||n, 'synthetic-token-'||n FROM generate_series(1,220) n;
            UPDATE accounts SET title='A''_100%' WHERE id=2;
            CREATE TABLE jobs (id bigint PRIMARY KEY, owner bigint REFERENCES accounts(id) ON DELETE CASCADE, body bytea, label colour, note text);
            INSERT INTO jobs VALUES(9223372036854775807,1,decode('001122','hex'),'violet','Bearer sample-credential');
            CREATE TABLE "quote""table" ("order" text);
            INSERT INTO "quote""table" VALUES('active');
            CREATE VIEW account_view AS SELECT * FROM accounts;
            CREATE TABLE protected (id bigint REFERENCES accounts(id));
            ALTER TABLE protected ENABLE ROW LEVEL SECURITY;
            GRANT USAGE ON SCHEMA public TO impulse_reader;
            GRANT SELECT ON ALL TABLES IN SCHEMA public TO impulse_reader;
            CREATE TABLE restricted(id bigint REFERENCES accounts(id));
            """)
        let db = try ServicesPostgres(database:"postgres",role:"impulse_reader",schema:"public",port:port,password:"",cancelled:{false})
        let catalog = try db.catalog { false }
        let names = (catalog["tables"] as? [Payload])?.compactMap { $0["name"] as? String }
        try expect(names == ["accounts","jobs","quote\"table"],"PostgreSQL limits relations to readable ordinary tables")
        try expect(catalog["engine"] as? String == "postgres","PostgreSQL catalog")
        let secret = UUID().uuidString
        try setup("""
            SET password_encryption='scram-sha-256';
            CREATE ROLE impulse_password LOGIN NOSUPERUSER NOREPLICATION PASSWORD '\(secret)';
            GRANT impulse_reader TO impulse_password;
            """)
        func passwordTest(_ role: String, _ supplied: String) throws -> Payload {
            let login = try ServicesPostgres(database:"postgres",role:role,schema:"public",port:port,
                                             password:supplied,cancelled:{false})
            return try login.catalog { false }
        }
        try rejects("never send a password to a trust-only host") { try passwordTest("impulse_reader",secret) }
        try rejects("empty password refused") { try passwordTest("impulse_password","") }
        try rejects("login refused for incorrect password") { try passwordTest("impulse_password",UUID().uuidString) }
        if db.clientVersion>=160000 {
            let login = try passwordTest("impulse_password",secret)
            try expect((login["tables"] as? [Payload])?.count == 3 && !String(describing:login).contains(secret),
                       "SCRAM connection to the temporary server")
            print("Impulse PostgreSQL · password login with SCRAM verified")
        } else {
            try rejects("older libpq refuses password authentication") { try passwordTest("impulse_password",secret) }
        }
        let metadata = try db.inspect("accounts") { false }
        let columns = metadata["columns"] as? [Payload]
        try expect(columns?.first?["primary"] as? Bool == true,"PostgreSQL primary key")
        try expect(columns?.last?["generated"] as? Bool == true,"PostgreSQL generated column")
        try expect((metadata["indexes"] as? [Payload])?.count==2,"PostgreSQL indexes")
        let accountIndex = (metadata["indexes"] as? [Payload])?.first { $0["name"] as? String == "account_names" }
        let terms = accountIndex?["fields"] as? [Payload]
        try expect(accountIndex?["partial"] as? Bool == true, "PostgreSQL partial index")
        try expect(terms?.first?["name"] as? String == "title" && terms?.first?["descending"] as? Bool == true, "PostgreSQL descending term")
        try expect(terms?.last?["expression"] as? Bool == true, "PostgreSQL expression index")
        let graph = try db.relationships { false }
        let links = graph["links"] as? [Payload] ?? []
        try expect(links.count == 1 && graph["partial"] as? Bool == false, "PostgreSQL graph excludes inaccessible links")
        try expect(links[0]["from"] as? String == "jobs" && links[0]["table"] as? String == "accounts" &&
                   links[0]["column"] as? String == "owner" && links[0]["target"] as? String == "id" &&
                   links[0]["delete"] as? String == "CASCADE", "PostgreSQL graph preserves key direction and cascade")
        let jobs = try db.inspect("jobs") { false }
        let link = (jobs["foreignKeys"] as? [Payload])?.first
        try expect(link?["single"] as? Bool == true && link?["delete"] as? String == "CASCADE", "PostgreSQL reference action")
        try expect((jobs["foreignKeys"] as? [Payload])?.first?["table"] as? String == "accounts","PostgreSQL foreign key")
        func page(_ name: String, filter: String="", value: String="", sort: String="", offset: Int=0) throws -> [[Any]] {
            let result = try db.page(table:name,column:filter,value:value,sort:sort,descending:true,offset:offset,explain:false,cancel:{false})
            return result["rows"] as? [[Any]] ?? []
        }
        let exact = try db.page(table:"accounts",column:"id",value:"2",exact:true,sort:"",descending:false,offset:0,explain:false,cancel:{false})
        try expect((exact["rows"] as? [[Any]])?.count==1,"PostgreSQL exact parent row")
        let first = try page("accounts",sort:"id")
        try expect(first.count==101 && first.first?.first as? String=="220","PostgreSQL sorted first page")
        try expect(first.first?[2] as? String == ServicesPrivacy.mask,"PostgreSQL secret column")
        let tail = try page("accounts",sort:"id",offset:200)
        try expect(tail.count==20 && tail.last?.first as? String=="1","PostgreSQL pagination")
        let filtered = try page("accounts",filter:"title",value:"a'_100%")
        try expect(filtered.count==1 && filtered.first?.first as? String=="2","PostgreSQL literal filter")
        try expect(try page("accounts",filter:"title",value:"No Match").isEmpty,"PostgreSQL unmatched filter")
        try expect(try page("quote\"table").first?.first as? String=="active","PostgreSQL quoted names")
        let job = try page("jobs").first
        try expect(job?[0] as? String=="9223372036854775807","PostgreSQL exact integers")
        try expect(job?[2] as? String=="BLOB · 3 bytes","PostgreSQL bytea summary")
        try expect(job?[3] as? String=="Unsupported · colour","PostgreSQL custom type")
        try expect(job?[4] as? String==ServicesPrivacy.mask,"PostgreSQL value redaction")
        let plan = try db.page(table:"accounts",column:"title",value:"Person",sort:"",descending:false,offset:0,explain:true,cancel:{false})
        let planNodes = plan["plan"] as? [Payload] ?? []
        try expect(!planNodes.isEmpty && !String(describing:plan).contains("Person"),"PostgreSQL plan omits predicate")
        try expect(planNodes.contains { $0["table"] as? String == "accounts" && $0["width"] as? Int != nil &&
            $0["startup"] as? Double != nil && $0["parallel"] as? Bool != nil } && plan["partial"] as? Bool == false,
            "PostgreSQL plan exposes only estimated metrics and a known visible table")
        try rejects("hidden PostgreSQL filter") { try page("accounts",filter:"access_token",value:"secret") }
        try rejects("hidden PostgreSQL sort") { try page("accounts",sort:"access_token") }
        try rejects("unsupported PostgreSQL sort") { try page("jobs",sort:"label") }
        try rejects("unknown PostgreSQL table") { try db.inspect("account_view") { false } }
        try rejects("PostgreSQL offset") { try page("accounts",offset:-100) }
        func selected(_ sql: String) throws -> [[Any]] {
            try db.query(sql)["rows"] as? [[Any]] ?? []
        }
        let joined = try db.query("""
            -- A single explicitly qualified join
            SELECT a.title AS "Owner", j.id, j.owner, j.label, j.body, j.note
            FROM public.accounts AS a INNER JOIN jobs j ON j.owner = a.id
            WHERE (a.id IN (1,2,7) OR a.size > 50) AND a.title ILIKE 'person %'
            ORDER BY j.id DESC NULLS LAST LIMIT 10;
            """)
        let linked = (joined["rows"] as? [[Any]])?.first
        try expect(linked?[0] as? String=="Person 1" && linked?[1] as? String=="9223372036854775807","PostgreSQL SELECT join")
        try expect(linked?[3] as? String=="Unsupported · colour" && linked?[4] as? String=="BLOB · 3 bytes","SELECT unsupported and bounded binary")
        try expect(linked?[5] as? String==ServicesPrivacy.mask, "SELECT value masking")
        try expect((joined["origins"] as? [Payload])?.first?["column"] as? String=="title","SELECT column origins")
        let paired = try selected("""
            SELECT c."owner" AS "c_owner", p."title" AS "p_title"
            FROM "jobs" AS c LEFT JOIN "accounts" AS p ON c."owner" = p."id" AND c."owner" = p."size"
            LIMIT 100;
            """)
        try expect(paired.count==1 && paired[0][0] as? String=="1" && paired[0][1] is NSNull,"SELECT all composite key conditions apply")
        let totals = try selected("""
            SELECT a.id, count(j.id) AS total, min(a.title), max(a.size), sum(a.size), avg(a.size)
            FROM accounts a LEFT OUTER JOIN jobs j ON a.id = j.owner
            WHERE a.id BETWEEN 1 AND 2 AND a.title IS NOT NULL
            GROUP BY a.id ORDER BY total DESC
            """)
        try expect(totals.count==2 && totals[0][1] as? String=="1" && totals[1][1] as? String=="0","SELECT grouped joins and aliases")
        try expect(try selected("SELECT count(*) FROM accounts")[0][0] as? String=="220","SELECT counts")
        try expect(try selected("SELECT count(*) FROM accounts WHERE title='A''_100%'")[0][0] as? String=="1","SELECT literal apostrophe")
        try expect(try selected("SELECT count(*) FROM accounts WHERE title='A''_100% ; /*text*/'")[0][0] as? String=="0","SELECT bound literal punctuation")
        try expect(try selected("SELECT DISTINCT size FROM accounts /* simple */ ORDER BY size").count==4,"SELECT DISTINCT")
        try expect(try selected("SELECT q.\"order\" FROM \"quote\"\"table\" q WHERE q.\"order\"='active'")[0][0] as? String=="active","SELECT quoted names")
        try expect(try selected("SELECT a.* FROM accounts AS a ORDER BY id LIMIT 2 OFFSET 1")[0][0] as? String=="2","SELECT pages")
        try expect(try selected("SELECT access_token AS field FROM accounts LIMIT 1")[0][0] as? String==ServicesPrivacy.mask,
                   "SELECT sensitive aliases")
        try expect(try selected("SELECT id FROM accounts WHERE id >= -2 AND id <> 50 LIMIT 0").isEmpty,"SELECT zero limit")
        let parameters:[Payload] = [["name":"who","kind":"text","value":"Person 1"],["name":"start","kind":"integer","value":"1"]]
        let namedResult = try db.query("SELECT id FROM accounts WHERE title = :who AND id BETWEEN :start AND :start",bindings:parameters)
        let namedRows = namedResult["rows"] as? [[Any]] ?? []
        try expect(namedRows.count == 1 && namedRows.first?.first as? String == "1","PostgreSQL named parameter reuse")
        let quoted = try db.query("SELECT id FROM accounts WHERE title = :name",bindings:[["name":"name","kind":"text","value":"Person '1'"]])
        try expect((quoted["rows"] as? [[Any]])?.isEmpty == true,"PostgreSQL quoted text")
        try rejects("absent field") { try db.query("SELECT id FROM accounts WHERE id=:start") }
        try rejects("unused field") { try db.query("SELECT id FROM accounts WHERE id=:start",bindings:parameters) }
        try rejects("field syntax") { try db.query("SELECT :start FROM accounts",bindings:[parameters[1]]) }
        let report = try db.query("SELECT title FROM accounts WHERE title='Person 1' ORDER BY title",explain:true)
        try expect((report["plan"] as? [Payload])?.isEmpty==false && !String(describing:report).contains("Person 1"),"SELECT redacted plan")
        for invalid in [
            "", "UPDATE accounts SET title='test'", "SELECT * FROM accounts; SELECT * FROM jobs",
            "WITH values AS (SELECT id FROM accounts) SELECT id FROM values", "SELECT now() FROM accounts",
            "SELECT * INTO draft FROM accounts", "SELECT * FROM accounts FOR UPDATE", "SELECT * FROM accounts LIMIT 1,2",
            "SELECT * FROM accounts WHERE title = 'unterminated", "SELECT * FROM accounts WHERE title = 'Bearer sample'",
            "SELECT * FROM accounts WHERE id = (SELECT max(id) FROM accounts)", "SELECT * FROM accounts WHERE id LIKE '%1%'",
            "SELECT * FROM accounts WHERE id = 'invalid'", "SELECT * FROM accounts LIMIT -1", "SELECT * FROM accounts LIMIT 1.5",
            "SELECT sum(title) FROM accounts", "SELECT max(access_token) FROM accounts", "SELECT label FROM jobs GROUP BY label",
            "SELECT * FROM accounts ORDER BY access_token", "SELECT a.access_token AS field FROM accounts a ORDER BY field",
            "SELECT * FROM accounts WHERE access_token IS NULL", "SELECT * FROM jobs WHERE label='violet'",
            "SELECT id, count(*) FROM accounts", "SELECT id FROM accounts a JOIN jobs b ON a.id=b.id",
            "SELECT a.id FROM accounts a JOIN jobs b ON a.id=b.owner AND a.id=a.id",
            "SELECT a.id FROM accounts a JOIN jobs b ON a.id=b.owner OR a.id=b.id",
            "SELECT a.id FROM accounts a JOIN jobs b ON a.id=a.id", "SELECT * FROM accounts, jobs",
            "SELECT * FROM account_view", "SELECT * FROM protected","SELECT * FROM restricted","SELECT * FROM other.accounts",
            "SELECT * FROM accounts WHERE id=0\u{0}", "SELECT * FROM accounts WHERE id=1 /* open",
            "SELECT * FROM accounts WHERE " + String(repeating:"(",count:100) + "id=1" + String(repeating:")",count:100)
        ] { try rejects("PostgreSQL unsupported query") { try db.query(invalid) } }
        try expect(try selected("SELECT count(*) FROM accounts")[0][0] as? String=="220", "SELECT rollback and recovery")
        try setup("INSERT INTO accounts SELECT n, repeat('a',6000), 'fixture' FROM generate_series(221,700) n;")
        let bounded = try db.query("SELECT id, title FROM accounts ORDER BY id DESC LIMIT 9999")
        try expect((bounded["rows"] as? [[Any]])?.count==300 && bounded["truncated"] as? Bool==true &&
            bounded["clipped"] as? Bool==true, "PostgreSQL row and cell limits")
        try rejects("cancelled PostgreSQL query") { try db.query("SELECT id FROM accounts",cancelled:{true}) }
        try setup("DROP TABLE jobs; CREATE TABLE jobs(id integer); GRANT SELECT ON jobs TO impulse_reader;")
        try rejects("stale PostgreSQL console table") { try db.query("SELECT id FROM jobs") }
        try rejects("replaced PostgreSQL table") { try page("jobs") }
        try expect(try page("accounts").count==101,"PostgreSQL remains usable after rollback")
        print("Impulse PostgreSQL passed · temporary server, bounded data pages, schema, masking and plan")
    }


    /// Pass the fixed Relay Lab sample through the native client so the browser
    /// fixture can check real responses from an isolated Spring Boot process.
    @MainActor private static func relaySuite(port: Int) async throws {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        let input = try JSONSerialization.jsonObject(with: data) as? Payload ?? [:]
        if input["kind"] != nil {
            try expect(input["base"] as? String == "/actuator" && input["port"] as? Int == port, "Relay Lab Actuator URL")
            let result = try await actuatorRequest(input)
            try FileHandle.standardOutput.write(contentsOf: JSONSerialization.data(withJSONObject:result))
            return
        }
        let suite = try ServicesHTTPSuite(input)
        try expect(suite.inputs.map { $0.method + " " + $0.path } == [
            "GET /api/relays?slow=true","GET /api/relays/2","POST /api/relays/simulate"
        ] && suite.inputs.allSatisfy { $0.port == port }, "Relay Lab URLs")
        let body = try JSONSerialization.jsonObject(with: suite.inputs[2].request.httpBody ?? Data()) as? NSDictionary
        try expect(body == ["id": 2, "latency": 42, "name": "Echo"], "Relay Lab sample payload")
        let reply: Payload = await withCheckedContinuation { continuation in
            suite.run(active: { true }, started: { _ in }, done: { continuation.resume(returning: $0) })
        }
        try FileHandle.standardOutput.write(contentsOf: JSONSerialization.data(withJSONObject: reply))
    }

    static func main() async throws {
        if let value = ProcessInfo.processInfo.environment["IMPULSE_RELAY_PORT"], let port = Int(value) {
            try await relaySuite(port: port)
            return
        }
        try postgres()
        try sql()
        try await network()
        try await actuator()
        try await bridge()
        print("Impulse services passed · SQLite snapshot, schema, query restrictions, bounded loopback HTTP, redaction and bridge lifecycle")
    }
}
