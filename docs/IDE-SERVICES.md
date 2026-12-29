# Spring Boot and SQLite in Impulse

Open **Tools → Spring Boot endpoints and beans** to inspect a Java or Kotlin project. For a database, choose **Tools → Database explorer and SQL console**. Both open the same workspace. You can also search the actions for `spring boot` or `sql`.

## Try Relay Lab

1. Choose **Open Relay Lab**. This opens a separate example project. Save any work in your current project when prompted.
2. In **Endpoints**, choose `GET /api/relays/{id}`. Enter `2` in the path field. The preview now targets `http://127.0.0.1:8080/api/relays/2`. **Copy HTTP** copies a request you can use in an HTTP client.
3. Select the controller below the request. Follow its connection to `relayService`, then follow `relay.threshold` to **Configuration**. Switch the profile preview to `dev`. The example's port changes from 8080 to 8181 and its threshold changes from 40 to 15. Previewing a profile leaves the running server unchanged.
4. Click the source link to jump to a declaration. Make an edit and reopen the tool. The index includes edits still open in the IDE.
5. Open **Database** and choose **Explore Relay Lab**. This sample database has a `services` table, a `requests` table and a `failures` view. The Spring example uses a list of Java records. Its `schema.sql` is a design example, so running a request won't create a row here.

### Run the example

The starter uses [Spring Boot 4.2.1](https://plugins.gradle.org/plugin/org.springframework.boot/4.2.1). JDK 21 and Gradle 8.14.3 work with this project. Check [Spring Boot's requirements](https://docs.spring.io/spring-boot/system-requirements.html) for other toolchains. The first Gradle build needs network access unless its dependencies are already cached.

For the complete application including properties, save the example as a folder and open that folder. Review the Gradle scripts before trusting it. From an endpoint, choose the run or debug action. Impulse uses the Gradle `bootRun` task for the associated module. Where native JVM execution is unavailable, use the command preview with your own Gradle installation.

To run the example with its development profile in a terminal, start in the project folder.

```sh
gradle bootRun --args='--spring.profiles.active=dev'
```

Once the server starts, switch the preview to `dev` and request `GET /api/relays?slow=true`. Expect Gateway and Catalog. The default profile returns only Catalog. For `POST /api/relays/simulate`, try the following JSON.

```json
{
  "id": 2,
  "name": "Catalog",
  "latency": 50
}
```

The result has `latency` equal to `40`. Stop the server when you finish.

### Local requests

**Send once** is available for trusted folders in Impulse for Mac. Review the method, destination and body, then confirm the individual request in the native prompt. Even local endpoints can modify real data.

- The destination is HTTP on `127.0.0.1`, port 1024–65535. The client doesn't follow redirects, send saved credentials or attach cookies.
- Path and query fields come from mapping templates and annotated parameters. The client accepts JSON objects and arrays up to 32 KiB for POST, PUT and PATCH. Use a dedicated HTTP client for authentication, multipart data, required headers, TLS and external destinations.
- The response view shows elapsed time, HTTP status, bytes and a filtered preview. The native client limits response size to 256 KiB. Edited requests retain a clearly marked previous response until you send again.
- Keep credentials out of previews and copied requests. Sensitive-name checks and value detection are best effort. **Copy HTTP** puts the text shown in the preview on your system clipboard.

## Understand the source index

The worker parses local declarations without running the application. Reopening reuses unchanged source entries. The source budget is 48 MiB overall and 1 MiB per file. A partial-index notice means some declarations may be missing.

- **Endpoints** combines class and handler mappings. Filter by method, route, class, handler or file. Inspect matching paths when several handlers use the same method. Check [Spring's mapping conditions](https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-controller/ann-requestmapping.html) before treating an overlap as a conflict.
- **Beans** follows constructor, field and method dependencies, with reverse links to consumers. Inspect qualifiers, primary candidates, active profiles and possible missing or ambiguous dependencies. A source link opens the matching declaration.
- **Configuration** compares local application properties and YAML profile declarations. Follow a key to a source or consumer. The preview uses available literal settings for server paths and ports. Environment variables, external files, command-line settings and application code may override them.
- **Database** also indexes local SQL table and view declarations and JPA entity mappings. Select a declaration and inspect its source location or compare mapped names against a matching open snapshot. This check finds possible drift. It doesn't apply migrations.

This is static analysis. Custom composed annotations, generated sources, framework defaults, runtime conditions, nonliteral mappings, custom naming strategies, external bean providers and component scan boundaries may change actual behavior. Confirm warnings against the running application.

## Inspect a database

**Choose database** reads a private in-memory snapshot of a `.db`, `.sqlite` or `.sqlite3` file. Disconnect and reopen it to see newer changes. Close writers first. For a database in use, export a consistent SQLite backup with your database tools. Never remove journal or WAL files to force the explorer to open a database.

| Platform | SQLite engine | Accepted file |
| --- | --- | --- |
| Mac desktop | System SQLite | Up to 128 MiB. A changing file or active journal is rejected. |
| Browser and Windows | Bundled SQLite WebAssembly worker | Up to 64 MiB. Use a standalone export in rollback journal mode. The file picker can't verify companion WAL files. |

Choose a table. In **Data**, sort with a column heading, search a column for literal text or click a cell to inspect it. Pages contain up to 100 rows. **JSON** and **TSV** copy the displayed result data. In **Structure**, inspect columns, indexes and foreign keys.

### Compare a query with its plan

Try this in the sample database's **SQL console**.

```sql
SELECT s.name, count(*) AS requests, round(avg(r.duration_ms), 2) AS avg_ms
FROM services AS s
JOIN requests AS r ON r.service_id = s.id
GROUP BY s.id, s.name
ORDER BY avg_ms DESC;
```

Choose **Run query**, then **Explain** to compare the rows with SQLite's query plan. A scan can be reasonable on a small table. Test with representative data before adding indexes in your application.

| Action | Shortcut or control |
| --- | --- |
| Suggest SQL, tables and known columns | Ctrl+Space or the completion button |
| Run the selection or the whole editor | ⌘ Enter on Mac, Ctrl+Enter elsewhere |
| Show the query plan | ⌘ Shift Enter on Mac, Ctrl+Shift+Enter elsewhere |
| Start from the selected table | **Use table** |
| Bring in the active SQL file | **Use editor SQL** |
| Reuse a query | **History** stores up to 30 successful entries for this connection |

The console accepts one read-only query at a time using supported SQLite functions. It enforces limits on statement size, runtime and result size. Expect up to 300 rows. Long cells may be shortened. Byte arrays show their size. A warning flags incomplete or masked results. Use **Cancel** for a slow query. Disconnecting or closing the workspace discards the snapshot, query history and result data.

SQLite [deserialization](https://sqlite.org/c3ref/deserialize.html) keeps the original file outside the engine. A query authorizer, read-only mode, resource limits and a function allowlist restrict operations. Follow [SQLite guidance for untrusted databases](https://sqlite.org/security.html). Open only files you trust. Display masking can't reliably identify every secret inside a database.

## Verify a build

After building Impulse, run `node tests/ide-services.mjs` with a Node version that provides `node:sqlite`, Playwright and Chrome. Set `CRADLE_IDE` to test another built `IDE.html`. Set `IMPULSE_SERVICE_STRESS=1` to include the 10,000-file synthetic Java index check. Browser tests run offline against temporary fixtures. They exercise the bundled SQLite engine and simulate the Mac bridge for workspace navigation.

On macOS, compile and run the standalone native fixtures from the repository root.

```sh
temp="$(mktemp -d)"
xcrun swiftc -swift-version 5 -parse-as-library \
  native/ide/Workspace.swift native/ide/Services.swift \
  native/ide/tests/ServicesFixtures.swift -o "$temp/check"
"$temp/check"
```

These tests use temporary databases and a loopback HTTP fixture. They cover snapshot integrity, query restrictions, cancellation, request validation, response filtering and bridge lifetime.
