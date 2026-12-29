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

/// Bindings travel only with a single query. The statement text in history
/// and the project's named SQL drafts contain placeholders, never these values.
private struct ServicesParameters {
    enum Value {
        case integer(Int64), decimal(Double), text(String)
        var text: String {
            switch self {
            case .integer(let number): return String(number)
            case .decimal(let number): return String(number)
            case .text(let string): return string
            }
        }
    }
    static func decode(_ payload: Payload) throws -> [Payload] {
        guard let raw = payload["bindings"] else { return [] }
        guard let values = raw as? [Payload] else { throw IDEError("Check the SQL parameters.") }
        return values
    }
    let values: [String:Value]
    init(_ bindings: [Payload]) throws {
        guard bindings.count <= 32 else { throw IDEError("Use at most 32 SQL parameters.") }
        var result = [String:Value]()
        for binding in bindings {
            guard binding.count == 3, let name = binding["name"] as? String, let kind = binding["kind"] as? String,
                  let value = binding["value"] as? String, name.utf8.count <= 48,
                  name.range(of: #"^[a-zA-Z_][a-zA-Z0-9_]*\z"#, options: .regularExpression) != nil,
                  result[name] == nil, value.utf8.count <= 1024, !value.utf8.contains(0),
                  !ServicesPrivacy.sensitive(name), !ServicesPrivacy.containsSecret(value) else {
                throw IDEError("Use distinct :names and non-sensitive values up to 1,024 bytes.")
            }
            switch kind {
            case "integer":
                guard let number = Int64(value) else { throw IDEError("Use a signed 64-bit integer.") }
                result[name] = .integer(number)
            case "decimal":
                guard value.range(of: #"^[+-]?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?\z"#,options:.regularExpression) != nil,
                      let number = Double(value), number.isFinite else { throw IDEError("Use a finite decimal number.") }
                result[name] = .decimal(number)
            case "text": result[name] = .text(value)
            default: throw IDEError("Choose Text, Integer or Decimal for every SQL parameter.")
            }
        }
        values = result
    }
    func apply(to stmt: OpaquePointer) throws {
        let count = sqlite3_bind_parameter_count(stmt)
        guard count == values.count else { throw IDEError("Supply one value per :name. Positional parameters aren't available.") }
        guard count > 0 else { return }
        for index in 1...count {
            guard let raw = sqlite3_bind_parameter_name(stmt,index), let name = String(validatingUTF8: raw),
                  name.first == ":", let binding = values[String(name.dropFirst())] else {
                throw IDEError("Use :name for each SQL parameter.")
            }
            let status: Int32
            switch binding {
            case .integer(let value): status = sqlite3_bind_int64(stmt,index,value)
            case .decimal(let value): status = sqlite3_bind_double(stmt,index,value)
            case .text(let text):
                let copy = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
                status = text.withCString { sqlite3_bind_text(stmt,index,$0,-1,copy) }
            }
            guard status == SQLITE_OK else { throw IDEError("Could not bind a SQL parameter.") }
        }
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
            (SQLITE_LIMIT_VARIABLE_NUMBER, 32), (SQLITE_LIMIT_TRIGGER_DEPTH, 0), (SQLITE_LIMIT_WORKER_THREADS, 0)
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

    private func statement(_ sql: String, user: Bool = false, staging: Bool = false) throws -> OpaquePointer {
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
            if staging && sqlite3_bind_parameter_count(result) > 0 {
                sqlite3_finalize(result)
                throw IDEError("SQL parameters are available in read-only queries only.")
            }
            guard !user || staging || (sqlite3_stmt_readonly(result) == 1 && sqlite3_column_count(result) > 0) else {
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
        guard let bytes = sqlite3_column_text(row, index), sqlite3_column_bytes(row, index) <= 1024 else { return "" }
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

    // Read declarations only. Quoted PRAGMAs avoid user-defined tables or
    // views shadowing the names of the table-valued schema functions.
    private func keyRows(_ quoted: String) throws -> [Payload] {
        try metadata("PRAGMA main.foreign_key_list(\(quoted))") { row in
            ["id": Int(sqlite3_column_int(row, 0)), "order": Int(sqlite3_column_int(row, 1)),
             "table": field(row, 2), "column": field(row, 3), "implicit": sqlite3_column_type(row, 4) == SQLITE_NULL,
             "target": field(row, 4), "update": field(row, 5), "delete": field(row, 6)]
        }
    }

    func relationships(cancelled: @escaping () -> Bool = { false }) throws -> Payload {
        start(cancelled)
        defer { stop() }
        var links = [Payload]()
        var bytes = 0
        for name in tables.sorted() {
            if cancelled() { throw IDEError("Operation canceled.") }
            if DispatchTime.now().uptimeNanoseconds > deadline { throw IDEError("Schema inspection timed out.") }
            let quoted = "'" + name.replacingOccurrences(of: "'", with: "''") + "'"
            let keys = try keyRows(quoted)
            for row in keys {
                bytes += name.utf8.count + row.values.compactMap { $0 as? String }.reduce(0) { $0 + $1.utf8.count }
            }
            // Stop before the first incomplete table, including composite keys.
            if links.count + keys.count > 1024 || bytes > 512 * 1024 { return ["links":links, "partial":true] }
            for var row in keys {
                row["from"] = name
                links.append(row)
            }
        }
        return ["links":links, "partial":false]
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
        let references = try keyRows(name)
        let groups = Dictionary(grouping: references) { $0["id"] as? Int }
        let keys = references.map { row -> Payload in
            var result = row
            result["single"] = groups[row["id"] as? Int]?.count == 1
            return result
        }
        let indexRows = try metadata("PRAGMA main.index_list(\(name))") { row in
            ["name": field(row, 1), "unique": sqlite3_column_int(row, 2) != 0, "origin": field(row, 3),
             "partial": sqlite3_column_int(row, 4) != 0]
        }
        var terms = 0
        let indexes = try indexRows.map { row -> Payload in
            guard let index = row["name"] as? String, !index.isEmpty else { return row }
            let quoted = "'" + index.replacingOccurrences(of: "'", with: "''") + "'"
            let allTerms = try metadata("PRAGMA main.index_xinfo(\(quoted))") { term in
                ["name": field(term, 2), "expression": sqlite3_column_int(term, 1) == -2,
                 "descending": sqlite3_column_int(term, 3) != 0, "key": sqlite3_column_int(term, 5) != 0]
            }
            let fields = allTerms.filter { $0["key"] as? Bool == true }
            terms += fields.count
            guard terms <= 1024 else { throw IDEError("Choose a table with fewer than 1,024 indexed terms.") }
            var result = row
            result["fields"] = fields
            return result
        }
        return ["columns": columns, "foreignKeys": keys, "indexes": indexes]
    }


    // Fork from the last committed in-memory image. A failed proposal, a
    // canceled worker or a rollback can never change any earlier image.
    private static let editLimit = 32 * 1024 * 1024
    private var writeTable = ""
    private var writeKind = ""
    private var writeRows = [String]()
    private var writeCount = 0
    private var committed = false

    private func image() throws -> (UnsafeMutablePointer<UInt8>, Int64) {
        var size: Int64 = 0
        guard let bytes = sqlite3_serialize(db, "main", &size, 0) else {
            throw IDEError("Could not make a private working copy.")
        }
        guard size >= 100 && size <= ServicesDatabase.editLimit else {
            sqlite3_free(bytes)
            throw IDEError("Working copies support databases up to 32 MiB. The snapshot stays read-only.")
        }
        return (bytes, size)
    }

    private func internalCommand(_ sql: String) throws {
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw failure }
    }

    private func fork(cancelled: @escaping () -> Bool) throws -> ServicesDatabase {
        guard !cancelled() else { throw IDEError("Operation canceled.") }
        let draft = try ServicesDatabase(name: name)
        let (bytes, size) = try image()
        let encoded = Int(bytes[16]) * 256 + Int(bytes[17])
        let pageSize = encoded == 1 ? 65536 : encoded
        guard pageSize >= 512 && pageSize <= 65536 && pageSize.nonzeroBitCount == 1 else {
            sqlite3_free(bytes)
            throw IDEError("The SQLite page size is invalid.")
        }
        // SQLite takes ownership of bytes, including when deserialization fails.
        guard sqlite3_deserialize(draft.db, "main", bytes, size, size,
                                  UInt32(SQLITE_DESERIALIZE_FREEONCLOSE | SQLITE_DESERIALIZE_RESIZEABLE)) == SQLITE_OK else {
            throw IDEError("Could not open the private working copy.")
        }
        draft.tables = tables
        try draft.configure()
        try draft.internalCommand("""
            PRAGMA foreign_keys=ON;
            PRAGMA max_page_count=\(ServicesDatabase.editLimit / pageSize);
            PRAGMA query_only=OFF;
            BEGIN IMMEDIATE;
            """)
        return draft
    }

    // A review token belongs to this exact in-memory image. The staging API
    // accepts no replacement SQL. Consume the token even if staging fails.
    private var migrationReview: (token: String, statements: [String])?

    func forgetReview() { migrationReview = nil }

    func previewMigration(_ statements: [String], cancelled: @escaping () -> Bool = { false }) throws -> Payload {
        forgetReview()
        let (_, report) = try migration(statements, retain: false, cancelled: cancelled)
        guard let count = report["changes"] as? Int, count > 0 else { return report }
        let token = UUID().uuidString
        migrationReview = (token, statements)
        var result = report
        result["reviewToken"] = token
        return result
    }

    func stageMigration(_ token: String, cancelled: @escaping () -> Bool = { false }) throws -> (ServicesDatabase, Payload) {
        guard let review = migrationReview, review.token == token else {
            throw IDEError("Run a fresh dry run before staging this migration.")
        }
        forgetReview()
        return try migration(review.statements, retain: true, cancelled: cancelled)
    }

    private func migration(_ statements: [String], retain: Bool,
                           cancelled: @escaping () -> Bool) throws -> (ServicesDatabase, Payload) {
        guard (1...16).contains(statements.count), statements.reduce(0, { $0 + $1.utf8.count }) <= 65_536 else {
            throw IDEError("Select one to sixteen schema statements, up to 64 KiB in total.")
        }
        let begin = DispatchTime.now().uptimeNanoseconds
        let draft = try fork(cancelled: cancelled)
        var steps = [Payload]()
        var staged = false
        defer {
            draft.stop()
            if !staged && sqlite3_get_autocommit(draft.db) == 0 { try? draft.internalCommand("ROLLBACK") }
        }
        draft.start(cancelled)
        for (i, sql) in statements.enumerated() {
            do {
                guard !cancelled() else { throw IDEError("Preview canceled.") }
                steps.append(try draft.previewStep(sql))
            } catch {
                throw IDEError("Statement \(i+1) · \(error.localizedDescription) Preview discarded.")
            }
        }
        let check = try draft.statement("PRAGMA main.foreign_key_check")
        let result = sqlite3_step(check)
        sqlite3_finalize(check)
        guard result != SQLITE_ROW else { throw IDEError("Foreign key check failed. Preview discarded.") }
        guard result == SQLITE_DONE else { throw draft.failure }
        draft.stop()
        let updated = try draft.catalog(cancelled: cancelled)
        let changed = steps.compactMap { $0["table"] as? String }.filter { !$0.isEmpty }
        var diff = [Payload]()
        var seen = Set<String>()
        var bytes = try JSONSerialization.data(withJSONObject: steps).count
        for table in changed where seen.insert(table).inserted {
            guard !cancelled() else { throw IDEError("Preview canceled.") }
            let before: Payload = tables.contains(table) ? try inspect(table, cancelled: cancelled) : [:]
            let after = try draft.inspect(table, cancelled: cancelled)
            let change: Payload = ["table": table, "before": before, "after": after]
            bytes += try JSONSerialization.data(withJSONObject: change).count
            guard bytes <= 524_288 else { throw IDEError("Review a smaller schema change. Preview discarded.") }
            diff.append(change)
        }
        guard !cancelled() else { throw IDEError("Preview canceled.") }
        var report: Payload = ["steps": steps, "rolledBack": !retain, "diff": diff, "changes": changed.count]
        if retain {
            guard let first = changed.first else { throw IDEError("This script leaves the schema unchanged.") }
            try draft.internalCommand("PRAGMA query_only=ON")
            draft.writeTable = first
            draft.writeKind = "MIGRATION"
            report["kind"] = draft.writeKind
            report["token"] = draft.id
            report["tables"] = updated["tables"]
            staged = true
        } else {
            try draft.internalCommand("ROLLBACK")
        }
        report["ms"] = Double(DispatchTime.now().uptimeNanoseconds - begin) / 1_000_000
        return (draft, report)
    }

    private var ddlKind = ""
    private var ddlTable = ""
    private var ddlIndex = ""

    private func previewStep(_ sql: String) throws -> Payload {
        let blocked = IDEError("Use CREATE TABLE, CREATE INDEX or ALTER TABLE ADD COLUMN with simple constraints.")
        let input = sql.trimmingCharacters(in: .whitespacesAndNewlines)
        if input.range(of: #"(?i)^CREATE\s+TABLE\b"#,options:.regularExpression) != nil { ddlKind = "TABLE" }
        else if input.range(of: #"(?i)^CREATE\s+(?:UNIQUE\s+)?INDEX\b"#,options:.regularExpression) != nil { ddlKind = "INDEX" }
        else if input.range(of: #"(?i)^ALTER\s+TABLE\s+(?:[a-z_][a-z0-9_$]*|"(?:""|[^"])+")\s+ADD\b"#,options:.regularExpression) != nil { ddlKind = "ADD" }
        else { throw blocked }
        ddlTable = ""
        ddlIndex = ""
        func version() throws -> Int32 {
            let stmt = try statement("PRAGMA main.schema_version")
            defer { sqlite3_finalize(stmt) }
            guard sqlite3_step(stmt) == SQLITE_ROW else { throw failure }
            return sqlite3_column_int(stmt,0)
        }
        let before = try version()
        let context = Unmanaged.passUnretained(self).toOpaque()
        let status = sqlite3_set_authorizer(db, { ctx, action, object, arg, schema, source in
            guard let ctx, source == nil else { return SQLITE_DENY }
            let connection = Unmanaged<ServicesDatabase>.fromOpaque(ctx).takeUnretainedValue()
            if let schema, String(cString: schema) != "main" { return SQLITE_DENY }
            let name = object.map { String(cString: $0) } ?? ""
            let detail = arg.map { String(cString: $0) } ?? ""
            switch action {
            case SQLITE_INSERT, SQLITE_UPDATE:
                return name == "sqlite_master" && schema != nil ? SQLITE_OK : SQLITE_DENY
            case SQLITE_CREATE_TABLE:
                guard connection.ddlKind == "TABLE", schema != nil else { return SQLITE_DENY }
                if connection.ddlTable.isEmpty { connection.ddlTable = name }
                return SQLITE_OK
            case SQLITE_CREATE_INDEX:
                guard connection.ddlKind != "ADD", schema != nil else { return SQLITE_DENY }
                if connection.ddlKind == "INDEX" {
                    connection.ddlIndex = name
                    connection.ddlTable = detail
                }
                return SQLITE_OK
            case SQLITE_REINDEX:
                return connection.ddlKind == "INDEX" && connection.ddlIndex == name ? SQLITE_OK : SQLITE_DENY
            case SQLITE_ALTER_TABLE:
                guard connection.ddlKind == "ADD", name == "main" else { return SQLITE_DENY }
                connection.ddlTable = detail
                return SQLITE_OK
            case SQLITE_READ:
                if name == "sqlite_master" { return SQLITE_OK }
                return name == connection.ddlTable && !ServicesPrivacy.sensitive(detail) ? SQLITE_OK : SQLITE_DENY
            case SQLITE_FUNCTION:
                // SQLite internally rewrites the schema text for ADD COLUMN.
                return connection.ddlKind == "ADD" && ["printf","substr","length"].contains(detail.lowercased()) ? SQLITE_OK : SQLITE_DENY
            default: return SQLITE_DENY
            }
        }, context)
        guard status == SQLITE_OK else { throw blocked }
        do {
            defer { sqlite3_set_authorizer(db,nil,nil) }
            let stmt: OpaquePointer
            do { stmt = try statement(sql,user:true,staging:true) }
            catch { if sqlite3_errcode(db) == SQLITE_AUTH { throw blocked }; throw error }
            defer { sqlite3_finalize(stmt) }
            guard sqlite3_column_count(stmt) == 0, sqlite3_stmt_isexplain(stmt) == 0 else { throw blocked }
            guard sqlite3_step(stmt) == SQLITE_DONE else { throw failure }
            guard sqlite3_get_autocommit(db) == 0 else { throw blocked }
        }
        let skipped = try version() == before
        let fieldName = "'" + ddlTable.replacingOccurrences(of:"'",with:"''") + "'"
        var columns = [Payload]()
        if !skipped {
            guard !ddlTable.isEmpty, ddlTable.utf8.count <= 512, ddlIndex.utf8.count <= 512,
                  !ServicesPrivacy.containsSecret(ddlTable), !ServicesPrivacy.containsSecret(ddlIndex) else { throw blocked }
            if ddlKind != "INDEX" {
                columns = try metadata("PRAGMA main.table_xinfo(\(fieldName))") { row in
                    ["name": field(row,1), "type": field(row,2), "required": sqlite3_column_int(row,3) != 0,
                     "primary": sqlite3_column_int(row,5) != 0]
                }
                if ddlKind == "ADD" { columns = Array(columns.suffix(1)) }
            }
        }
        return ["kind": ddlKind, "table": skipped ? "" : ddlTable, "index": skipped ? "" : ddlIndex,
                "columns": columns, "skipped": skipped]
    }

    func stage(_ sql: String, cancelled: @escaping () -> Bool = { false }) throws -> (ServicesDatabase, Payload) {
        forgetReview()
        let draft = try fork(cancelled: cancelled)
        do {
            try draft.mutate(sql, cancelled: cancelled)
            guard !cancelled() else { throw IDEError("Operation canceled.") }
            try draft.internalCommand("PRAGMA query_only=ON")
            let result: Payload = ["token": draft.id, "table": draft.writeTable, "kind": draft.writeKind,
                                   "changes": draft.writeCount, "rowids": draft.writeRows]
            return (draft, result)
        } catch {
            try? draft.internalCommand("ROLLBACK")
            throw error
        }
    }

    private func mutate(_ sql: String, cancelled: @escaping () -> Bool) throws {
        start(cancelled)
        defer { stop() }
        let context = Unmanaged.passUnretained(self).toOpaque()
        let blocked = IDEError("Stage one INSERT, UPDATE or DELETE on a regular table. Omit RETURNING, triggers and sensitive fields.")
        let status = sqlite3_set_authorizer(db, { ctx, action, object, arg, schema, source in
            guard let ctx, source == nil else { return SQLITE_DENY }
            let connection = Unmanaged<ServicesDatabase>.fromOpaque(ctx).takeUnretainedValue()
            if let schema, String(cString: schema) != "main" { return SQLITE_DENY }
            switch action {
            case SQLITE_SELECT, SQLITE_RECURSIVE: return SQLITE_OK
            case SQLITE_FUNCTION:
                guard let arg, ServicesDatabase.allowedFunctions.contains(String(cString: arg).lowercased()) else { return SQLITE_DENY }
                return SQLITE_OK
            case SQLITE_READ:
                if let arg, ServicesPrivacy.sensitive(String(cString: arg)) { return SQLITE_DENY }
                return SQLITE_OK
            case SQLITE_INSERT, SQLITE_UPDATE, SQLITE_DELETE:
                guard let object, schema != nil else { return SQLITE_DENY }
                let table = String(cString: object)
                guard connection.tables.contains(table),
                      connection.writeTable.isEmpty || connection.writeTable == table else { return SQLITE_DENY }
                if action == SQLITE_UPDATE, let arg, ServicesPrivacy.sensitive(String(cString: arg)) { return SQLITE_DENY }
                if connection.writeTable.isEmpty {
                    connection.writeTable = table
                    connection.writeKind = action == SQLITE_INSERT ? "INSERT" : action == SQLITE_UPDATE ? "UPDATE" : "DELETE"
                }
                // Disable SQLite's bulk-delete shortcut so that the update
                // hook can report deleted row IDs for the before/after view.
                return action == SQLITE_DELETE ? SQLITE_IGNORE : SQLITE_OK
            default: return SQLITE_DENY
            }
        }, context)
        guard status == SQLITE_OK else { throw blocked }
        sqlite3_update_hook(db, { ctx, _, _, table, rowid in
            guard let ctx, let table else { return }
            let draft = Unmanaged<ServicesDatabase>.fromOpaque(ctx).takeUnretainedValue()
            if draft.writeRows.count < 20 && draft.writeTable == String(cString: table) {
                draft.writeRows.append(String(rowid))
            }
        }, context)
        defer { sqlite3_update_hook(db, nil, nil) }
        let stmt: OpaquePointer
        do { stmt = try statement(sql, user: true, staging: true) }
        catch { if sqlite3_errcode(db) == SQLITE_AUTH { throw blocked }; throw error }
        defer { sqlite3_finalize(stmt) }
        guard !writeTable.isEmpty, sqlite3_stmt_readonly(stmt) == 0,
              sqlite3_column_count(stmt) == 0, sqlite3_stmt_isexplain(stmt) == 0 else { throw blocked }
        guard sqlite3_step(stmt) == SQLITE_DONE else { throw failure }
        writeCount = Int(sqlite3_changes(db))
        guard sqlite3_get_autocommit(db) == 0 else { throw IDEError("The staged transaction ended unexpectedly.") }
        sqlite3_set_authorizer(db, nil, nil)
        let check = try statement("PRAGMA main.foreign_key_check")
        defer { sqlite3_finalize(check) }
        let result = sqlite3_step(check)
        if result == SQLITE_ROW { throw IDEError("A foreign key check failed. The proposed change was rolled back.") }
        guard result == SQLITE_DONE else { throw failure }
    }

    func finish(accept: Bool) throws {
        guard sqlite3_get_autocommit(db) == 0, !writeTable.isEmpty else {
            throw IDEError("There is no staged change for this working copy.")
        }
        try internalCommand(accept ? "COMMIT" : "ROLLBACK")
        committed = accept
    }

    /// The native chooser supplies only a directory. O_EXCL prevents existing
    /// files, symlinks and concurrent saves from being overwritten.
    func export(in directory: URL) throws -> Payload {
        guard committed && sqlite3_get_autocommit(db) == 1, directory.isFileURL else {
            throw IDEError("Commit a change to the working copy before exporting.")
        }
        let name = "Impulse-" + String(UUID().uuidString.prefix(12)) + ".sqlite3"
        let url = directory.appendingPathComponent(name)
        let (bytes, size) = try image()
        defer { sqlite3_free(bytes) }
        let fd = Darwin.open(url.path, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { throw IDEError("Could not create a new database in this folder.") }
        var saved = false
        defer {
            Darwin.close(fd)
            if !saved { Darwin.unlink(url.path) }
        }
        var offset = 0
        while offset < Int(size) {
            let count = Darwin.write(fd, bytes.advanced(by: offset), Int(size) - offset)
            if count == -1 && errno == EINTR { continue }
            guard count > 0 else { throw IDEError("Could not finish writing a new database.") }
            offset += count
        }
        guard fsync(fd) == 0 else { throw IDEError("Could not flush the new database to disk.") }
        saved = true
        return ["name": name, "size": size]
    }

    func query(_ sql: String, bindings: [Payload] = [], cancelled: @escaping () -> Bool = { false }) throws -> Payload {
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
        try ServicesParameters(bindings).apply(to:stmt)
        let names = (0..<sqlite3_column_count(stmt)).map { i in String(cString: sqlite3_column_name(stmt, i)) }
        guard names.reduce(0, { $0 + $1.utf8.count }) < 16_384 else { throw IDEError("Use shorter column names.") }
        let hidden = names.map(ServicesPrivacy.sensitive)
        let origins: [[String:String]] = (0..<sqlite3_column_count(stmt)).map { i in
            guard !hidden[Int(i)], let rawTable = sqlite3_column_table_name(stmt, i),
                  let rawColumn = sqlite3_column_origin_name(stmt, i) else { return [:] }
            let table = String(cString: rawTable), column = String(cString: rawColumn)
            guard !table.isEmpty, !column.isEmpty, table.utf8.count <= 512, column.utf8.count <= 512,
                  !ServicesPrivacy.containsSecret(table), !ServicesPrivacy.sensitive(column),
                  !ServicesPrivacy.containsSecret(column) else { return [:] }
            return ["table":table, "column":column]
        }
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
                    guard let pointer = sqlite3_column_text(stmt, index) else { throw IDEError("Could not read a text cell.") }
                    let count = Int(sqlite3_column_bytes(stmt, index)), limit = ServicesDatabase.maxText
                    let text = String(decoding: UnsafeBufferPointer(start: pointer, count: min(count,limit)), as: UTF8.self)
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
        return ["columns": columns, "origins": origins, "rows": rows, "truncated": truncated, "clipped": clipped, "masked": masked,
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

/// Actuator metadata can include absolute paths, configuration and service
/// details. Project the small fields the UI needs before crossing the bridge.
/// The parser also handles MVC and WebFlux's separate dispatcher collections.
enum ServicesActuator: String {
    case health, mappings, beans
    static let maximum = 4 * 1024 * 1024

    init(_ args: Payload) throws {
        guard let name = args["kind"] as? String, let kind = Self(rawValue: name) else {
            throw IDEError("Choose health, mappings or beans for this runtime check.")
        }
        self = kind
    }

    func request(_ args: Payload) throws -> ServicesRequest {
        let base = try args.string("base")
        guard base.hasPrefix("/"), base.count <= 224, base.utf8.allSatisfy({
            Self.isName($0) || $0 == 47
        }), !base.contains("//"), !base.contains(".."), !base.contains("/."), !base.hasSuffix("/"),
          !ServicesPrivacy.sensitive(base), let port = args["port"] as? Int else {
            throw IDEError("Provide the local port and an Actuator base such as /actuator.")
        }
        return try ServicesRequest(["method":"GET", "path":base + "/" + rawValue,"port":port])
    }

    private static func isName(_ byte: UInt8) -> Bool {
        (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte) ||
        byte == 45 || byte == 46 || byte == 95
    }
    private static func label(_ raw: Any?, path: Bool = false) -> String? {
        guard let text = raw as? String, !text.isEmpty, text.utf8.count <= 256,
              text.utf8.allSatisfy({ isName($0) || (path ? [47,42,123,125,58,91,93,44].contains($0) : [36,35].contains($0)) }),
              !ServicesPrivacy.sensitive(text), !ServicesPrivacy.containsSecret(text) else { return nil }
        return text
    }

    func project(_ bytes: Data) throws -> Payload {
        let invalid = IDEError("No compatible \(rawValue) data in this response. Check the endpoint and its exposure.")
        guard bytes.count <= Self.maximum,
              let json = try? JSONSerialization.jsonObject(with:bytes) as? Payload else { throw invalid }
        var entries = [Payload](),partial = false,budget = 448 * 1024
        func add(_ item: Payload) {
            guard entries.count < 2048, budget > 0,
                  let cost = try? JSONSerialization.data(withJSONObject:item).count, cost + 2 <= budget else {
                partial = true; budget = 0; return
            }
            budget -= cost + 2
            entries.append(item)
        }
        if self == .health {
            let states = ["UP","DOWN","OUT_OF_SERVICE","UNKNOWN"]
            guard let status = json["status"] as? String, states.contains(status) else { throw invalid }
            if let components = json["components"] as? Payload {
                if components.count > 256 { partial = true }
                for (key,value) in components.prefix(256) {
                    guard let name = Self.label(key), let component = value as? Payload,
                          let state = component["status"] as? String, states.contains(state) else {
                        partial = true; continue
                    }
                    add(["name":name,"state":state])
                }
            }
            return ["state":status,"entries":entries,"partial":partial]
        }
        guard let contexts = json["contexts"] as? Payload, !contexts.isEmpty else { throw invalid }
        if contexts.count > 8 { partial = true }
        var observed = false
        // Internal context ordinals keep repeated names separate, including
        // those whose context labels were suppressed by the privacy filter.
        let selected = Array(contexts.prefix(8))
        let slots = Dictionary(uniqueKeysWithValues:selected.enumerated().map { ($0.element.key,$0.offset) })
        var parents = [Int](repeating:-1,count:selected.count)
        for (slot,pair) in selected.enumerated() {
            let (id,value) = pair
            guard let context = value as? Payload, let data = context[rawValue] as? Payload else { continue }
            observed = true
            let contextName = Self.label(id) ?? "application"
            if self == .beans {
                if let parent = context["parentId"] as? String {
                    if let index = slots[parent], index != slot { parents[slot] = index }
                    else { partial = true }
                }
                if data.count > 4096 { partial = true }
                for (key,value) in data.prefix(4096) {
                    guard budget > 0 else { break }
                    guard let bean = value as? Payload, let name = Self.label(key), let type = Self.label(bean["type"]) else {
                        partial = true; continue
                    }
                    let dependencies = bean["dependencies"] as? [String] ?? []
                    let aliases = bean["aliases"] as? [String] ?? []
                    let deps = dependencies.prefix(24).compactMap { Self.label($0) }
                    let names = aliases.prefix(8).compactMap { Self.label($0) }
                    if dependencies.count != deps.count || aliases.count != names.count { partial = true }
                    add(["name":name,"type":type,"scope":Self.label(bean["scope"]) ?? "unknown",
                         "dependencies":deps,"aliases":names,"context":contextName,"slot":slot])
                }
                continue
            }
            for key in ["dispatcherServlets","dispatcherHandlers"] {
                guard let dispatchers = data[key] as? Payload else { continue }
                if dispatchers.count > 16 { partial = true }
                for value in dispatchers.values.prefix(16) {
                    guard let handlers = value as? [Payload] else { partial = true; continue }
                    if handlers.count > 2048 { partial = true }
                    for item in handlers.prefix(2048) {
                        guard budget > 0 else { break }
                        guard let details = item["details"] as? Payload, let method = details["handlerMethod"] as? Payload,
                              let name = Self.label(method["name"]), let owner = Self.label(method["className"]),
                              let conditions = details["requestMappingConditions"] as? Payload,
                              let paths = conditions["patterns"] as? [String] else { continue }
                        let methods = conditions["methods"] as? [String] ?? []
                        if paths.count > 32 || methods.count > 8 { partial = true }
                        for path in paths.prefix(32) {
                            guard let pattern = Self.label(path, path:true), pattern.hasPrefix("/") else {
                                partial = true; continue
                            }
                            for verb in (methods.isEmpty ? ["ANY"] : methods).prefix(8) {
                                guard ["GET","POST","PUT","PATCH","DELETE","HEAD","OPTIONS","TRACE","ANY"].contains(verb) else {
                                    partial = true; continue
                                }
                                add(["context":contextName,"owner":owner,"handler":name,"path":pattern,"verb":verb])
                            }
                        }
                    }
                }
            }
        }
        guard observed else { throw invalid }
        if self == .beans { return ["entries":entries,"partial":partial,"parents":parents] }
        return ["entries":entries,"partial":partial]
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

    private let inspector: ServicesActuator?
    private var limit: Int { inspector == nil ? Self.limit : ServicesActuator.maximum }
    private init(inspector: ServicesActuator?, done: @escaping (Result<Payload, Error>) -> Void) {
        self.inspector = inspector
        self.done = done
    }

    static func send(_ input: ServicesRequest, inspector: ServicesActuator? = nil, done: @escaping (Result<Payload, Error>) -> Void) -> URLSessionDataTask {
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
        let session = URLSession(configuration: config, delegate: ServicesHTTP(inspector: inspector, done: done), delegateQueue: nil)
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
        oversized = response.expectedContentLength > limit && dataTask.originalRequest?.httpMethod != "HEAD"
        completionHandler(oversized || self.response == nil ? .cancel : .allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if data.count > limit - bytes.count {
            oversized = true
            dataTask.cancel()
        } else { bytes.append(data) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if oversized {
            done(.failure(IDEError(inspector == nil ? "The response exceeded 256 KiB. Request a smaller page." : "Actuator returned more than 4 MiB. Choose a smaller endpoint.")))
            return
        }
        guard error == nil, let response else {
            let code = (error as? URLError)?.code
            let reason = code == .timedOut ? "Timed out waiting for the local service." :
                code == .cancelled ? "Request canceled." : "Could not reach the service. Check the port and start the application."
            done(.failure(IDEError(reason)))
            return
        }
        if let inspector {
            var report: Payload = ["status":response.statusCode,"bytes":bytes.count,
                "ms":Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000]
            if (200...299).contains(response.statusCode) || (inspector == .health && response.statusCode == 503) {
                do { report["report"] = try inspector.project(bytes) }
                catch { done(.failure(error)); return }
            }
            done(.success(report))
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

/// A collection is an explicit, reviewed batch. Validate every entry before
/// allowing the first request. No response ever feeds the next request.
@MainActor final class ServicesHTTPSuite {
    let inputs: [ServicesRequest]
    var modifies: Int { inputs.filter(\.changesState).count }
    var review: String {
        inputs.enumerated().map { (offset, input) in
            let endpoint = "\(offset + 1). \(input.method)  http://127.0.0.1:\(input.port)\(input.path)"
            if let body = input.request.httpBody { return endpoint + "\n" + String(decoding: body, as: UTF8.self) }
            return endpoint
        }.joined(separator: "\n\n")
    }

    init(_ args: Payload) throws {
        guard let requests = args["requests"] as? [Payload], (1...16).contains(requests.count) else {
            throw IDEError("Select between 1 and 16 requests from this collection.")
        }
        inputs = try requests.map(ServicesRequest.init)
        guard inputs.reduce(0, { $0 + ($1.request.httpBody?.count ?? 0) }) <= 65_536 else {
            throw IDEError("Reduce the combined JSON bodies to 64 KiB or less.")
        }
    }

    func prompt() -> NSAlert {
        let prompt = NSAlert()
        prompt.alertStyle = modifies > 0 ? .warning : .informational
        prompt.messageText = "Send \(inputs.count) local requests in order?"
        prompt.informativeText = (modifies > 0 ? "\(modifies) may change local data. " : "") +
            "Review each method, destination and JSON body. No redirects, stored credentials or retries. Checks run after the requests."
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 520, height: 220))
        scroll.borderType = .bezelBorder
        scroll.hasVerticalScroller = true
        let view = NSTextView(frame: NSRect(origin: .zero, size: scroll.contentSize))
        view.isRichText = false
        view.isEditable = false
        view.isVerticallyResizable = true
        view.autoresizingMask = [.width]
        view.textContainer?.widthTracksTextView = true
        view.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        view.textContainerInset = NSSize(width: 5, height: 6)
        view.string = review
        scroll.documentView = view
        prompt.accessoryView = scroll
        prompt.addButton(withTitle: "Cancel")
        prompt.addButton(withTitle: "Send Collection")
        return prompt
    }

    func run(active: @escaping () -> Bool, started: @escaping (URLSessionDataTask) -> Void, done: @escaping (Payload) -> Void) {
        let deadline = DispatchTime.now() + 30
        var results: [Payload] = []
        func next() {
            guard active() else { done(["cancelled": true]); return }
            guard results.count < inputs.count else { done(["results": results]); return }
            guard DispatchTime.now() < deadline else { done(["results": results, "error": "Collection time limit reached."]); return }
            let request = inputs[results.count]
            started(ServicesHTTP.send(request) { response in
                DispatchQueue.main.async {
                    switch response {
                    case .success(let payload):
                        results.append(payload)
                        next()
                    case .failure(let error):
                        done(["results": results, "error": error.localizedDescription])
                    }
                }
            })
        }
        next()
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
    private var postgres: ServicesPostgres?
    private var committed: ServicesDatabase?
    private var pending: ServicesDatabase?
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
        postgres = nil
        committed = nil
        pending = nil
        session = nil
    }

    private func complete(_ ticket: ServicesTicket, _ reply: @escaping Reply, _ result: Result<Payload, Error>) {
        guard ticket === operation, !ticket.cancelled else { reply(nil, "Operation canceled."); return }
        operation = nil
        network = nil
        switch result {
        case .success(let payload):
            reply(payload, nil)
        case .failure(let error): reply(nil, error.localizedDescription)
        }
    }

    private func submit(_ args: Payload, file: URL? = nil, ticket: ServicesTicket, reply: @escaping Reply) {
        let connection = database, committed = self.committed, pending = self.pending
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
                case "inspect", "relations", "sql", "migration", "stageMigration", "stage", "commit", "rollback", "discard", "exportCopy":
                    guard let connection, try args.string("id") == connection.id else { throw IDEError("Reopen the database and try again.") }
                    let current = committed ?? connection
                    let preview = pending ?? current
                    switch action {
                    case "sql":
                        created = nil
                        let selected = args["before"] as? Bool == true ? current : preview
                        payload = try selected.query(args.string("sql"),bindings:ServicesParameters.decode(args)) { ticket.cancelled }
                    case "relations":
                        created = nil
                        payload = try preview.relationships { ticket.cancelled }
                    case "inspect":
                        created = nil
                        payload = try preview.inspect(args.string("table")) { ticket.cancelled }
                    case "migration":
                        created = nil
                        guard pending == nil else { throw IDEError("Resolve the pending change first.") }
                        guard let statements = args["statements"] as? [String] else { throw IDEError("Select migration statements.") }
                        payload = try current.previewMigration(statements) { ticket.cancelled }
                    case "stageMigration":
                        guard pending == nil else { throw IDEError("Resolve the pending change first.") }
                        (created, payload) = try current.stageMigration(args.string("reviewToken")) { ticket.cancelled }
                    case "stage":
                        guard pending == nil else { throw IDEError("Resolve the pending change first.") }
                        (created, payload) = try current.stage(args.string("sql")) { ticket.cancelled }
                    case "commit", "rollback":
                        guard let pending, try args.string("token") == pending.id else {
                            throw IDEError("This change is no longer staged.")
                        }
                        try pending.finish(accept: action == "commit")
                        created = action == "commit" ? pending : nil
                        payload = ["done": true]
                    case "discard":
                        guard pending == nil else { throw IDEError("Roll back or commit the pending change first.") }
                        current.forgetReview()
                        connection.forgetReview()
                        created = nil
                        payload = ["done": true]
                    default:
                        guard let file, let committed, pending == nil else { throw IDEError("Commit a working copy before exporting.") }
                        created = nil
                        payload = try committed.export(in: file)
                    }
                default: throw IDEError("Unknown database action.")
                }
                DispatchQueue.main.async {
                    guard ticket === self.operation, !ticket.cancelled else {
                        reply(nil, "Operation canceled.")
                        return
                    }
                    switch action {
                    case "sample", "attach":
                        self.database = created
                        self.postgres = nil
                        self.committed = nil
                        self.pending = nil
                    case "stage", "stageMigration": self.pending = created
                    case "commit":
                        self.committed = created
                        self.pending = nil
                    case "rollback": self.pending = nil
                    case "discard": self.committed = nil
                    default: break
                    }
                    self.complete(ticket, reply, .success(payload))
                }
            } catch {
                DispatchQueue.main.async { self.complete(ticket, reply, .failure(error)) }
            }
        }
    }

    private struct LocalPostgres {
        let database: String
        let user: String
        let schema: String
        let password: String
        let port: Int
    }

    private func showPostgres(_ window: NSWindow, _ args: Payload, ticket: ServicesTicket, reply: @escaping Reply) {
        let alert = NSAlert()
        alert.messageText = "Read a local PostgreSQL database"
        alert.informativeText = "Use a dedicated read-only role and a trusted PostgreSQL 14+ server on 127.0.0.1. Local traffic is unencrypted. An optional password requires SCRAM and libpq 16+. Connection details stay in this session."
        let database = NSTextField(string:"")
        let role = NSTextField(string:"")
        let schema = NSTextField(string:"public")
        let port = NSTextField(string:"5432")
        let password = NSSecureTextField(string:"")
        let fields: [(String,NSTextField)] = [("Database",database), ("Role",role), ("Schema",schema), ("Port",port), ("Password",password)]
        for (title, field) in fields {
            field.setAccessibilityLabel(title)
            field.usesSingleLineMode = true
            field.maximumNumberOfLines = 1
        }
        password.placeholderString = "Optional"
        let form = NSGridView(views:fields.map { [NSTextField(labelWithString:$0.0),$0.1] })
        form.column(at:0).xPlacement = .trailing
        form.column(at:1).width = 210
        form.rowSpacing = 9
        form.columnSpacing = 10
        form.setFrameSize(form.fittingSize)
        alert.accessoryView = form
        alert.addButton(withTitle:"Cancel")
        alert.addButton(withTitle:"Connect Read Only")
        alert.window.initialFirstResponder = database
        alert.beginSheetModal(for:window) { outcome in
            defer {
                password.stringValue = ""
                database.stringValue = ""
                role.stringValue = ""
            }
            guard outcome == .alertSecondButtonReturn, ticket === self.operation else {
                self.complete(ticket,reply,.success(["cancelled":true]))
                return
            }
            let input = LocalPostgres(database:database.stringValue,user:role.stringValue,schema:schema.stringValue,
                                      password:password.stringValue,port:Int(port.stringValue) ?? 0)
            self.submitPostgres(args,input:input,ticket:ticket,reply:reply)
        }
    }

    private func submitPostgres(_ args: Payload, input: LocalPostgres? = nil, ticket: ServicesTicket, reply: @escaping Reply) {
        let existing = postgres
        worker.async {
            do {
                let connection: ServicesPostgres
                let result: Payload
                let cancelled = { ticket.cancelled }
                if let input {
                    connection = try ServicesPostgres(database:input.database,role:input.user,schema:input.schema,
                                                      port:input.port,password:input.password,cancelled:cancelled)
                    result = try connection.catalog(cancelled)
                } else {
                    guard let existing, existing.id == args["id"] as? String else { throw IDEError("Reconnect to local PostgreSQL.") }
                    connection = existing
                    let action = try args.string("action")
                    if action == "pgRefresh" { result = try connection.catalog(cancelled) }
                    else if action == "pgSQL" || action == "pgSQLPlan" {
                        result = try connection.query(args.string("sql"),bindings:ServicesParameters.decode(args),explain:action=="pgSQLPlan",cancelled:cancelled)
                    }
                    else if action == "pgRelations" { result = try connection.relationships(cancelled) }
                    else if action == "pgInspect" { result = try connection.inspect(args.string("table"),cancelled) }
                    else {
                        guard let offset = args["offset"] as? Int else { throw IDEError("Choose a valid page.") }
                        result = try connection.page(table:args.string("table"),column:args["column"] as? String ?? "",
                            value:args["value"] as? String ?? "",exact:args["exact"] as? Bool == true,sort:args["sort"] as? String ?? "",
                            descending:args["descending"] as? Bool == true,offset:offset,explain:action=="pgExplain",cancel:cancelled)
                    }
                }
                DispatchQueue.main.async {
                    guard ticket === self.operation, !ticket.cancelled else { reply(nil, "Operation canceled."); return }
                    self.postgres = connection
                    self.database = nil
                    self.committed = nil
                    self.pending = nil
                    self.complete(ticket,reply,.success(result))
                }
            } catch {
                DispatchQueue.main.async { self.complete(ticket,reply,.failure(error)) }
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
            case "sample", "inspect", "relations", "sql", "migration", "stageMigration", "stage", "commit", "rollback", "discard":
                submit(args, ticket: ticket, reply: reply)
            case "exportCopy":
                guard !testing, committed != nil, pending == nil, try args.string("id") == database?.id,
                      let window, window.attachedSheet == nil else {
                    throw IDEError("Finish staging and commit to a working copy before export.")
                }
                let panel = NSOpenPanel()
                panel.message = "Save the full database, including masked values, as a new .sqlite3 file in this folder."
                panel.prompt = "Export New File"
                panel.canChooseDirectories = true
                panel.canChooseFiles = false
                panel.canCreateDirectories = true
                panel.allowsMultipleSelection = false
                panel.beginSheetModal(for: window) { answer in
                    guard ticket === self.operation, answer == .OK, let directory = panel.url else {
                        self.complete(ticket, reply, .success(["cancelled": true]))
                        return
                    }
                    self.submit(args, file: directory, ticket: ticket, reply: reply)
                }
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
            case "pgOpen", "pgRefresh", "pgRelations", "pgInspect", "pgPage", "pgExplain", "pgSQL", "pgSQLPlan":
                guard !root.isEmpty, trusted else { throw IDEError("Trust the local folder before connecting to PostgreSQL.") }
                var allowed: Set<String> = ["action","session","root","id"]
                if action == "pgSQL" || action == "pgSQLPlan" { allowed.formUnion(["sql","bindings"]) }
                if action == "pgInspect" { allowed.insert("table") }
                if action == "pgPage" || action == "pgExplain" {
                    allowed.formUnion(["table","column","value","exact","sort","descending","offset"])
                }
                guard args.keys.allSatisfy(allowed.contains) else {
                    throw IDEError("Provide connection details in the Mac prompt only.")
                }
                if action == "pgOpen" {
                    guard !testing, let window, window.attachedSheet == nil, pending == nil, committed == nil else {
                        throw IDEError("Finish your current work before connecting to PostgreSQL.")
                    }
                    showPostgres(window,args,ticket:ticket,reply:reply)
                } else { submitPostgres(args,ticket:ticket,reply:reply) }
            case "actuator":
                guard !root.isEmpty, trusted, !testing, let window, window.attachedSheet == nil else {
                    throw IDEError("Trust your project and close any open prompt before reading local Actuator metadata.")
                }
                let inspector = try ServicesActuator(args)
                let input = try inspector.request(args)
                let prompt = NSAlert()
                prompt.messageText = "Inspect local Spring Boot \(inspector.rawValue)?"
                prompt.informativeText = "GET http://127.0.0.1:\(input.port)\(input.path)\n\nOne request, no stored credentials or redirects. Only runtime status and selected metadata are shown in this session."
                prompt.addButton(withTitle:"Cancel")
                prompt.addButton(withTitle:"Inspect Once")
                prompt.beginSheetModal(for:window) { result in
                    guard result == .alertSecondButtonReturn, ticket === self.operation else {
                        self.complete(ticket, reply, .success(["cancelled":true]))
                        return
                    }
                    self.network = ServicesHTTP.send(input,inspector:inspector) { result in
                        DispatchQueue.main.async { self.complete(ticket, reply, result) }
                    }
                }
            case "suite":
                guard !root.isEmpty, trusted else { throw IDEError("Run the application and trust its local project first.") }
                let suite = try ServicesHTTPSuite(args)
                guard !testing, let window, window.attachedSheet == nil else { throw IDEError("Finish the current dialog before sending a collection.") }
                suite.prompt().beginSheetModal(for: window) { result in
                    guard result == .alertSecondButtonReturn, ticket === self.operation else {
                        self.complete(ticket, reply, .success(["cancelled": true])); return
                    }
                    suite.run(active: { self.operation === ticket && !ticket.cancelled }, started: { self.network = $0 }) { payload in
                        self.complete(ticket, reply, .success(payload))
                    }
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

// Optional local PostgreSQL support. libpq is resolved only after a native
// confirmation. Never search the project, PATH or a user-supplied library path.
// Each call to this adapter runs on the single Services worker queue.
private final class ServicesLibPQ {
    typealias Handle = OpaquePointer
    typealias Text = UnsafePointer<CChar>
    typealias Texts = UnsafePointer<Text?>
    typealias Notice = @convention(c) (UnsafeMutableRawPointer?, Text?) -> Void
    private let library: UnsafeMutableRawPointer
    let version: @convention(c) () -> Int32
    let connect: @convention(c) (Texts, Texts, Int32) -> Handle?
    let pollConnect: @convention(c) (Handle) -> Int32
    let notice: @convention(c) (Handle, Notice?, UnsafeMutableRawPointer?) -> Notice?
    let nonblocking: @convention(c) (Handle, Int32) -> Int32
    let socket: @convention(c) (Handle) -> Int32
    let send: @convention(c) (Handle, Text, Int32, UnsafePointer<UInt32>?, Texts, UnsafePointer<Int32>?, UnsafePointer<Int32>?, Int32) -> Int32
    let flush: @convention(c) (Handle) -> Int32
    let consume: @convention(c) (Handle) -> Int32
    let busy: @convention(c) (Handle) -> Int32
    let result: @convention(c) (Handle) -> Handle?
    let status: @convention(c) (Handle) -> Int32
    let field: @convention(c) (Handle, Int32) -> Text?
    let nrows: @convention(c) (Handle) -> Int32
    let ncols: @convention(c) (Handle) -> Int32
    let isNull: @convention(c) (Handle, Int32, Int32) -> Int32
    let length: @convention(c) (Handle, Int32, Int32) -> Int32
    let value: @convention(c) (Handle, Int32, Int32) -> Text?
    let clear: @convention(c) (Handle) -> Void
    let finish: @convention(c) (Handle) -> Void

    init() throws {
        let versions = (14...19).reversed()
        var paths = [String]()
        for prefix in ["/opt/homebrew", "/usr/local"] {
            for formula in ["libpq"] + versions.map({ "postgresql@\($0)" }) {
                let path = "\(prefix)/opt/\(formula)/lib/libpq.5.dylib"
                let resolved = URL(fileURLWithPath: path).resolvingSymlinksInPath().path
                if resolved.hasPrefix("\(prefix)/Cellar/\(formula)/") { paths.append(resolved) }
            }
        }
        paths.append("/Applications/Postgres.app/Contents/Versions/latest/lib/libpq.5.dylib")
        paths += versions.map { "/Library/PostgreSQL/\($0)/lib/libpq.5.dylib" }
        guard let module = paths.lazy.compactMap({ dlopen($0, RTLD_NOW | RTLD_LOCAL | RTLD_FIRST) }).first else {
            throw IDEError("Install Homebrew libpq or PostgreSQL for this Mac, then reconnect.")
        }
        library = module
        var complete = false
        defer { if !complete { dlclose(module) } }
        func symbol<T>(_ name: String) throws -> T {
            guard let pointer = dlsym(module, name) else { throw IDEError("Install a current libpq client and retry.") }
            return unsafeBitCast(pointer, to: T.self)
        }
        version = try symbol("PQlibVersion")
        connect = try symbol("PQconnectStartParams")
        pollConnect = try symbol("PQconnectPoll")
        notice = try symbol("PQsetNoticeProcessor")
        nonblocking = try symbol("PQsetnonblocking")
        socket = try symbol("PQsocket")
        send = try symbol("PQsendQueryParams")
        flush = try symbol("PQflush")
        consume = try symbol("PQconsumeInput")
        busy = try symbol("PQisBusy")
        result = try symbol("PQgetResult")
        status = try symbol("PQresultStatus")
        field = try symbol("PQresultErrorField")
        nrows = try symbol("PQntuples")
        ncols = try symbol("PQnfields")
        isNull = try symbol("PQgetisnull")
        length = try symbol("PQgetlength")
        value = try symbol("PQgetvalue")
        clear = try symbol("PQclear")
        finish = try symbol("PQfinish")
        complete = true
    }
    deinit { dlclose(library) }

    static func withStrings<T>(_ strings: [String], _ body: (Texts) throws -> T) throws -> T {
        var values = [UnsafeMutablePointer<CChar>]()
        defer {
            for ptr in values {
                _ = memset_s(ptr, strlen(ptr), 0, strlen(ptr))
                free(ptr)
            }
        }
        for string in strings {
            guard !string.utf8.contains(0), let ptr = strdup(string) else { throw IDEError("Invalid PostgreSQL parameter.") }
            values.append(ptr)
        }
        let array: [Text?] = values.map { Text($0) } + [nil]
        return try array.withUnsafeBufferPointer { try body($0.baseAddress!) }
    }
}

/// A single read-only connection. Catalog and row queries are generated here.
/// Raw user SQL never reaches libpq. Connection settings come from a native prompt.
final class ServicesPostgres: @unchecked Sendable {
    let id = UUID().uuidString
    private let pg: ServicesLibPQ
    var clientVersion: Int32 { pg.version() }
    private var handle: OpaquePointer?
    private let schema: String
    private var tables = [String:String]()
    private var cancelled: () -> Bool = { false }
    private var deadline: UInt64 = 0
    private let disconnected = IDEError("PostgreSQL disconnected. Reconnect to the local database.")
    private let timedOut = IDEError("PostgreSQL timed out. Reconnect and narrow the query.")
    private let changed = IDEError("The table definition changed. Reconnect to refresh the schema.")
    private typealias Cells = [[String?]]

    init(database: String, role: String, schema: String, port: Int, password: String, cancelled: @escaping () -> Bool) throws {
        guard (1024...65535).contains(port), [database, role, schema].allSatisfy({ value in
            (1...63).contains(value.utf8.count) && value.range(of: #"^[A-Za-z_][A-Za-z0-9_$-]*$"#, options: .regularExpression) != nil &&
            !value.contains(where: { $0.isNewline })
        }), !schema.lowercased().hasPrefix("pg_"), schema != "information_schema",
           password.utf8.count <= 1024, !password.utf8.contains(0) else {
            throw IDEError("Enter a local port from 1024 to 65535 and simple database, schema and role names.")
        }
        // libpq will otherwise pull defaults from service files, credentials or
        // authentication options inherited from the application environment.
        guard !ProcessInfo.processInfo.environment.keys.contains(where: { $0.hasPrefix("PG") && $0 != "PGDATA" }) else {
            throw IDEError("Launch Impulse without PostgreSQL environment overrides and try again.")
        }
        if cancelled() { throw IDEError("Operation canceled.") }
        self.schema = schema
        pg = try ServicesLibPQ()
        guard pg.version() >= 140000 else { throw IDEError("PostgreSQL requires libpq 14 or newer.") }
        guard password.isEmpty || pg.version() >= 160000 else {
            throw IDEError("Install libpq 16 or newer to require SCRAM password authentication.")
        }
        var options = [
            ("host", "127.0.0.1"), ("hostaddr", "127.0.0.1"), ("port", String(port)),
            ("dbname", database), ("user", role), ("application_name", "Impulse database explorer"),
            ("connect_timeout", "3"), ("passfile", "/dev/null/no-password"), ("client_encoding", "UTF8"),
            ("sslmode", "disable"), ("gssencmode", "disable"),
            ("options", "-c default_transaction_read_only=on -c search_path=pg_catalog -c statement_timeout=2000 -c lock_timeout=500 -c idle_in_transaction_session_timeout=5000 -c row_security=off -c TimeZone=UTC")
        ]
        if pg.version() >= 160000 { options.append(("require_auth", password.isEmpty ? "none" : "scram-sha-256")) }
        if !password.isEmpty { options.append(("password", password)) }
        let client = pg
        let created = try ServicesLibPQ.withStrings(options.map { $0.0 }) { keys in
            try ServicesLibPQ.withStrings(options.map { $0.1 }) { values in client.connect(keys, values, 0) }
        }
        guard let created else { throw disconnected }
        handle = created
        _ = pg.notice(created, { _, _ in }, nil)
        do {
            try bounded(cancelled) {
                let denied = IDEError("Could not connect. Check the local server, database, role and authentication method.")
                while true {
                    try check()
                    switch pg.pollConnect(created) {
                    case 1: try ready(created, Int16(POLLIN))
                    case 2: try ready(created, Int16(POLLOUT))
                    case 3:
                        guard pg.nonblocking(created, 1) == 0 else { throw denied }
                        return
                    default: throw denied
                    }
                }
            }
        } catch {
            close()
            throw error
        }
    }

    deinit { close() }
    private func close() {
        if let handle { pg.finish(handle); self.handle = nil }
    }
    private func bounded<T>(_ cancel: @escaping () -> Bool, _ body: () throws -> T) throws -> T {
        cancelled = cancel
        deadline = DispatchTime.now().uptimeNanoseconds + 3_500_000_000
        defer { cancelled = { false } }
        return try body()
    }
    private func check() throws {
        if cancelled() { throw IDEError("PostgreSQL canceled. Reconnect to continue.") }
        if DispatchTime.now().uptimeNanoseconds > deadline { throw timedOut }
    }
    private func ready(_ connection: OpaquePointer, _ events: Int16) throws {
        let socket = pg.socket(connection)
        guard socket >= 0 else { throw disconnected }
        var poller = pollfd(fd: socket, events: events, revents: 0)
        while true {
            try check()
            let status = Darwin.poll(&poller, 1, 40)
            if status > 0 { return }
            if status < 0 && errno != EINTR { throw disconnected }
        }
    }
    private func safeError(_ response: OpaquePointer) -> IDEError {
        // Never forward libpq's server text. It may contain role names, filter
        // parameters, customer data or a credential challenge.
        let state = pg.field(response, 67).map { String(cString: $0) } ?? ""
        switch state {
        case "42501": return IDEError("The role does not have permission to read this table.")
        case "57014": return IDEError("PostgreSQL stopped the slow query. Narrow the filter and try again.")
        case "55P03": return IDEError("The table is locked. Retry when the current transaction finishes.")
        case "42P01", "42703": return changed
        case "42803": return IDEError("Include every plain result column in GROUP BY or choose an aggregate.")
        case "42P10": return IDEError("For SELECT DISTINCT, choose a result column in ORDER BY.")
        case "42883", "42804": return IDEError("Check the types on both sides of each comparison, join and aggregate.")
        case "22P02", "22003", "22007", "22008": return IDEError("Check that the value matches the column type and range.")
        default: return IDEError("PostgreSQL rejected the read. Check the table definition and role permissions.")
        }
    }
    private func execute(_ sql: String, _ parameters: [String] = [], command: Bool = false) throws -> Cells {
        guard let handle else { throw disconnected }
        try check()
        let sent = try ServicesLibPQ.withStrings(parameters) { arguments in
            sql.withCString { pg.send(handle, $0, Int32(parameters.count), nil, arguments, nil, nil, 0) }
        }
        guard sent == 1 else { close(); throw disconnected }
        var drained = false
        defer { if !drained { close() } }
        while true {
            try check()
            let pending = pg.flush(handle)
            if pending == 0 { break }
            if pending < 0 { throw disconnected }
            try ready(handle, Int16(POLLOUT | POLLIN))
            if pg.consume(handle) == 0 { throw disconnected }
        }
        var rows = Cells()
        var failure: IDEError?
        var bytes = 0
        while true {
            try check()
            while pg.busy(handle) == 1 {
                try ready(handle, Int16(POLLIN))
                if pg.consume(handle) == 0 { throw disconnected }
            }
            guard let result = pg.result(handle) else { break }
            defer { pg.clear(result) }
            guard pg.status(result) == (command ? 1 : 2) else {
                failure = safeError(result)
                continue
            }
            let columns = pg.ncols(result), count = pg.nrows(result)
            guard columns <= 128, count <= 1025 else { throw IDEError("Choose a smaller schema or table.") }
            for row in 0..<count {
                var cells = [String?]()
                for column in 0..<columns {
                    if pg.isNull(result, row, column) != 0 { cells.append(nil); continue }
                    bytes += Int(pg.length(result, row, column))
                    guard bytes <= 6 * 1024 * 1024, let pointer = pg.value(result, row, column) else {
                        throw IDEError("The local result was too large. Choose a narrower table.")
                    }
                    cells.append(String(cString: pointer))
                }
                rows.append(cells)
            }
        }
        drained = true
        if let failure { throw failure }
        return rows
    }


    private static let regularTables = """
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relkind='r' AND c.relpersistence IN ('p','u') AND NOT c.relrowsecurity
          AND pg_catalog.has_table_privilege(c.oid,'SELECT') AND pg_catalog.has_schema_privilege(n.oid,'USAGE')
        """
    private static func safeName(_ name: String) -> Bool {
        !name.isEmpty && name.utf8.count <= 63 && !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
            && !ServicesPrivacy.containsSecret(name)
    }
    private static func quote(_ name: String) -> String { "\"" + name.replacingOccurrences(of: "\"", with: "\"\"") + "\"" }
    private func qualified(_ name: String) -> String { Self.quote(schema) + "." + Self.quote(name) }
    func catalog(_ cancel: @escaping () -> Bool) throws -> Payload {
        try bounded(cancel) {
            let check = try execute("""
                SELECT current_setting('transaction_read_only'), current_setting('search_path'),
                  current_setting('server_version_num'), r.rolsuper, r.rolreplication
                FROM pg_catalog.pg_roles r WHERE r.rolname=current_user
                """)
            guard let row = check.first, row.count == 5, row[0] == "on", row[1] == "pg_catalog",
                  let version = Int(row[2] ?? ""), version >= 140000 else {
                throw IDEError("Use a PostgreSQL 14+ server that permits a restricted read-only session.")
            }
            guard row[3] == "f", row[4] == "f" else {
                throw IDEError("Choose a dedicated read-only role without superuser or replication privileges.")
            }
            let rows = try execute("SELECT c.relname, c.oid::text " + Self.regularTables + " ORDER BY c.relname LIMIT 1025", [schema])
            tables.removeAll()
            var items = [Payload]()
            for row in rows.prefix(1024) {
                guard row.count == 2, let name = row[0], Self.safeName(name), let oid = row[1] else { continue }
                tables[name] = oid
                items.append(["name":name, "type":"table"])
            }
            let release = "\(version / 10000).\(version % 10000)"
            return ["name":"Local PostgreSQL", "engine":"postgres", "id":id, "version":release,
                    "tables":items, "partial":rows.count != items.count]
        }
    }
    private func access<T>(_ table: String, _ operation: (String) throws -> T) throws -> T {
        try access([table]) { identities in
            guard let oid = identities[table] else { throw changed }
            return try operation(oid)
        }
    }
    private func access<T>(_ names: [String], _ operation: ([String:String]) throws -> T) throws -> T {
        var identities = [String:String]()
        for name in names {
            guard let index = tables.index(forKey:name), tables[index].key.utf8.elementsEqual(name.utf8) else {
                throw IDEError("Choose a readable table in the connected schema. Refresh schema if the table is new.")
            }
            identities[name] = tables[index].value
        }
        _ = try execute("BEGIN READ ONLY", command:true)
        do {
            // Hold each relation identity stable between metadata and data reads.
            for table in identities.keys.sorted() {
                _ = try execute("LOCK TABLE ONLY " + qualified(table) + " IN ACCESS SHARE MODE", command:true)
                let identity = try execute("SELECT c.oid::text " + Self.regularTables + " AND c.relname=$2", [schema,table])
                guard identity == [[identities[table]]] else { throw changed }
            }
            let result = try operation(identities)
            _ = try execute("COMMIT", command:true)
            return result
        } catch {
            if handle != nil {
                do { _ = try execute("ROLLBACK", command:true) }
                catch { close() }
            }
            throw error
        }
    }
    fileprivate struct Column {
        let name: String
        let type: String
        let oid: Int
        let required: Bool
        let generated: Bool
        let primary: Bool
        var sensitive: Bool { ServicesPrivacy.sensitive(name) }
        var binary: Bool { oid == 17 }
        // Use PostgreSQL built-in scalar types only. Do not invoke a user type's
        // output function, operator, extension or cast while previewing a table.
        var readable: Bool {
            [16,17,20,21,23,25,26,114,700,701,1042,1043,1082,1083,1114,1184,1186,1266,1700,2950,3802].contains(oid)
        }
        var canFilter: Bool { !sensitive && readable && !binary }
        var canSort: Bool { canFilter && oid != 114 }
        var description: Payload {
            ["name":name,"type":type,"required":required,"generated":generated,"primary":primary,
             "sensitive":sensitive,"unsupported":!readable,"canFilter":canFilter,"canSort":canSort]
        }
    }
    private func columns(_ oid: String) throws -> [Column] {
        let rows = try execute("""
            SELECT a.attname, t.typname, a.atttypid::text, a.attnotnull, a.attgenerated<>'',
              EXISTS(SELECT 1 FROM pg_catalog.pg_constraint pk
              WHERE pk.conrelid=a.attrelid AND pk.contype='p' AND a.attnum=ANY(pk.conkey))
            FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
            WHERE a.attrelid=$1::oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum LIMIT 129
            """, [oid])
        guard (1...128).contains(rows.count) else { throw IDEError("Choose a table with 1 to 128 columns.") }
        return try rows.map { row in
            guard row.count == 6, let name = row[0], Self.safeName(name), let type = row[1], Self.safeName(type),
                  let typeId = Int(row[2] ?? "") else { throw IDEError("This table has an unsupported column definition.") }
            return Column(name:name,type:type,oid:typeId,required:row[3]=="t",generated:row[4]=="t",primary:row[5]=="t")
        }
    }
    // Reapply the catalog visibility rules on each end of every key. This
    // operation reads only pg_catalog, never the referenced application rows.
    func relationships(_ cancel: @escaping () -> Bool) throws -> Payload {
        try bounded(cancel) {
            let rows = try execute("WITH visible AS (SELECT c.oid, c.relname " + Self.regularTables + ") " + """
                SELECT a.relname,a.oid::text,b.relname,b.oid::text,fk.oid::text,l.attname,r.attname,
                       fk.confupdtype,fk.confdeltype
                FROM pg_catalog.pg_constraint fk
                JOIN visible a ON a.oid=fk.conrelid JOIN visible b ON b.oid=fk.confrelid
                CROSS JOIN LATERAL pg_catalog.generate_subscripts(fk.conkey,1) g(i)
                JOIN pg_catalog.pg_attribute l ON l.attrelid=a.oid AND l.attnum=fk.conkey[g.i]
                JOIN pg_catalog.pg_attribute r ON r.attrelid=b.oid AND r.attnum=fk.confkey[g.i]
                WHERE fk.contype='f'
                ORDER BY a.relname, fk.oid, g.i LIMIT 1025
                """, [schema])
            let actions = ["a":"NO ACTION","r":"RESTRICT","c":"CASCADE","n":"SET NULL","d":"SET DEFAULT"]
            // Omit whole foreign keys when a column cannot be represented safely.
            var ignore = Set<String>()
            if rows.count > 1024, let last = rows.last, last.count == 9, let fk = last[4] { ignore.insert(fk) }
            var links = [Payload]()
            for row in rows {
                guard row.count == 9, let fk = row[4] else { continue }
                guard let source = row[0], let sourceId = row[1], tables[source] == sourceId,
                      let target = row[2], let targetId = row[3], tables[target] == targetId,
                      let a = row[5], let b = row[6], Self.safeName(a), Self.safeName(b) else {
                    ignore.insert(fk)
                    continue
                }
                links.append(["from":source,"table":target,"id":fk,"column":a,"target":b,
                              "update":actions[row[7] ?? ""] ?? "", "delete":actions[row[8] ?? ""] ?? ""])
            }
            return ["links":links.filter { !ignore.contains($0["id"] as? String ?? "") }, "partial":!ignore.isEmpty]
        }
    }

    func inspect(_ table: String, _ cancel: @escaping () -> Bool) throws -> Payload {
        try bounded(cancel) {
            try access(table) { oid in
                let fields = try columns(oid)
                let indexRows = try execute("""
                    SELECT ic.relname, i.indisprimary, i.indisunique, i.indpred IS NOT NULL,
                      (SELECT pg_catalog.json_agg(pg_catalog.json_build_object('name',COALESCE(a.attname::text,''),
                               'expression',i.indkey[g.k]=0,'descending',(i.indoption[g.k] & 1)=1) ORDER BY g.k)
                       FROM pg_catalog.generate_series(0,i.indnkeyatts-1) AS g(k)
                       LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[g.k])
                    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid=i.indexrelid
                    WHERE i.indrelid=$1::oid ORDER BY ic.relname LIMIT 128
                    """, [oid])
                let indexes: [Payload] = indexRows.compactMap { row in
                    guard row.count == 5, let name = row[0], Self.safeName(name), let json = row[4],
                          let terms = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [Payload] else { return nil }
                    return ["name":name, "origin":row[1]=="t" ? "primary" : "index", "unique":row[2]=="t",
                            "partial":row[3]=="t","fields":terms]
                }
                let foreign = try execute("""
                    SELECT c.relname, local_col.attname, remote_col.attname,
                           pg_catalog.array_length(fk.conkey,1)=1, fk.confupdtype, fk.confdeltype
                    FROM pg_catalog.pg_constraint fk
                    JOIN pg_catalog.pg_class c ON c.oid=fk.confrelid
                    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
                    CROSS JOIN LATERAL pg_catalog.generate_subscripts(fk.conkey,1) g(i)
                    JOIN pg_catalog.pg_attribute local_col
                      ON local_col.attrelid=fk.conrelid AND local_col.attnum=fk.conkey[g.i]
                    JOIN pg_catalog.pg_attribute remote_col
                      ON remote_col.attrelid=c.oid AND remote_col.attnum=fk.confkey[g.i]
                    WHERE fk.contype='f' AND fk.conrelid=$1::oid AND n.nspname=$2
                    ORDER BY c.relname,fk.oid,g.i LIMIT 128
                    """, [oid,schema])
                let actions = ["a":"NO ACTION","r":"RESTRICT","c":"CASCADE","n":"SET NULL","d":"SET DEFAULT"]
                let keys: [Payload] = foreign.compactMap { row in
                    guard row.count == 6, let name = row[0], tables[name] != nil,
                          let column = row[1], let target = row[2], Self.safeName(column), Self.safeName(target) else { return nil }
                    return ["table":name,"column":column,"target":target,"single":row[3]=="t",
                            "update":actions[row[4] ?? ""] ?? "", "delete":actions[row[5] ?? ""] ?? ""]
                }
                return ["columns":fields.map(\.description),"indexes":indexes,"foreignKeys":keys]
            }
        }
    }
    func page(table: String, column: String, value: String, exact: Bool = false, sort: String, descending: Bool, offset: Int,
              explain: Bool, cancel: @escaping () -> Bool) throws -> Payload {
        let start = DispatchTime.now().uptimeNanoseconds
        guard (0...1_000_000).contains(offset), value.utf8.count<=1024, !value.utf8.contains(0) else {
            throw IDEError("Use a shorter filter or a smaller page offset.")
        }
        return try bounded(cancel) {
            try access(table) { oid in
                let fields = try columns(oid)
                let limit = max(128, min(4096, 600_000 / (101 * fields.count)))
                var mask = false
                var clipped = false
                let projections = fields.map { field -> String in
                    let name = Self.quote(field.name)
                    if field.sensitive { mask = true; return "NULL::text" }
                    if !field.readable { return "NULL::text" }
                    if field.binary { return "pg_catalog.octet_length(\(name))::text" }
                    return "pg_catalog.left((\(name))::text,\(limit+1))"
                }
                var parameters = [String]()
                var sql = "SELECT " + projections.joined(separator:",") + " FROM ONLY " + qualified(table)
                if !value.isEmpty {
                    guard let selected = fields.first(where: { $0.name == column }), selected.canFilter else {
                        throw IDEError("Select a visible scalar column to filter.")
                    }
                    parameters.append(value)
                    if exact {
                        sql += " WHERE (\(Self.quote(column)))::text COLLATE \"C\"=$1::text COLLATE \"C\""
                    } else {
                        sql += " WHERE pg_catalog.strpos(pg_catalog.lower((\(Self.quote(column)))::text COLLATE \"C\"),pg_catalog.lower($1::text COLLATE \"C\"))>0"
                    }
                }
                if !sort.isEmpty {
                    guard let selected = fields.first(where: { $0.name == sort }), selected.canSort else {
                        throw IDEError("Choose a sortable scalar column.")
                    }
                    sql += " ORDER BY " + Self.quote(sort) + (descending ? " DESC" : " ASC") + ",ctid"
                } else { sql += " ORDER BY ctid" }
                parameters.append(String(offset))
                sql += " LIMIT 101 OFFSET $\(parameters.count)::int"
                if explain { return try selectPlan(sql,parameters,visibleTables:[table]) }
                let result = try execute(sql,parameters)
                var data = [[Any]]()
                for row in result {
                    guard row.count == fields.count else { throw changed }
                    let shown: [Any] = zip(row,fields).map { item,field -> Any in
                        if field.sensitive { return ServicesPrivacy.mask }
                        if !field.readable { return "Unsupported · " + field.type }
                        guard let item else { return NSNull() }
                        if field.binary { return "BLOB · " + item + " bytes" }
                        if ServicesPrivacy.containsSecret(item) { mask = true; return ServicesPrivacy.mask }
                        if item.unicodeScalars.count>limit { clipped = true; return String(item.unicodeScalars.prefix(limit)) + "…" }
                        return item
                    }
                    data.append(shown)
                }
                return ["columns":fields.map(\.name),"rows":data,"truncated":false,"masked":mask,"clipped":clipped,
                        "ms":Double(DispatchTime.now().uptimeNanoseconds - start)/1_000_000]
            }
        }
    }
}


/// Small, intentionally closed SQL grammar. The bridge never passes SQL text
/// to libpq. Only catalog-resolved identifiers and bound values cross over.
private final class ServicesSelect {
    enum Kind { case word, name, literal, number, parameter, symbol, end }
    private var parameters = [String:ServicesParameters.Value]()
    private var usedParameters = Set<String>()
    struct Token {
        let kind: Kind
        let text: String
        let line: Int
        let column: Int
    }
    struct Reference { let table: String?, name: String? } // nil name means *
    struct Field { let ref: Reference, aggregate: String?, alias: String? }
    struct Table { let name: String, alias: String }
    struct Join { let left: Bool, pairs: [(Reference,Reference)] }
    struct Sort { let ref: Reference, descending: Bool, nulls: String }
    enum Filter {
        case logic(String)
        case test(Reference, String, [String])
    }

    private var tokens = [Token]()
    private var index = 0
    private var token: Token { tokens[index] }
    private var ambiguousKeywords: Set<String> = [
        "from","as","where","inner","left","join","on","order","group","by","limit","offset","having",
        "right","full","cross","natural","into","union","except","intersect","for","returning","fetch",
        "window","using","outer","and","or","when","then","else","null","not","is","in","with","end"
    ]
    private(set) var tables = [Table]()
    private(set) var joins = [Join]()
    private(set) var fields = [Field]()
    private(set) var filters = [Filter]()
    private(set) var groups = [Reference]()
    private(set) var sorts = [Sort]()
    private(set) var distinct = false
    private(set) var limit = 301
    private(set) var offset = 0

    private func tokenize(_ sql: String) throws {
        guard (1...16_384).contains(sql.utf8.count) else { throw IDEError("Use a SELECT of up to 16 KiB.") }
        let source = Array(sql.utf8)
        var i = 0, line = 1, lineStart = 0
        func next(_ steps: Int = 0) -> UInt8 { i+steps < source.count ? source[i+steps] : 0 }
        func digit(_ n: UInt8) -> Bool { n >= 48 && n <= 57 }
        func alpha(_ n: UInt8) -> Bool { (n >= 65 && n <= 90) || (n >= 97 && n <= 122) || n == 95 }
        func advance() {
            if next() == 10 { line += 1; lineStart = i+1 }
            i += 1
        }
        while i < source.count {
            let start = i, first = next(), row = line, col = i-lineStart+1
            func invalid(_ message: String) -> IDEError { IDEError("Line \(row), column \(col) · " + message) }
            func add(_ kind: Kind, _ value: String) { tokens.append(Token(kind:kind,text:value,line:row,column:col)) }
            if [9,10,13,32].contains(first) { advance(); continue }
            if first==45 && next(1)==45 {
                while i < source.count && next() != 10 { advance() }
                continue
            }
            if first==47 && next(1)==42 {
                i+=2
                while i < source.count && !(next()==42 && next(1)==47) {
                    guard !(next()==47 && next(1)==42) else { throw invalid("Use a single level of block comments.") }
                    advance()
                }
                guard i < source.count else { throw invalid("Close the comment with */.") }
                i+=2
                continue
            }
            guard tokens.count < 512 else { throw invalid("Shorten this SELECT to 512 tokens or fewer.") }
            if first==34 || first==39 {
                i+=1
                var bytes = [UInt8]()
                while true {
                    guard next()>=32 else { throw invalid("Close the quoted value on this line.") }
                    if next()==first {
                        i+=1
                        if next() != first { break }
                    }
                    bytes.append(next())
                    i+=1
                }
                if first==34 && !(1...63).contains(bytes.count) { throw invalid("Use identifiers of 1–63 bytes.") }
                guard bytes.count<=1024 else { throw invalid("Shorten the literal to 1,024 bytes.") }
                add(first==34 ? .name : .literal, String(decoding:bytes,as:UTF8.self))
            } else if first == 58 && alpha(next(1)) {
                i+=1
                repeat { i+=1 } while alpha(next()) || digit(next())
                guard i-start<=49 else { throw invalid("Use SQL parameter names up to 48 characters.") }
                add(.parameter, String(decoding:source[(start+1)..<i],as:UTF8.self))
            } else if alpha(first) {
                repeat { i+=1 } while alpha(next()) || digit(next()) || next()==36
                guard i-start<=63 else { throw invalid("Use identifiers of 1–63 bytes.") }
                add(.word, String(decoding:source[start..<i],as:UTF8.self).lowercased())
            } else if digit(first) || first==45 && digit(next(1)) {
                if first==45 { i+=1 }
                repeat { i+=1 } while digit(next())
                if next()==46 && digit(next(1)) {
                    i+=1
                    repeat { i+=1 } while digit(next())
                }
                if next()==69 || next()==101 {
                    i+=1
                    if next()==45 || next()==43 { i+=1 }
                    guard digit(next()) else { throw invalid("Finish the exponent with a number.") }
                    repeat { i+=1 } while digit(next())
                }
                guard i-start<=96 else { throw invalid("Shorten the numeric literal.") }
                add(.number, String(decoding:source[start..<i],as:UTF8.self))
            } else {
                guard [33,40,41,42,44,46,59,60,61,62].contains(first) else {
                    throw invalid("Use a column, a supported aggregate or a quoted literal.")
                }
                i+=1
                if [33,60,62].contains(first) && next()==61 || first==60 && next()==62 { i+=1 }
                add(.symbol,String(decoding:source[start..<i],as:UTF8.self))
            }
        }
        tokens.append(Token(kind:.end,text:"",line:line,column:i-lineStart+1))
    }

    private func failure(_ message: String) -> IDEError {
        IDEError("Line \(token.line), column \(token.column) · " + message)
    }
    private func isToken(_ word: String) -> Bool { (token.kind == .symbol || token.kind == .word) && token.text == word }
    private func take(_ word: String) -> Bool {
        guard isToken(word) else { return false }
        index+=1
        return true
    }
    private func require(_ word: String) throws {
        guard take(word) else { throw failure("Expected \(word.uppercased()) here.") }
    }
    private var canName: Bool { token.kind == .name || token.kind == .word && !ambiguousKeywords.contains(token.text) }
    private func name() throws -> String {
        guard canName else { throw failure("Enter a name. Use double quotes for reserved words and mixed case.") }
        guard !ServicesPrivacy.containsSecret(token.text) else { throw failure("Keep credentials out of SQL.") }
        defer { index+=1 }
        return token.text
    }
    private func alias() throws -> String? {
        if take("as") || canName { return try name() }
        return nil
    }
    private func reference(star: Bool = false) throws -> Reference {
        if star && take("*") { return Reference(table:nil,name:nil) }
        let first = try name()
        if !take(".") { return Reference(table:nil,name:first) }
        return try Reference(table:first,name:star && take("*") ? nil : name())
    }
    private func projection() throws {
        var aggregate: String?
        if token.kind == .word && tokens[index+1].kind == .symbol && tokens[index+1].text == "(" {
            guard ["min","max","count","sum","avg"].contains(token.text) else {
                throw failure("Choose COUNT, MIN, MAX, SUM or AVG.")
            }
            aggregate = token.text
            index+=2
        }
        let ref = try reference(star:aggregate==nil || aggregate=="count")
        if aggregate != nil {
            if ref.table != nil && ref.name == nil { throw failure("Choose COUNT(*) or COUNT(column).") }
            try require(")")
        }
        let label = try alias()
        if label != nil && aggregate==nil && ref.name==nil { throw failure("Give an alias to one column at a time.") }
        fields.append(Field(ref:ref,aggregate:aggregate,alias:label))
    }
    private func relation(_ schema: String) throws {
        var current = try name()
        if take(".") {
            guard current.utf8.elementsEqual(schema.utf8) else { throw failure("Use the schema you selected when connecting.") }
            current = try name()
        }
        let label = try alias() ?? current
        guard !tables.contains(where:{ $0.alias==label }) else { throw failure("Choose a unique alias for each table.") }
        tables.append(Table(name:current,alias:label))
    }
    private func literal() throws -> String {
        if token.kind == .parameter {
            guard let value = parameters[token.text] else { throw failure("Enter a value for this :name.") }
            usedParameters.insert(token.text)
            index+=1
            return value.text
        }
        guard [.literal,.number].contains(token.kind) || isToken("true") || isToken("false") else {
            throw failure("Compare a column to a value. Use single quotes around text and IS NULL to test for null.")
        }
        guard !ServicesPrivacy.containsSecret(token.text) else { throw failure("Keep credentials out of SQL.") }
        defer { index+=1 }
        return token.text
    }
    private func predicate(_ depth: Int) throws {
        guard depth<=6 else { throw failure("Use at most six levels of parentheses in WHERE.") }
        repeat {
            if take("(") {
                filters.append(.logic("("))
                try predicate(depth+1)
                try require(")")
                filters.append(.logic(")"))
            } else {
                let ref = try reference()
                if take("is") {
                    let negate = take("not")
                    try require("null")
                    filters.append(.test(ref,negate ? "IS NOT NULL" : "IS NULL",[]))
                } else if take("between") {
                    let low = try literal()
                    try require("and")
                    filters.append(.test(ref,"BETWEEN",[low,try literal()]))
                } else if take("in") {
                    try require("(")
                    var values = [String]()
                    repeat {
                        guard values.count<32 else { throw failure("Use at most 32 values inside IN.") }
                        values.append(try literal())
                    } while take(",")
                    try require(")")
                    filters.append(.test(ref,"IN",values))
                } else {
                    guard let op = ["=","!=","<>","<",">","<=",">=","like","ilike"].first(where:take) else {
                        throw failure("Choose a comparison, IN, BETWEEN, LIKE, ILIKE or IS NULL.")
                    }
                    filters.append(.test(ref,op.uppercased(),[try literal()]))
                }
            }
            if take("and") { filters.append(.logic("AND")) }
            else if take("or") { filters.append(.logic("OR")) }
            else { return }
        } while true
    }
    private func quantity() throws -> Int {
        guard token.kind == .number, let amount = Int(token.text), (0...1_000_000).contains(amount) else {
            throw failure("Use a whole number from 0 through 1,000,000.")
        }
        index+=1
        return amount
    }
    init(_ sql: String, schema: String, bindings: [Payload]) throws {
        parameters = try ServicesParameters(bindings).values
        try tokenize(sql)
        guard take("select") else { throw failure("Start with SELECT. PostgreSQL connections are read-only.") }
        distinct = take("distinct")
        repeat { try projection() } while take(",")
        try require("from")
        try relation(schema)
        while isToken("join") || isToken("inner") || isToken("left") {
            guard joins.count<2 else { throw failure("Use at most two joins.") }
            let left = take("left")
            if left { _ = take("outer") } else { _ = take("inner") }
            try require("join")
            try relation(schema)
            try require("on")
            var pairs = [(Reference,Reference)]()
            repeat {
                guard pairs.count < 8 else { throw failure("Each join supports up to eight key columns.") }
                let lhs = try reference()
                try require("=")
                pairs.append((lhs,try reference()))
            } while take("and")
            joins.append(Join(left:left,pairs:pairs))
        }
        if take("where") { try predicate(0) }
        if take("group") {
            try require("by")
            repeat { groups.append(try reference()) } while take(",")
        }
        if take("order") {
            try require("by")
            repeat {
                let ref = try reference()
                let descending = take("desc")
                if !descending { _ = take("asc") }
                var nulls = ""
                if take("nulls") {
                    if take("first") { nulls = " NULLS FIRST" }
                    else { try require("last"); nulls = " NULLS LAST" }
                }
                sorts.append(Sort(ref:ref,descending:descending,nulls:nulls))
            } while take(",")
        }
        if take("limit") { limit = min(301,try quantity()) }
        if take("offset") { offset = try quantity() }
        _ = take(";")
        guard parameters.count == usedParameters.count else { throw failure("Use every :name as a value in WHERE.") }
        guard token.kind == .end else {
            throw failure("Use one SELECT with optional JOIN, WHERE, GROUP BY, ORDER BY, LIMIT and OFFSET.")
        }
    }
}

private extension ServicesPostgres {
    struct Binding {
        let table: Int
        let column: Column
        var sql: String { "t\(table)." + ServicesPostgres.quote(column.name) }
    }

    struct Output {
        let label: String
        let sql: String
        let source: Binding?
        let aggregate: Bool
        let hidden: Bool
        var unsupported: Bool { source?.column.readable == false }
        var binary: Bool { source?.column.binary == true && !aggregate }
        var sortable: Bool { !hidden && (aggregate || source?.column.canSort == true) }
    }

    func selectPlan(_ sql: String, _ parameters: [String], visibleTables: [String]) throws -> Payload {
        // EXPLAIN without ANALYZE. The complete plan can contain predicates,
        // identifiers and literals. Send the document only the safe summary.
        let rows = try execute("EXPLAIN (FORMAT JSON) " + sql, parameters)
        guard let source = rows.first?.first ?? nil,
              let plans = try? JSONSerialization.jsonObject(with: Data(source.utf8)) as? [Payload],
              let root = plans.first?["Plan"] as? Payload else { throw IDEError("PostgreSQL did not return a usable execution plan.") }
        var steps = [Payload](), partial = false
        func visit(_ node: Payload, _ depth: Int) {
            guard depth < 24, steps.count<64, let type = node["Node Type"] as? String, Self.safeName(type) else {
                partial = true
                return
            }
            var step: Payload = ["type":type, "depth":depth, "rows":node["Plan Rows"] as? Int ?? 0,
                                "cost":node["Total Cost"] as? Double ?? 0, "startup":node["Startup Cost"] as? Double ?? 0,
                                "width":node["Plan Width"] as? Int ?? 0, "parallel":node["Parallel Aware"] as? Bool ?? false]
            if let name = node["Relation Name"] as? String, !ServicesPrivacy.sensitive(name),
               visibleTables.contains(where: { $0.utf8.elementsEqual(name.utf8) }) { step["table"] = name }
            steps.append(step)
            for child in node["Plans"] as? [Payload] ?? [] { visit(child, depth+1) }
        }
        visit(root,0)
        return ["plan":steps, "partial":partial]
    }

    func select(_ query: ServicesSelect, columns: [[Column]], explain: Bool, start: UInt64) throws -> Payload {
        let bindings = columns.enumerated().flatMap { i, fields in fields.map { Binding(table:i,column:$0) } }
        func matching(_ ref: ServicesSelect.Reference) throws -> [Binding] {
            let matches = bindings.filter { binding in
                let table = query.tables[binding.table]
                if let alias = ref.table, !alias.utf8.elementsEqual(table.alias.utf8) { return false }
                if let name = ref.name, !name.utf8.elementsEqual(binding.column.name.utf8) { return false }
                return true
            }
            guard !matches.isEmpty else { throw IDEError("No matching column or table alias. Double-quote mixed-case names and check Structure.") }
            guard ref.name == nil || matches.count == 1 else { throw IDEError("Several tables have that column. Add the table alias before it.") }
            return matches
        }
        func resolve(_ ref: ServicesSelect.Reference) throws -> Binding {
            let match = try matching(ref)[0]
            guard match.column.canSort else { throw IDEError("Use a visible, comparable column in a filter, join or sort.") }
            return match
        }
        var outputs = [Output]()
        var labels = Set<String>()
        func add(_ field: ServicesSelect.Field, binding: Binding?) throws {
            guard outputs.count<128 else { throw IDEError("Select up to 128 columns.") }
            var sql = binding?.sql ?? "*"
            let hidden = binding?.column.sensitive == true || ServicesPrivacy.sensitive(field.alias ?? "")
            if let op = field.aggregate {
                guard !hidden, binding?.column.canSort != false else { throw IDEError("Use a visible, comparable column for the aggregate.") }
                if let oid = binding?.column.oid {
                    if ["sum","avg"].contains(op), ![20,21,23,700,701,1700].contains(oid) {
                        throw IDEError("Choose a numeric column for SUM or AVG.")
                    }
                    if ["min","max"].contains(op), [16,2950,3802].contains(oid) {
                        throw IDEError("Choose a numeric, text or date column for MIN or MAX.")
                    }
                }
                // The parser only emits these five names, never arbitrary functions.
                guard ["count","min","max","sum","avg"].contains(op) else { throw IDEError("Unknown aggregate.") }
                sql = "pg_catalog." + op + "(" + sql + ")"
            } else if hidden || binding?.column.readable == false { sql = "NULL::text" }
            else if query.distinct && binding?.column.oid==114 { throw IDEError("Exclude JSON columns when using DISTINCT.") }
            let base = field.alias ?? field.aggregate ?? binding?.column.name ?? "value"
            var label = base, suffix = 2
            while !labels.insert(label).inserted { label = "\(base) (\(suffix))"; suffix+=1 }
            outputs.append(Output(label:label,sql:sql,source:binding,aggregate:field.aggregate != nil,hidden:hidden))
        }
        for field in query.fields {
            if field.aggregate=="count" && field.ref.name == nil { try add(field,binding:nil) }
            else { for binding in try matching(field.ref) { try add(field,binding:binding) } }
        }

        var parameters = [String]()
        func bind(_ value: String) -> String { parameters.append(value); return "$\(parameters.count)" }
        func table(_ n: Int) -> String { "ONLY " + qualified(query.tables[n].name) + " AS t\(n)" }
        let terms = outputs.enumerated().map { i,item in item.sql + " AS v\(i)" }
        var inner = "SELECT " + (query.distinct ? "DISTINCT " : "") + terms.joined(separator:",") + " FROM " + table(0)
        for (i,join) in query.joins.enumerated() {
            let conditions = try join.pairs.map { pair -> String in
                let a = try resolve(pair.0), b = try resolve(pair.1)
                guard max(a.table,b.table)==i+1 && min(a.table,b.table)<=i else {
                    throw IDEError("Each JOIN needs a column from the new table and a column from an earlier table.")
                }
                return a.sql + "=" + b.sql
            }
            inner += (join.left ? " LEFT JOIN " : " INNER JOIN ") + table(i+1) + " ON " + conditions.joined(separator:" AND ")
        }
        if !query.filters.isEmpty {
            inner += " WHERE"
            for part in query.filters {
                switch part {
                case .logic(let word): inner += " " + word
                case .test(let ref,let op,let values):
                    let field = try resolve(ref)
                    let args = values.map(bind)
                    inner += " " + field.sql + " " + op
                    if op=="IN" { inner += " (" + args.joined(separator:",") + ")" }
                    else if op=="BETWEEN" { inner += " " + args[0] + " AND " + args[1] }
                    else if let value = args.first {
                        if ["LIKE","ILIKE"].contains(op), ![25,1042,1043].contains(field.column.oid) {
                            throw IDEError("Use LIKE or ILIKE with a text column.")
                        }
                        inner += " " + value
                    }
                }
            }
        }
        if !query.groups.isEmpty {
            let grouping = try query.groups.map { try resolve($0).sql }
            inner += " GROUP BY " + grouping.joined(separator:",")
        }
        if !query.sorts.isEmpty {
            let ordering = try query.sorts.map { sort -> String in
                var column: String
                if sort.ref.table == nil, let label = sort.ref.name,
                   let index = outputs.firstIndex(where: { $0.label.utf8.elementsEqual(label.utf8) }) {
                    guard outputs[index].sortable else { throw IDEError("Choose a sortable result column.") }
                    column = String(index+1)
                } else { column = try resolve(sort.ref).sql }
                return column + (sort.descending ? " DESC" : " ASC") + sort.nulls
            }
            inner += " ORDER BY " + ordering.joined(separator:",")
        }
        inner += " LIMIT " + bind(String(query.limit)) + "::int OFFSET " + bind(String(query.offset)) + "::int"
        // Preserve native numeric types through grouping and sorting. Bound
        // the text conversion outside the query before libpq receives any data.
        let limit = max(32,min(4096,600_000/(301*outputs.count)))
        let display = outputs.enumerated().map { index,item -> String in
            if item.hidden || item.unsupported { return "NULL::text" }
            if item.binary { return "pg_catalog.octet_length(v\(index))::text" }
            return "pg_catalog.left((v\(index))::text,\(limit+1))"
        }
        let sql = "SELECT " + display.joined(separator:",") + " FROM (" + inner + ") AS projected"
        if explain { return try selectPlan(sql,parameters,visibleTables:query.tables.map(\.name)) }
        let result = try execute(sql,parameters)
        var clipped = false, masked = outputs.contains(where:\.hidden)
        let data = try result.prefix(300).map { row -> [Any] in
            guard row.count==outputs.count else { throw changed }
            return zip(row,outputs).map { value,item -> Any in
                if item.hidden { return ServicesPrivacy.mask }
                if item.unsupported { return "Unsupported · " + (item.source?.column.type ?? "type") }
                guard let value else { return NSNull() }
                if item.binary { return "BLOB · " + value + " bytes" }
                if ServicesPrivacy.containsSecret(value) { masked = true; return ServicesPrivacy.mask }
                if value.unicodeScalars.count>limit { clipped = true; return String(value.unicodeScalars.prefix(limit)) + "…" }
                return value
            }
        }
        let origins: [Payload] = outputs.map { item in
            guard let binding = item.source else { return [:] }
            return ["table":query.tables[binding.table].name,"column":binding.column.name,"aggregate":item.aggregate]
        }
        return ["columns":outputs.map(\.label),"origins":origins,"rows":data,"truncated":result.count>300,
                "masked":masked,"clipped":clipped,"ms":Double(DispatchTime.now().uptimeNanoseconds-start)/1_000_000]
    }
}

extension ServicesPostgres {
    func query(_ sql: String, bindings: [Payload] = [], explain: Bool = false, cancelled: @escaping () -> Bool = { false }) throws -> Payload {
        let start = DispatchTime.now().uptimeNanoseconds
        let query = try ServicesSelect(sql,schema:schema,bindings:bindings)
        return try bounded(cancelled) {
            try access(query.tables.map(\.name)) { identities in
                var metadata = [String:[Column]]()
                for (table,oid) in identities { metadata[table] = try columns(oid) }
                return try select(query,columns:query.tables.map { metadata[$0.name] ?? [] },explain:explain,start:start)
            }
        }
    }
}
