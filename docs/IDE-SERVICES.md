# Spring Boot and databases in Impulse

Open **Tools → Spring Boot endpoints and beans** to inspect a Java or Kotlin project. For a database, choose **Tools → Database explorer and SQL console**. Both open the same workspace. You can also search the actions for `spring boot` or `sql`.

The explorer follows your cursor. With a controller, bean or application configuration in the editor, open **Spring Boot** to see a nearby declaration. With a request collection open, **HTTP client** starts on the current request. **Database** can open on a migration or entity. Select **Connections** to return to the database chooser. Opening any of these views performs no requests or queries.

## Try Relay Lab

1. Choose **Open Relay Lab**. This opens a separate example project. Save any work in your current project when prompted.
2. In **Endpoints**, choose `GET /api/relays/{id}`. Enter `2` in the path field. The preview now targets `http://127.0.0.1:8080/api/relays/2`. **Copy HTTP** copies a request you can use in an HTTP client.
3. Select the controller below the request. Follow its connection to `relayService`, then follow `relay.threshold` to **Configuration**. Switch the profile preview to `dev`. The example's port changes from 8080 to 8181 and its threshold changes from 40 to 15. Previewing a profile leaves the running server unchanged.
4. Click the source link to jump to a declaration. Make an edit and reopen the tool. The index includes edits still open in the IDE.
5. Open **Database** and choose **Explore Relay Lab**. This sample database has a `services` table, a `requests` table and a `failures` view. The Spring example uses a list of Java records. Its `schema.sql` is a design example, so running a request won't create a row here.

### Run the example

The starter uses [Spring Boot 4.2.1](https://plugins.gradle.org/plugin/org.springframework.boot/4.2.1). JDK 21 and Gradle 8.14.3 work with this project. Check [Spring Boot's requirements](https://docs.spring.io/spring-boot/system-requirements.html) for other toolchains. The first Gradle build needs network access unless its dependencies are already cached.

For the complete application including properties, save the example as a folder and open that folder. Review the Gradle scripts before trusting it. From an endpoint, set **Launch profile** to `dev` and choose the run or debug action. The launcher sets `SPRING_PROFILES_ACTIVE` for that Gradle run. Keep the default to leave the environment unchanged. This selector belongs to the module and lasts for the session. **Preview profile** only changes source analysis. Impulse uses the Gradle `bootRun` task for the associated module. Where native JVM execution is unavailable, use the command preview with your own Gradle installation.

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

For handlers with a Java record or Kotlin data class as the request body, **Insert example** fills an empty editor with synthetic JSON. Expand **Request fields** to jump to the type or a nested field. Lists include one example item. The builder recognizes simple `@JsonProperty` names and skips ignored, read-only and recognized sensitive fields. Unknown types, recursive references and large models yield partial examples. Review validation rules and serializer settings before sending. Shape hints are advisory.

**Send once** is available for trusted folders in Impulse for Mac. Review the method, destination and body, then confirm the individual request in the native prompt. Even local endpoints can modify real data.

- The destination is HTTP on `127.0.0.1`, port 1024–65535. The client doesn't follow redirects, send saved credentials or attach cookies.
- Path and query fields come from mapping templates and annotated parameters. The client accepts JSON objects and arrays up to 32 KiB for POST, PUT and PATCH. Use a dedicated HTTP client for authentication, multipart data, required headers, TLS and external destinations.
- The response view shows elapsed time, HTTP status, bytes and a filtered preview. The native client limits response size to 256 KiB. Edited requests retain a clearly marked previous response until you send again.
- Keep credentials out of previews and copied requests. Sensitive-name checks and value detection are best effort. **Copy HTTP** puts the text shown in the preview on your system clipboard.

### Reuse request files

Open **HTTP client · local requests** from Tools. Use **Scratch request** for a temporary draft, or open a project with `.http` or `.rest` files. Relay Lab includes `Relay.http`. Selecting a request previews it without sending anything. Choose a matching path to inspect a Spring handler, or use **Open source** to edit the original. Preview edits stay in memory until you close the panel.

```http
@base = http://127.0.0.1:8080
@relay = 2

### Inspect one
# @expect status = 200
# @expect $.name = "Catalog"
GET {{base}}/api/relays/{{relay}}
Accept: application/json

### Simulate a delay
# @expect status = 200
# @expect $.latency < 42
POST {{base}}/api/relays/simulate
Content-Type: application/json

{"id": {{relay}}, "name": "Echo", "latency": 42}
```

The client reads a subset of [HTTP request files](https://www.jetbrains.com/help/idea/http-client-in-product-code-editor.html) with simple [in-place variables](https://www.jetbrains.com/help/idea/http-client-variables.html). Start each request with a method. Use `###` to separate them. A relative path uses the module's local preview port. An absolute URL needs an explicit port and the host `localhost` or `127.0.0.1`. Both use IPv4 loopback. Use only JSON Accept and Content-Type headers. Variables need literal, non-sensitive values above the request. Scripts, private environments and uploads are unsupported. Handler links compare the saved method and literal segments, treating path variables as one segment. Check matching conditions in the source.

### Test several requests together

1. Start Relay Lab with the dev profile. In **Requests**, select **Slow relays**. Choose `dev` under **HTTP environment**. Verify the resolved URL uses port 8181.
2. Choose **Review collection** to see the requests in the same file. **Read only** selects up to 16 eligible GET, HEAD and OPTIONS requests. Inspect each target before sending because even a GET can change a server.
3. Include **Simulate a delay** and choose **Run collection**. Review the full method, URL and JSON body of every selection in the Mac confirmation dialog. The client sends requests in order. All nine checks should pass.
4. Expand a result to inspect timing and redacted JSON. A failed status or check is visible alongside subsequent results. A network failure or cancellation stops the remaining requests. Closing the tool cannot undo server side effects.

Create a public `http-client.env.json` beside the request file or in the workspace root to switch ports or sample IDs. File defaults remain active until you choose an environment. Values from the selected environment override simple `@name` declarations. Use non-sensitive strings, numbers or booleans. Keep the file under 64 KiB with up to 24 environments and 64 variables per environment.

```json
{
  "dev": { "base": "http://127.0.0.1:8181", "relay": 2 }
}
```

Put an Impulse `# @expect` line above the method to check `status`, `elapsed` in milliseconds, or the redacted JSON body. A path like `$.items[0].id` reads fields by name and zero-based array index. Use `exists` for presence, `=` or `!=` for scalar JSON values and `<`, `<=`, `>` or `>=` for numbers. Quote strings as JSON. Missing paths and masked fields fail the check. No check runs JavaScript. Keep to 16 checks per request, 16 requests per run and 64 KiB of combined request bodies.

## Check a running Spring Boot application

1. Start an application that uses Spring Boot Actuator, or run Relay Lab. Open **Runtime → Health**. The preview starts with the literal management port and base path from local configuration when available. Check them against the running service.
2. In a trusted project on Mac, click **Inspect once**. Review the complete URL before approving a single loopback GET. To work offline or with an authenticated service, save the response from your own authorized client as a JSON file. Select **Load JSON** in the corresponding section on any platform. Keep exported metadata private.
3. **Health** shows [overall and component statuses](https://docs.spring.io/spring-boot/api/rest/actuator/health.html). Health details, error messages and headers are omitted. An HTTP 503 may still contain a meaningful status.
4. **Mappings** compares [MVC and WebFlux handler methods](https://docs.spring.io/spring-boot/api/rest/actuator/mappings.html) against verb and route shape, then class and method names. **Beans** compares [bean names, aliases and types](https://docs.spring.io/spring-boot/api/rest/actuator/beans.html) and lets you filter by dependency.
5. **Runtime graph** shows dependencies on the left and consumers on the right. Choose a node, then **Focus** to follow the connection, or jump to a possible injection site. **Previous focus** retraces the path. **Bean list** returns to the existing comparison and filter.
6. Choose a result to visit its source declaration. **Compare runtime** returns to the observation. **Source only**, **Runtime only** and **Check type** are investigation hints. Generated beans, active profiles and build differences can all affect these results.

The graph uses dependency names reported by Actuator. It checks the current application context first, then each recorded parent. Aliases and parent matches are labeled. If a name has multiple providers or is missing from the snapshot, the graph keeps the edge unresolved. Source injection links use the profile selected in the preview. Runtime wiring can differ.

A fresh starter includes Actuator with its default exposure. Spring Boot typically [exposes only health](https://docs.spring.io/spring-boot/reference/actuator/endpoints.html#actuator.endpoints.exposing). Keep restricted endpoints protected. Impulse never changes exposure, tries credentials or follows redirects. The base path must start with a single slash and use simple path segments, such as `/actuator`. Live checks use HTTP on `127.0.0.1` and ports 1024 through 65535.

Runtime checks are one-time observations. The UI reads up to 4 MiB per response and retains only selected metadata in this window. It limits reports to eight contexts, 2,048 entries and about 448 KiB of labels. It skips unsupported or sensitive-looking identifiers and some complex path expressions. **Clear snapshot** removes the current observation. Changing the port or base path clears all three.

## Understand the source index

The worker parses local declarations without running the application. Reopening reuses unchanged source entries. The source budget is 48 MiB overall and 1 MiB per file. A partial-index notice means some declarations may be missing.

- **Endpoints** combines class and handler mappings. Filter by method, route, class, handler, parameter type or file. Inspect matching paths when several handlers use the same method. Check [Spring's mapping conditions](https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-controller/ann-requestmapping.html) before treating an overlap as a conflict.
- **Beans** follows constructor, field and method dependencies, with reverse links to consumers. Inspect qualifiers, primary candidates, active profiles and possible missing or ambiguous dependencies. A source link opens the matching declaration. Filter by type, provider alias or qualifier as well as name.
- **Configuration** compares local application properties and YAML profile declarations. Follow a key to a source or consumer. The preview uses available literal settings for server paths and ports. Environment variables, external files, command-line settings and application code may override them.
- **Database** also indexes local SQL table and view declarations and JPA entity mappings. Select a declaration and inspect its source location or compare mapped names against a matching open snapshot. This check finds possible drift. It doesn't apply migrations.

Under **Configuration**, choose **Compare profiles** to compare the preview against another local profile. Filter the matrix by key or narrow it to differences. Public routing values are visible. Other values stay hidden, so a changed source means a possible override. Follow a key to its file, an `@Value` consumer, a placeholder or a field under `@ConfigurationProperties`. Direct constructor and field bindings use common kebab-case and camelCase spellings. Nested objects and dynamically created bindings need a runtime check. See [Spring Boot’s external configuration rules](https://docs.spring.io/spring-boot/reference/features/external-config.html) for precedence.

Choose **Beans → Check wiring** to list shared names, possible missing or ambiguous dependencies and cycles. Select a flagged bean and follow each linked step of a cycle. **Show all beans** restores the full list. Changing the preview profile clears the inspection so you can run it again. The check examines up to 256 inputs per declaration and traces only unambiguous, eager constructor or factory dependencies in the same module. Field injection, setters, lazy providers and optional values do not create cycle warnings.

This is static analysis. Custom composed annotations, generated sources, framework defaults, runtime conditions, nonliteral mappings, custom naming strategies, external bean providers and component scan boundaries may change actual behavior. Confirm warnings against the running application.

### Follow dependency and schema diagrams

- In **Beans**, choose **Dependency graph** to trace providers through a bean to its consumers. Choose a node to inspect the injection, open either declaration or focus the next bean. Use **Back** to retrace your path. Profile previews apply to these connections.
- In **Database**, open an entity and choose **Entity graph** to follow direct owning associations. On a SQL declaration, choose **Migration graph** for single-column references. Shared names can be ambiguous. Open the candidate declarations to check.
- With a snapshot or PostgreSQL connection, use **Diagram** for catalog foreign keys, including composite references. Arrows point from the referenced table to the table containing its key. Select a connection to see its columns and update or delete actions. Focusing a neighboring table fetches metadata only. The graph keeps up to 1,024 key columns, with complete constraints and a warning on partial results. Refresh the PostgreSQL schema after changes.

**Compose JOIN** prepares an editable left join from a complete visible key of up to eight columns. It includes both sides of the key and a few leading visible fields. The aliases `c` and `p` identify the child and parent tables. Use **Explain** or **Run query** when ready. **Restore draft** recalls the previous console text. Composing a join never runs it.

### Follow an entity to its table

1. Open a Spring Data repository in **Beans** and select the entity under **Domain model**, or choose a class in **Database → Entities**.
2. Follow a field to Java or Kotlin, open a linked relationship, or inspect the corresponding migration. **Show issues only** filters possible mismatches.
3. Attach an SQLite snapshot or connect PostgreSQL, then reopen the entity and choose **Compare snapshot** or **Compare live schema**. Once the schema has loaded, switch between it and individual migrations using **Compare mapping with**. This operation reads metadata only.
4. Choose **Inspect table** to browse indexes, key actions and links to matching source fields. **Data** shows the rows.

The review checks simple names, text and numeric type families, primary keys, explicit required and unique constraints, and single-column joins. It recognizes Java fields, zero-argument property getters, Kotlin properties, and direct annotations including `@Table`, `@Column`, `@Id` and `@JoinColumn`. It uses `@Access` or the placement of `@Id` to choose a Java access style. When a name is absent it tries snake case, and for an owning to-one relationship it assumes an `_id` suffix unless a referenced name is available. Confirm inferred names against the actual provider. See the [Jakarta Persistence access rules](https://jakarta.ee/specifications/persistence/3.2/jakarta-persistence-spec-3.2).

Treat these results as review hints. Each comparison uses one `CREATE TABLE` declaration or the selected database schema. It does not replay changes across migration files, resolve custom converters, infer an entire inheritance hierarchy or expand embedded, collection and multi-column relationship mappings. Up to 128 direct members appear per entity.

### Inspect repository methods

In **Beans**, search by repository, entity or method name. Select a method under **Repository queries**. Starting **Spring Boot** with the cursor on that method opens it directly. Click an argument, mapped property or **Method source** to jump to its declaration. For example, this Kotlin repository describes a read against the sample database.

```kotlin
@Entity
@Table(name = "requests")
class Request(
    @Id val id: Long,
    val status: Int,
    @Column(name = "duration_ms") val latency: BigDecimal
)

interface Requests : JpaRepository<Request, Long> {
    fun findTop3ByStatusAndLatencyBetweenOrderByLatencyDesc(
        status: Int, lo: BigDecimal, hi: BigDecimal
    ): List<Request>
}
```

Choose **Open SQL preview**, **Try sample**, then **Run query**. Enter `200`, `19` and `45`. The two matching durations are `41.2` and `19` in descending order. The preview infers integer and decimal input controls from the method signature. **Back to previous item** returns to the repository. The query is editable and runs only when requested.

Impulse follows the [Spring Data naming rules](https://docs.spring.io/spring-data/commons/reference/repositories/query-methods-details.html) for common reads, selected [predicates](https://docs.spring.io/spring-data/commons/reference/repositories/query-keywords-reference.html), simple sorts, reserved ID methods and single-column association IDs. It checks the argument count and links direct property references. For literal [declared queries](https://docs.spring.io/spring-data/jpa/reference/jpa/query-methods.html), it checks simple named and numbered bindings and follows direct JPQL field references. Original SQL, SpEL and modifying queries stay in the source editor.

These previews estimate single-table results using non-null values and up to 100 rows. An existence check shows one matching row. A count can exceed 100. Projected return types, provider rules, runtime sorting and pagination, custom repositories and database collations can change behavior. Up to 128 methods with 64 arguments each appear per repository.

## Keep SQL drafts for the current project

Open **Database → SQL console** before connecting to a database. Press Ctrl+Space for completions from project migrations and existing schema hints. From an active SQL file, **Use selection** or **Use editor SQL** loads the text. **Save draft** keeps a named copy in this project's memory. Use **Update draft**, **Save a copy**, or **Forget** to manage it. A project holds up to 24 drafts of 64 KiB each.

Selecting a draft or connecting with an offline query open loads the SQL without running it. Keep credentials out of SQL. Drafts survive closing the explorer and disappear when the workspace is unloaded. They never go into project files or browser storage. Disconnecting or closing clears connection history, results and bound parameter values.

### Run one query with different values

Try this in the sample database.

```sql
SELECT id, route, status
FROM requests
WHERE status >= :minimum AND method = :verb
ORDER BY id
```

Choose **Run query**, set **:minimum** to Integer `400` and enter `GET` as Text for **:verb**. Select **Run with values**. Change a parameter and rerun, or choose **Explain**. A plan and result appear together only when the text and values match. **Clear values** empties the form.

Use up to 32 distinct names, such as `:verb`, in read-only queries. Repeated names share one input. Values can be text up to 1,024 bytes, a signed 64-bit integer or a finite decimal. SQLite binds them to the statement. PostgreSQL accepts them as comparison values in `WHERE` and sends them separately through libpq. The query history and named drafts contain placeholders. Values can still appear in query results and exports. Write `IS NULL` for a null check.

## Inspect an SQLite database

**Choose database** reads a private in-memory snapshot of a `.db`, `.sqlite` or `.sqlite3` file. Disconnect and reopen it to see newer changes. Close writers first. For a database in use, export a consistent SQLite backup with your database tools. Never remove journal or WAL files to force the explorer to open a database.

| Platform | SQLite engine | Accepted file |
| --- | --- | --- |
| Mac desktop | System SQLite | Up to 128 MiB. A changing file or active journal is rejected. |
| Browser and Windows | Bundled SQLite WebAssembly worker | Up to 64 MiB. Use a standalone export in rollback journal mode. The file picker can't verify companion WAL files. |

Choose a table. In **Data**, sort with a column heading. Use **Contains** for literal substring matching or **Equals** for an exact value. Click a cell to inspect it, or move with the arrow keys and press Enter. Pages contain up to 100 rows. **JSON** and **TSV** copy the displayed result data.

In **Structure**, inspect columns, foreign keys, update and delete rules and index field order. Select an underlined single-column key in **Data**, then choose **View related** to fetch matching rows. For a quick example, open **requests**, select a value in **service_id** and choose **View related services**. **Back to requests** reloads the original page with its sort and filter intact. Composite keys remain visible in **Structure**. Masked, empty, unsupported and long key values have no direct lookup. These navigation controls also work with local PostgreSQL.

Select a query result cell to follow its original column through a SQL alias or join. **Structure** focuses the column definition. The SQL file and entity buttons open matching declarations in your editor. Pure expressions may have no source column. PostgreSQL summaries can point to an aggregate input. A source link closes the database session. If you have staged or committed a private copy, Impulse asks before discarding it.

When you close the explorer, the SQL file editor remembers up to 1,024 table or view names and 2,048 column names with type labels from inspected tables. These suggestions stay in memory in this workspace. They omit values and recognized sensitive names. Use **Disconnect snapshot** before closing, or reopen the explorer and choose **Forget schema hints**, to clear them.

### Compare a query with its plan

Try this in the sample database's **SQL console**.

```sql
SELECT s.name, count(*) AS requests, round(avg(r.duration_ms), 2) AS avg_ms
FROM services AS s
JOIN requests AS r ON r.service_id = s.id
GROUP BY s.id, s.name
ORDER BY avg_ms DESC;
```

Choose **Run query**, then **Explain** to compare the rows with SQLite's query plan. Select any step to learn what it does. A scan can be reasonable on a small table. Test with representative data before adding indexes in your application.

Use **Pin plan** on either database. Change the query or its parameters and explain it again to see the change in operations. **Unpin plan** clears the comparison. Pinning keeps aggregate counts for this connection only. It excludes the SQL, identifiers and parameter values. The console's separate query history still includes submitted SQL.

[SQLite's plan text](https://sqlite.org/eqp.html) can change across versions. Impulse labels familiar operations and keeps the individual planner lines visible. A PostgreSQL plan shows the estimated rows and cost of each step, with estimated row width and startup cost available on expansion. Only compare costs under the same planner settings. These [planner estimates](https://www.postgresql.org/docs/15/using-explain.html) use relative units and include child work. Avoid adding the costs together. **Explain** does not run `EXPLAIN ANALYZE`.

| Action | Shortcut or control |
| --- | --- |
| Suggest SQL, tables and known columns | Ctrl+Space or the completion button |
| Run the selection or the whole editor | ⌘ Enter on Mac, Ctrl+Enter elsewhere |
| Show the query plan | ⌘ Shift Enter on Mac, Ctrl+Shift+Enter elsewhere |
| Start from the selected table | **Use table** |
| Bring in the active SQL file or highlighted text without running | **Use editor SQL** or **Use selection** |
| Reuse a query | **History** stores up to 30 successful entries for this connection |

The console accepts one read-only query at a time using supported SQLite functions. It enforces limits on statement size, runtime and result size. Expect up to 300 rows. Long cells may be shortened. Byte arrays show their size. A warning flags incomplete or masked results. Use **Cancel** for a slow query. Disconnecting or closing the workspace discards the snapshot, query history and result data.

SQLite [deserialization](https://sqlite.org/c3ref/deserialize.html) keeps the original file outside the engine. A query authorizer, read-only mode, resource limits and a function allowlist restrict operations. Follow [SQLite guidance for untrusted databases](https://sqlite.org/security.html). Open only files you trust. Display masking can't reliably identify every secret inside a database.

### Review and apply migrations to a private copy

Select a table declaration under **Migrations** with SQLite or PostgreSQL open. Choose **Compare schema** to inspect the matching database definition. Impulse compares names, common type families, primary and foreign keys, required fields and single-column uniqueness. Additional database columns are listed separately. This checks the selected declaration and can flag columns changed by subsequent migrations. PostgreSQL uses metadata only.

To test proposed SQLite changes against the data in a snapshot or committed private copy, choose **Try sample** and open **SQL console**. Choose **Review migration → Example migration**. This puts the following example into the console.

```sql
ALTER TABLE requests ADD COLUMN priority INTEGER NOT NULL DEFAULT 10;
CREATE INDEX by_priority ON requests(priority DESC, status);
CREATE TABLE alerts(id INTEGER PRIMARY KEY, request_id INTEGER REFERENCES requests(id));
```

1. Choose **Review migration**. Check the proposed statements and their order. You can also review a whole SQL file from a table declaration. For a mixed script, highlight just the supported schema statements in the console.
2. Choose **Dry run**. Impulse creates a temporary memory copy, runs the statements in order and checks foreign keys. The transaction rolls back automatically.
3. Look for **Rolled back**, the verified operations and any skipped objects. To see the error path, try `CREATE UNIQUE INDEX by_status ON requests(status);`. Repeated status values make the constraint fail. The preview flags the failing statement and discards the entire copy.

4. Inspect **Schema comparison**. Each table shows added columns, indexes and references. Choose **Include unchanged** for its existing entries. The full SQL remains available under the ordered steps.
5. Choose **Stage migration** to rerun that exact script on a fresh private copy. Each successful dry run authorizes one staging attempt on that in-memory version. Another review, a row edit or a discarded copy invalidates it. An unchanged schema needs no staging.
6. **Roll back** abandons just the staged transaction. **Commit to copy** refreshes the catalog in memory and lets you query the migrated data. Choose **Export copy → Export new file** to save a separate database. **Discard copy** restores the original snapshot, including its schema. Reopen a source file to see any outside changes.

The migration workflow accepts up to 16 statements and 64 KiB total on an SQLite snapshot up to 32 MiB. It supports ordinary `CREATE TABLE`, `CREATE INDEX`, `CREATE UNIQUE INDEX` and `ALTER TABLE … ADD COLUMN` with simple constraints. Statements requiring triggers, data changes, extension functions, attached databases or unsupported schema operations are blocked. Test a real migration with your application's database and migration tool before deployment.

### Review a write on a private copy

**Run query** stays read-only throughout this workflow. A separate action stages writes to an isolated database up to 32 MiB. The original file remains untouched.

1. Choose **Try sample**, then **New working copy**. Try `UPDATE requests SET status = 200 WHERE status = 503;`.
2. Choose **Stage write**. Compare the previous rows and staged values side by side. Expand the statement summary to review the exact SQL. Run another SELECT to compare it on both versions.
3. Choose **Roll back** to abandon this statement, or **Commit to copy** to keep it in memory. A later rollback preserves earlier commits. **Discard copy** returns to the original snapshot.
4. **Export copy** saves the full database in a separate file, including any sensitive content masked in the grid. Confirm the destination and keep it private. On desktop, Impulse requires a new filename. In a browser, check your browser's download prompt.

To change rows directly, open a table in **Data** while a private copy is active. Choose **Add row**, or select a cell and choose **Edit cell** or **Delete row**. Select a value type and review the SQL preview before staging. Explicit NULL and the column default are separate choices. Edits and deletions need a visible, complete primary key of up to 16 columns. Generated columns, sensitive fields, primary key updates and incomplete or masked values stay out of the edit controls. If the operation did not change exactly one row, the only option is to roll back.

Each stage accepts one INSERT, UPDATE or DELETE on an ordinary table. The engine checks foreign keys and rejects triggers, RETURNING clauses, attached databases and reads from recognized sensitive columns. The default preview follows up to 20 affected row IDs. Tables without row IDs show a sample instead. Check a targeted SELECT before committing if a key changed, a replacement occurred or the grid shows only a sample. Browser cancellation is unavailable while a copy is active because it would discard the entire in-memory database. The engine's execution deadline still applies. Closing Services loses every unexported copy.

## Inspect local PostgreSQL on Mac

1. Open a saved, trusted project in Impulse for Mac. Install a local PostgreSQL client with libpq 14 or newer. Impulse looks in standard Homebrew, Postgres.app and EnterpriseDB installation paths.
2. Start your own trusted PostgreSQL 14+ development server. Use a dedicated role with read-only grants. Impulse refuses superusers and replication roles.
3. Choose **Connect PostgreSQL**. Enter the local port, database, role, schema and optional password in the Mac dialog. Passwords require libpq 16+ and a server using [SCRAM authentication](https://www.postgresql.org/docs/16/libpq-connect.html#LIBPQ-CONNECT-REQUIRE-AUTH). Traffic stays on 127.0.0.1 and is unencrypted. Do not use production credentials.
4. Choose a table under **Live tables**. Filter by a column, sort, then choose **Explain page** to see the estimated rows and cost beside the grid. **Refresh data** reloads the current table. **Refresh schema** discovers changes to tables and columns. End the session with **Disconnect PostgreSQL** or close Services.

The connection lives in the native process. Project settings, connection strings and password files are ignored. Launch Impulse without PostgreSQL environment overrides. Database, schema and role names must use simple identifiers. The explorer connects to one user-selected schema and lists up to 1,024 readable ordinary tables. Views, foreign tables and tables with row-level security are excluded. Recognized sensitive columns are masked and unsupported types are labeled.

The explorer issues bounded [read-only transactions](https://www.postgresql.org/docs/15/sql-set-transaction.html) using [parameterized queries](https://www.postgresql.org/docs/15/libpq-exec.html). Page results can change between reads. Preview and export only data you're authorized to access. Working copies and writes require SQLite.

Open **SQL console** on a PostgreSQL connection. Choose **Use table** or **Group by** to start a query. Run with Command+Enter, or add Shift to explain the query without executing it. Use Ctrl in place of Command on a PC keyboard. For example, a schema with requests and services could support this query.

```sql
SELECT s.name AS service, count(*) AS requests, avg(r.duration_ms) AS average
FROM requests AS r
INNER JOIN services AS s ON r.service_id = s.id
WHERE r.status >= 400
GROUP BY s.name
ORDER BY requests DESC
LIMIT 20
```

The PostgreSQL console accepts one `SELECT` on the connected schema. It validates identifiers against the visible tables, binds literal values and rebuilds the query. Supported forms include `DISTINCT`, up to two inner or left joins on matching columns, `WHERE` comparisons with `AND` and `OR`, `LIKE`, `ILIKE`, `IN`, `BETWEEN`, null checks, `GROUP BY`, `ORDER BY`, `LIMIT` and `OFFSET`. Summaries include `count`, `min`, `max`, `sum` and `avg`. Arbitrary expressions, casts, scripts, writes, subqueries and custom functions are outside this subset. Statements are limited to 16 KiB, 512 tokens, a two-second server timeout and 300 result rows. Explain shows estimated costs and row counts. Query history stays in the current connection.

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

To exercise the packaged Mac app directly, run `python3 -B native/ide/tests/ServicesWorkbench.py dist/Impulse.app`. A second argument can select an alternate `IDE.html`. The test copies the app into a temporary location, signs the copy locally and opens six temporary files in WebKit. It verifies a blocked HTTP action in an untrusted project, Spring navigation, repository queries with typed parameters, a native SQLite plan, a JOIN, a migration dry run and a private edit with rollback, commit and discard. Original fixture files must remain unchanged.

For an end-to-end loopback test, run `IMPULSE_RELAY_FIXTURE="$temp/check" node tests/ide-services.mjs` with JDK 21, Gradle and the starter dependencies already in the Gradle cache. The test builds the bundled starter offline, launches it in a temporary directory with a random loopback port, and routes three requests from the IDE through the Swift client. It checks the dev profile, all nine HTTP assertions and three live Actuator endpoints. The isolated test process enables mappings and beans on its ephemeral loopback port. The test harness replaces the workspace bridge and confirmation dialog.

These tests use temporary databases and a loopback HTTP fixture. To include a disposable local PostgreSQL server, install Homebrew PostgreSQL and run `IMPULSE_PG_FIXTURE=1 "$temp/check"`. The optional test creates a temporary data directory, a local port and throwaway roles. It checks a passwordless reader and verifies SCRAM login if the client is libpq 16 or newer. Older clients must reject password use. The fixtures also cover snapshot integrity, query restrictions, cancellation, request validation, response filtering and bridge lifetime.
