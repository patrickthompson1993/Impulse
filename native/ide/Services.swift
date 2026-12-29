import AppKit
import Darwin
import Foundation
import SQLite3

// Values returned to the document are ephemeral. Never put requests, raw results
// or database locations into preferences, diagnostics, project files or Relay.
enum ServicesPrivacy {
    static let mask = "••••"
    private static let secrets = [
        "password", "passwd", "passphrase", "credential", "secret", "apikey",
        "sessionid", "cookie", "privatekey", "accesskey", "authorization", "token",
        "clientkey", "signingkey", "bearer", "idtoken", "refreshkey", "ssn"
    ]
    private static let inline = try! NSRegularExpression(
        pattern: #"(?i)(?:\b(?:bearer|basic)\s+[^\s,]+|://[^/:\s]+:[^/\s]+@|(?:auth(?:orization)?|api[_-]?key|password|passwd|credential|token|secret|cookie)["'\s]*[:=]|-----BEGIN [^\n]*PRIVATE KEY|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)"#
    )

    static func sensitive(_ key: String) -> Bool {
        let name = key.lowercased().filter { $0.isLetter || $0.isNumber }
        return ["key", "pwd", "auth", "jwt", "session"].contains(name) || secrets.contains(where: name.contains)
    }

    static func containsSecret(_ text: String) -> Bool {
        inline.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    static func filtered(_ value: Any, depth: Int = 0) -> Any {
        guard depth < 32 else { return "[nested content omitted]" }
        if let map = value as? Payload {
            return map.reduce(into: Payload()) { output, item in
                output[item.key] = sensitive(item.key) ? mask : filtered(item.value, depth: depth + 1)
            }
        }
        if let list = value as? [Any] { return list.map { filtered($0, depth: depth + 1) } }
        if let text = value as? String, containsSecret(text) { return mask }
        return value
    }
}

/// Runs on a single worker queue. SQLite only sees a private in-memory snapshot.
/// No source file is ever passed to the SQLite library, even in read-only mode.
final class ServicesDatabase: @unchecked Sendable {
    private var db: OpaquePointer?
    private(set) var id = UUID().uuidString
    private(set) var name = ""
    private var tables = Set<String>()
    private var deadline: UInt64 = 0
    private var isCancelled: () -> Bool = { false }
    private var masked = false
    private static let maximumBytes = 128 * 1024 * 1024
    private static let maxText = 4096
    private static let allowedFunctions: Set<String> = Set("""
        abs avg changes char coalesce count date datetime dense_rank first_value glob
        group_concat hex if iif ifnull instr julianday lag last_value lead length like likelihood
        likely lower ltrim max min nth_value ntile nullif percent_rank quote rank replace round
        row_number rtrim sign sqlite_version strftime string_agg substr substring sum time total
        trim typeof unicode unixepoch unlikely upper json json_array json_array_length json_extract
        json_object json_quote json_type json_valid json_group_array json_group_object -> ->>
        ceil ceiling floor mod pow power sqrt exp ln log log10 log2 pi cos sin tan radians degrees
        """.split(whereSeparator: \.isWhitespace).map(String.init))

    deinit { if let db { sqlite3_close_v2(db) } }

    private init(name: String) throws {
        self.name = name
        guard sqlite3_open_v2(":memory:", &db, SQLITE_OPEN_MEMORY | SQLITE_OPEN_READWRITE |
                              SQLITE_OPEN_CREATE | SQLITE_OPEN_PRIVATECACHE, nil) == SQLITE_OK else {
            throw IDEError("Could not create a private SQLite snapshot.")
        }
    }

    private func configure() throws {
        guard let db else { throw IDEError("Select a database first.") }
        // Internal setup only. User SQL never reaches sqlite3_exec.
        guard sqlite3_exec(db, """
            PRAGMA trusted_schema=OFF;
            PRAGMA temp_store=MEMORY;
            PRAGMA cell_size_check=ON;
            PRAGMA mmap_size=0;
            PRAGMA query_only=ON;
            """, nil, nil, nil) == SQLITE_OK else { throw IDEError("Could not initialize SQLite.") }
        let limits: [(Int32,Int32)] = [
            (SQLITE_LIMIT_LENGTH, 2 * 1024 * 1024), (SQLITE_LIMIT_SQL_LENGTH, 65_536),
            (SQLITE_LIMIT_COLUMN, 256), (SQLITE_LIMIT_EXPR_DEPTH, 80), (SQLITE_LIMIT_COMPOUND_SELECT, 10),
            (SQLITE_LIMIT_VDBE_OP, 40_000), (SQLITE_LIMIT_FUNCTION_ARG, 32),
            (SQLITE_LIMIT_ATTACHED, 0), (SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 1024),
            (SQLITE_LIMIT_VARIABLE_NUMBER, 0), (SQLITE_LIMIT_TRIGGER_DEPTH, 0), (SQLITE_LIMIT_WORKER_THREADS, 0)
        ]
        for (key, value) in limits { sqlite3_limit(db, key, value) }
    }

    /// Reject hot databases rather than show stale, uncommitted or torn rows.
    static func snapshot(_ file: URL) throws -> ServicesDatabase {
        guard file.isFileURL, file.pathExtension.lowercased().isSQLiteExtension else {
            throw IDEError("Choose a local .sqlite, .sqlite3 or .db file.")
        }
        let fd = Darwin.open(file.path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW)
        guard fd >= 0 else { throw IDEError.system("Could not read this database") }
        defer { Darwin.close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size >= 100 else {
            throw IDEError("Select a regular SQLite database with at least one page.")
        }
        guard info.st_size <= maximumBytes else {
            throw IDEError("Snapshots support up to 128 MiB. Export a smaller database and try again.")
        }
        let busy = IDEError("This database is changing or has a live journal. Close its writer and use a checkpointed copy.")
        func verify(_ before: stat) throws {
            var now = stat()
            guard lstat(file.path, &now) == 0, now.st_dev == before.st_dev, now.st_ino == before.st_ino,
                  now.st_size == before.st_size, now.st_mtimespec.tv_sec == before.st_mtimespec.tv_sec,
                  now.st_mtimespec.tv_nsec == before.st_mtimespec.tv_nsec else { throw busy }
            for suffix in ["-wal", "-journal"] {
                var journal = stat()
                if lstat(file.path + suffix, &journal) == 0 {
                    guard journal.st_size == 0 else { throw busy }
                } else if errno != ENOENT { throw busy }
            }
        }
        try verify(info)
        let database = try ServicesDatabase(name: file.lastPathComponent)
        let size = Int(info.st_size)
        guard let raw = sqlite3_malloc64(UInt64(size)) else { throw IDEError("Not enough memory for the snapshot.") }
        var transferred = false
        defer { if !transferred { sqlite3_free(raw) } }
        var offset = 0
        while offset < size {
            let count = Darwin.read(fd, raw.advanced(by: offset), size - offset)
            if count < 0, errno == EINTR { continue }
            guard count > 0 else { throw busy }
            offset += count
        }
        try verify(info)
        let bytes = raw.assumingMemoryBound(to: UInt8.self)
        guard "SQLite format 3\0".utf8.enumerated().allSatisfy({ bytes[$0.offset] == $0.element }) else {
            throw IDEError("This file does not have a SQLite 3 header. Encrypted databases are unsupported.")
        }
        // A cleanly checkpointed WAL file still carries WAL mode in its header.
        // Deserialized databases have no journal files. Normalize the copy only.
        if bytes[18] == 2 && bytes[19] == 2 { bytes[18] = 1; bytes[19] = 1 }
        transferred = true // FREEONCLOSE also releases the buffer on failure.
        guard sqlite3_deserialize(database.db, "main", bytes, Int64(size), Int64(size),
                                  UInt32(SQLITE_DESERIALIZE_FREEONCLOSE | SQLITE_DESERIALIZE_READONLY)) == SQLITE_OK else {
            throw IDEError("SQLite could not open this snapshot.")
        }
        try database.configure()
        return database
    }

    static func sample() throws -> ServicesDatabase {
        let database = try ServicesDatabase(name: "Relay lab · in memory")
        guard sqlite3_exec(database.db, """
            CREATE TABLE services(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, owner TEXT NOT NULL);
            CREATE TABLE requests(id INTEGER PRIMARY KEY, service_id INTEGER NOT NULL REFERENCES services(id),
                                  method TEXT NOT NULL, route TEXT NOT NULL, status INTEGER NOT NULL, duration_ms REAL NOT NULL);
            CREATE INDEX request_service ON requests(service_id, status);
            INSERT INTO services VALUES (1,'Gateway','Platform'), (2,'Catalog','Discovery'), (3,'Queue','Playback');
            INSERT INTO requests VALUES (1,1,'GET','/music',200,18.5), (2,2,'GET','/releases',200,41.2),
                                      (3,3,'POST','/queue',201,10.1), (4,2,'GET','/releases',503,281.8),
                                      (5,1,'GET','/music',200,19), (6,3,'POST','/queue',201,9.3);
            CREATE VIEW failures AS SELECT s.name, r.route, r.status, r.duration_ms
                FROM requests r JOIN services s ON s.id=r.service_id WHERE r.status>=400;
            """, nil, nil, nil) == SQLITE_OK else { throw IDEError("Could not build the example database.") }
        try database.configure()
        return database
    }

    private func start(_ cancelled: @escaping () -> Bool) {
        isCancelled = cancelled
        masked = false
        deadline = DispatchTime.now().uptimeNanoseconds + 2_000_000_000
        sqlite3_progress_handler(db, 1000, { context in
            guard let context else { return 1 }
            let instance = Unmanaged<ServicesDatabase>.fromOpaque(context).takeUnretainedValue()
            return instance.isCancelled() || DispatchTime.now().uptimeNanoseconds > instance.deadline ? 1 : 0
        }, Unmanaged.passUnretained(self).toOpaque())
    }

    private func stop() {
        sqlite3_progress_handler(db, 0, nil, nil)
        sqlite3_set_authorizer(db, nil, nil)
        isCancelled = { false }
    }

    private var failure: IDEError {
        let message: String
        switch sqlite3_errcode(db) {
        case SQLITE_INTERRUPT: message = isCancelled() ? "Query canceled." : "Query exceeded two seconds. Narrow the result or add an index in your application."
        case SQLITE_AUTH, SQLITE_READONLY: message = "Read-only console. Use a single SELECT, WITH or EXPLAIN query with supported SQLite functions."
        case SQLITE_TOOBIG, SQLITE_NOMEM: message = "The query exceeded a size limit. Select fewer or smaller fields."
        case SQLITE_CORRUPT, SQLITE_NOTADB: message = "This snapshot is damaged or not a readable SQLite database."
        default:
            let detail = String(cString: sqlite3_errmsg(db))
            message = ServicesPrivacy.containsSecret(detail) ? "Check the query near a masked value." : String(detail.prefix(240))
        }
        return IDEError(message)
    }

    private func statement(_ sql: String, user: Bool = false) throws -> OpaquePointer {
        guard !sql.utf8.contains(0), sql.utf8.count <= 65_536 else { throw IDEError("Enter a query under 64 KiB without null bytes.") }
        return try sql.withCString { text in
            var first: OpaquePointer?
            var tail: UnsafePointer<CChar>?
            let flags = user ? UInt32(SQLITE_PREPARE_NO_VTAB) : 0
            guard sqlite3_prepare_v3(db, text, -1, flags, &first, &tail) == SQLITE_OK else { throw failure }
            guard let result = first else { throw IDEError("Enter one SELECT query.") }
            if let tail, tail.pointee != 0 {
                var extra: OpaquePointer?
                let code = sqlite3_prepare_v3(db, tail, -1, flags, &extra, nil)
                if code != SQLITE_OK || extra != nil {
                    sqlite3_finalize(extra)
                    sqlite3_finalize(result)
                    throw IDEError("Run only one SQL statement at a time. Select a query to run it separately.")
                }
            }
            guard !user || (sqlite3_stmt_readonly(result) == 1 && sqlite3_column_count(result) > 0) else {
                sqlite3_finalize(result)
                throw IDEError("This console only runs read-only queries.")
            }
            return result
        }
    }

    private func metadata(_ sql: String, maximum: Int = 512, row: (OpaquePointer) -> Payload) throws -> [Payload] {
        let statement = try statement(sql)
        defer { sqlite3_finalize(statement) }
        var rows = [Payload]()
        while true {
            let code = sqlite3_step(statement)
            if code == SQLITE_DONE { return rows }
            guard code == SQLITE_ROW else { throw failure }
            guard rows.count < maximum else { throw IDEError("The schema exceeds this explorer’s limit of \(maximum) entries.") }
            rows.append(row(statement))
        }
    }

    private func field(_ row: OpaquePointer, _ index: Int32) -> String {
        guard sqlite3_column_bytes(row, index) <= 1024, let bytes = sqlite3_column_text(row, index) else { return "" }
        return String(cString: bytes)
    }

    func catalog(cancelled: @escaping () -> Bool = { false }) throws -> Payload {
        start(cancelled)
        defer { stop() }
        let items = try metadata("""
            SELECT name, type FROM sqlite_schema
            WHERE type IN ('table','view') AND substr(name,1,7) <> 'sqlite_'
              AND upper(substr(sql,1,20)) <> 'CREATE VIRTUAL TABLE'
            ORDER BY type, name COLLATE NOCASE
            """, maximum: 1024) { row in
                ["name": field(row, 0), "type": field(row, 1)]
            }.filter { ($0["name"] as? String)?.isEmpty == false }
        tables = Set(items.compactMap { $0["name"] as? String })
        return ["id": id, "name": name, "tables": items, "version": String(cString: sqlite3_libversion())]
    }

    func inspect(_ table: String, cancelled: @escaping () -> Bool = { false }) throws -> Payload {
        guard tables.contains(table) else { throw IDEError("Select a table or view from this snapshot.") }
        start(cancelled)
        defer { stop() }
        let name = "'" + table.replacingOccurrences(of: "'", with: "''") + "'"
        let columns = try metadata("PRAGMA main.table_xinfo(\(name))") { row in
            let column = field(row, 1)
            return ["name": column, "type": field(row, 2), "required": sqlite3_column_int(row, 3) != 0,
                    "primary": sqlite3_column_int(row, 5), "generated": sqlite3_column_int(row, 6) >= 2,
                    "sensitive": ServicesPrivacy.sensitive(column)]
        }
        let keys = try metadata("PRAGMA main.foreign_key_list(\(name))") { row in
            ["table": field(row, 2), "column": field(row, 3), "target": field(row, 4)]
        }
        let indexes = try metadata("PRAGMA main.index_list(\(name))") { row in
            ["name": field(row, 1), "unique": sqlite3_column_int(row, 2) != 0, "origin": field(row, 3)]
        }
        return ["columns": columns, "foreignKeys": keys, "indexes": indexes]
    }

    func query(_ sql: String, cancelled: @escaping () -> Bool = { false }) throws -> Payload {
        let begin = DispatchTime.now().uptimeNanoseconds
        start(cancelled)
        defer { stop() }
        guard sqlite3_set_authorizer(db, { context, action, _, argument, database, _ in
            guard let context else { return SQLITE_DENY }
            switch action {
            case SQLITE_SELECT, SQLITE_RECURSIVE:
                return SQLITE_OK
            case SQLITE_READ:
                if let database, String(cString: database) != "main" { return SQLITE_DENY }
                if let argument, ServicesPrivacy.sensitive(String(cString: argument)) {
                    Unmanaged<ServicesDatabase>.fromOpaque(context).takeUnretainedValue().masked = true
                    return SQLITE_IGNORE
                }
                return SQLITE_OK
            case SQLITE_FUNCTION:
                guard let argument, ServicesDatabase.allowedFunctions.contains(String(cString: argument).lowercased()) else { return SQLITE_DENY }
                return SQLITE_OK
            default: return SQLITE_DENY
            }
        }, Unmanaged.passUnretained(self).toOpaque()) == SQLITE_OK else {
            throw IDEError("Could not enable the read-only SQL policy.")
        }
        let stmt = try statement(sql, user: true)
        defer { sqlite3_finalize(stmt) }
        let names = (0..<sqlite3_column_count(stmt)).map { i in String(cString: sqlite3_column_name(stmt, i)) }
        guard names.reduce(0, { $0 + $1.utf8.count }) < 16_384 else { throw IDEError("Use shorter column names.") }
        let hidden = names.map(ServicesPrivacy.sensitive)
        let columns = names.map { ServicesPrivacy.containsSecret($0) ? ServicesPrivacy.mask : $0 }
        var rows = [[Any]](), bytes = 0, truncated = false, clipped = false
        while true {
            guard !cancelled() else { throw IDEError("Query canceled.") }
            let status = sqlite3_step(stmt)
            if status == SQLITE_DONE { break }
            guard status == SQLITE_ROW else { throw failure }
            if rows.count >= 300 || bytes > 768 * 1024 { truncated = true; break }
            var row = [Any]()
            for index in 0..<sqlite3_column_count(stmt) {
                if hidden[Int(index)] {
                    masked = true
                    row.append(ServicesPrivacy.mask)
                    continue
                }
                switch sqlite3_column_type(stmt, index) {
                case SQLITE_NULL: row.append(NSNull())
                case SQLITE_INTEGER:
                    let value = sqlite3_column_int64(stmt, index)
                    if value.magnitude <= 9_007_199_254_740_991 { row.append(value) } else { row.append(String(value)) }
                case SQLITE_FLOAT:
                    let value = sqlite3_column_double(stmt, index)
                    if value.isFinite { row.append(value) } else { row.append(String(value)) }
                case SQLITE_BLOB: row.append("BLOB · \(sqlite3_column_bytes(stmt, index)) bytes")
                default:
                    let count = Int(sqlite3_column_bytes(stmt, index)), limit = ServicesDatabase.maxText
                    let text = String(decoding: UnsafeBufferPointer(start: sqlite3_column_text(stmt, index), count: min(count,limit)), as: UTF8.self)
                    if ServicesPrivacy.containsSecret(text) {
                        masked = true
                        row.append(ServicesPrivacy.mask)
                    } else {
                        clipped = clipped || count > limit
                        row.append(count > limit ? text + "…" : text)
                        bytes += min(count, limit)
                    }
                }
            }
            bytes += row.count * 12
            rows.append(row)
        }
        return ["columns": columns, "rows": rows, "truncated": truncated, "clipped": clipped, "masked": masked,
                "ms": Double(DispatchTime.now().uptimeNanoseconds - begin) / 1_000_000]
    }
}

private extension String {
    var isSQLiteExtension: Bool { ["db", "sqlite", "sqlite3"].contains(self) }
}


/// Build a request from discrete fields. The scheme, numeric loopback host,
/// credential policy and headers are fixed by the native process.
struct ServicesRequest {
    let request: URLRequest
    let method: String
    let path: String
    let port: Int
    var changesState: Bool { !["GET","HEAD","OPTIONS"].contains(method) }

    init(_ args: Payload) throws {
        let method = try args.string("method"), path = try args.string("path")
        guard ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"].contains(method) else {
            throw IDEError("Choose an HTTP method supported by the local client.")
        }
        guard let port = args["port"] as? Int, (1024...65535).contains(port) else {
            throw IDEError("Use a loopback port between 1024 and 65535.")
        }
        guard path.hasPrefix("/"), !path.hasPrefix("//"), path.utf8.count <= 2048,
              path.utf8.allSatisfy({ (33...126).contains($0) }), !path.contains("#"),
              let decoded = path.removingPercentEncoding, !decoded.hasPrefix("//"), !decoded.contains("\\"),
              !decoded.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              !ServicesPrivacy.containsSecret(decoded),
              let url = URL(string: "http://127.0.0.1:\(port)" + path, encodingInvalidCharacters: false),
              url.scheme == "http", url.host == "127.0.0.1", url.user == nil, url.password == nil,
              url.port == port, url.fragment == nil else {
            throw IDEError("Use a URL-encoded local path with no credentials, fragment or control characters.")
        }
        if URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains(where: { ServicesPrivacy.sensitive($0.name) }) == true {
            throw IDEError("Leave credentials and sensitive query parameters out of local requests.")
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 8)
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        if let text = args["body"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            guard ["POST","PUT","PATCH"].contains(method), text.utf8.count <= 32_768,
                  let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) else {
                throw IDEError("Enter a JSON object or array up to 32 KiB for POST, PUT or PATCH.")
            }
            // Check the decoded object too, so escaped key spellings cannot
            // accidentally send credentials. Keep original JSON on the wire.
            guard !ServicesPrivacy.containsSecret(text),
                  let raw = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
                  let filtered = try? JSONSerialization.data(withJSONObject: ServicesPrivacy.filtered(object), options: [.sortedKeys]),
                  raw == filtered else { throw IDEError("Remove credentials and sensitive fields from the request body.") }
            request.httpBody = Data(text.utf8)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        self.request = request
        self.port = port
        self.method = method
        self.path = path
    }
}

/// One session per request. A serial delegate queue bounds streaming data,
/// suppresses redirects, and strips headers and sensitive fields before reply.
final class ServicesHTTP: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    static let limit = 256 * 1024
    private let started = DispatchTime.now().uptimeNanoseconds
    private var response: HTTPURLResponse?
    private var bytes = Data()
    private var oversized = false
    private let done: (Result<Payload, Error>) -> Void

    private init(done: @escaping (Result<Payload, Error>) -> Void) { self.done = done }

    static func send(_ input: ServicesRequest, done: @escaping (Result<Payload, Error>) -> Void) -> URLSessionDataTask {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 10
        config.waitsForConnectivity = false
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.connectionProxyDictionary = ["HTTPEnable": false, "HTTPSEnable": false, "SOCKSEnable": false,
                                            "ProxyAutoConfigEnable": false, "ProxyAutoDiscoveryEnable": false]
        let session = URLSession(configuration: config, delegate: ServicesHTTP(done: done), delegateQueue: nil)
        let task = session.dataTask(with: input.request)
        task.resume()
        session.finishTasksAndInvalidate()
        return task
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        completionHandler(.rejectProtectionSpace, nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        self.response = response as? HTTPURLResponse
        oversized = response.expectedContentLength > Self.limit && dataTask.originalRequest?.httpMethod != "HEAD"
        completionHandler(oversized || self.response == nil ? .cancel : .allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if data.count > Self.limit - bytes.count {
            oversized = true
            dataTask.cancel()
        } else { bytes.append(data) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if oversized {
            done(.failure(IDEError("The response exceeded 256 KiB. Request a smaller page.")))
            return
        }
        guard error == nil, let response else {
            let code = (error as? URLError)?.code
            let reason = code == .timedOut ? "Timed out waiting for the local service." :
                code == .cancelled ? "Request canceled." : "Could not reach the service. Check the port and start the application."
            done(.failure(IDEError(reason)))
            return
        }
        var preview = ""
        if !bytes.isEmpty {
            if let json = try? JSONSerialization.jsonObject(with: bytes, options: .fragmentsAllowed),
               let redacted = try? JSONSerialization.data(withJSONObject: ServicesPrivacy.filtered(json),
                                                          options: [.prettyPrinted, .sortedKeys, .fragmentsAllowed, .withoutEscapingSlashes]),
               redacted.count <= 512 * 1024 {
                preview = String(decoding: redacted, as: UTF8.self)
            } else { preview = "Body omitted. Only bounded JSON responses are displayed." }
        }
        done(.success(["status": response.statusCode, "bytes": bytes.count, "body": preview,
                       "ms": Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000]))
    }
}

private final class ServicesTicket: @unchecked Sendable {
    private let lock = NSLock()
    private var stopped = false
    var cancelled: Bool { lock.withLock { stopped } }
    func cancel() { lock.withLock { stopped = true } }
}

/// Session authority stays outside the web document. A project switch closes
/// any snapshot and invalidates pending sheets, background work and requests.
@MainActor final class ImpulseServices {
    typealias Reply = (Any?, String?) -> Void
    private let worker = DispatchQueue(label: "dev.cradle.impulse.services", qos: .userInitiated)
    private var database: ServicesDatabase?
    private var operation: ServicesTicket?
    private var network: URLSessionDataTask?
    private var session: String?

    private func cancel() {
        operation?.cancel()
        operation = nil
        network?.cancel()
        network = nil
    }

    func close() {
        cancel()
        database = nil
        session = nil
    }

    private func complete(_ ticket: ServicesTicket, _ reply: @escaping Reply, _ result: Result<Payload, Error>,
                          database: ServicesDatabase? = nil) {
        guard ticket === operation, !ticket.cancelled else { reply(nil, "Operation canceled."); return }
        operation = nil
        network = nil
        switch result {
        case .success(let payload):
            if let database { self.database = database }
            reply(payload, nil)
        case .failure(let error): reply(nil, error.localizedDescription)
        }
    }

    private func submit(_ args: Payload, file: URL? = nil, ticket: ServicesTicket, reply: @escaping Reply) {
        let connection = database
        worker.async {
            do {
                if ticket.cancelled { throw IDEError("Operation canceled.") }
                let action = try args.string("action")
                let created: ServicesDatabase?
                let payload: Payload
                switch action {
                case "sample", "attach":
                    let db: ServicesDatabase
                    if let file { db = try .snapshot(file) } else { db = try .sample() }
                    created = db
                    payload = try db.catalog { ticket.cancelled }
                case "inspect", "sql":
                    guard let connection, try args.string("id") == connection.id else { throw IDEError("Reopen the database and try again.") }
                    created = nil
                    if action == "sql" { payload = try connection.query(args.string("sql")) { ticket.cancelled } }
                    else { payload = try connection.inspect(args.string("table")) { ticket.cancelled } }
                default: throw IDEError("Unknown database action.")
                }
                DispatchQueue.main.async { self.complete(ticket, reply, .success(payload), database: created) }
            } catch {
                DispatchQueue.main.async { self.complete(ticket, reply, .failure(error)) }
            }
        }
    }

    func handle(_ args: Payload, activeRoot: String, trusted: Bool, window: NSWindow?, testing: Bool, reply: @escaping Reply) {
        guard let action = args["action"] as? String, let id = args["session"] as? String, !id.isEmpty, id.count <= 128 else {
            reply(nil, "Reopen Services and try again."); return
        }
        if action == "close" || action == "cancel" {
            if session == id { if action == "close" { close() } else { cancel() } }
            reply(true, nil)
            return
        }
        let root = args["root"] as? String ?? ""
        guard root.isEmpty || root == activeRoot else { reply(nil, "This project is no longer open."); return }
        if session != id { close(); session = id }
        guard operation == nil else { reply(nil, "Wait for the current operation or cancel it first."); return }
        let ticket = ServicesTicket()
        operation = ticket
        do {
            switch action {
            case "sample", "inspect", "sql":
                submit(args, ticket: ticket, reply: reply)
            case "attach":
                guard !testing, let window, window.attachedSheet == nil else { throw IDEError("Finish the current dialog before choosing a database.") }
                let panel = NSOpenPanel()
                panel.message = "Open a private read-only SQLite snapshot up to 128 MiB. Close writers first."
                panel.prompt = "Open Snapshot"
                panel.canChooseDirectories = false
                panel.canChooseFiles = true
                panel.allowsMultipleSelection = false
                panel.resolvesAliases = false
                panel.beginSheetModal(for: window) { answer in
                    guard ticket === self.operation, answer == .OK, let file = panel.url else {
                        self.complete(ticket, reply, .success(["cancelled": true]))
                        return
                    }
                    self.submit(args, file: file, ticket: ticket, reply: reply)
                }
            case "request":
                guard !root.isEmpty, trusted else { throw IDEError("Run the application and trust its local project first.") }
                let input = try ServicesRequest(args)
                guard !testing, let window, window.attachedSheet == nil else { throw IDEError("Finish the current dialog before sending a request.") }
                let prompt = NSAlert()
                prompt.alertStyle = input.changesState ? .warning : .informational
                prompt.messageText = "\(input.method) to 127.0.0.1:\(input.port)?"
                let body = input.request.httpBody.map { "\n\nJSON body · \($0.count) bytes" } ?? ""
                let caution = input.changesState ? "This request may change local data. " : ""
                prompt.informativeText = "\(caution)Send once to this local endpoint. No redirects or stored credentials.\n\n\(input.path)\(body)"
                prompt.addButton(withTitle: "Cancel")
                prompt.addButton(withTitle: "Send Once")
                prompt.beginSheetModal(for: window) { result in
                    guard result == .alertSecondButtonReturn, ticket === self.operation else {
                        self.complete(ticket, reply, .success(["cancelled": true]))
                        return
                    }
                    self.network = ServicesHTTP.send(input) { result in
                        DispatchQueue.main.async { self.complete(ticket, reply, result) }
                    }
                }
            default: throw IDEError("Unknown Services operation.")
            }
        } catch { complete(ticket, reply, .failure(error)) }
    }
}
