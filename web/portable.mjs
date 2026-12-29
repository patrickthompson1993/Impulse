/**
 * CRADLE data modules for browsers and Node. No runtime downloads or imports.
 *
 *   const app = await loadCradle(bytes);
 *   const cards = app.invoke("search", {topic: "Space", query: "mars"});
 *   const same = app.api.search("Space", "mars");
 *   const steps = app.trace("search", ["Space", "mars"]);
 *   const row = app.explainRow("search", ["Space", "mars"], 0);
 *   const rank = app.prepare("top", rows);       // snapshot and pack once
 *   const {value, positions, keys} = rank(1.5);  // change scalar controls
 *
 * Use only trusted local artifacts. The Wasm runs executable compiler code.
 * Its cradle.project section contains the complete readable workspace,
 * including private definitions, connected sources and test fixtures. Keep
 * secrets out of this bundle. Revisions detect stale material. They provide
 * no proof of origin. The adapter limits calls to the checked public API,
 * but anyone with the file can read or instantiate its runtime directly.
 */
export const {packageCradle, loadCradle, prepareRanking} = (() => {
  const section = 'cradle.project';
  const MiB = 1024 * 1024, runtimeLimit = 16 * MiB, payloadLimit = 4 * MiB;
  const encode = new TextEncoder(), decode = new TextDecoder('utf-8', {fatal:true});
  const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const validRevision = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

  function fail(code, message, diagnostic) {
    const error = new Error(message);
    error.name = 'CradleError';
    error.code = code;
    if (diagnostic) error.diagnostic = diagnostic;
    throw error;
  }

  function bytes(input, limit) {
    const view = ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : input instanceof ArrayBuffer ? new Uint8Array(input) : null;
    if (!view) fail('E_INPUT', 'Pass the contents of a local Wasm file as bytes.');
    if (view.byteLength > limit) fail('E_LIMIT', 'The portable module is too large.');
    return view;
  }

  function checkRuntime(module) {
    const exports = new Map(WebAssembly.Module.exports(module).map(e => [e.name, e.kind]));
    if (WebAssembly.Module.imports(module).length || exports.get('memory') !== 'memory' ||
        ['input','request','result_len'].some(name => exports.get(name) !== 'function')) {
      fail('E_RUNTIME', 'Expected the standalone CRADLE compiler.wasm runtime.');
    }
  }

  // The compiler accepts one anonymous file, or a set of named modules.
  function sources(files) {
    if (!object(files)) fail('E_PACKAGE', 'Supply the project source files.');
    const names = Object.keys(files).sort();
    if (!names.length || names.length > 64) fail('E_LIMIT', 'Use between 1 and 64 modules.');
    const anonymous = names.length === 1 && names[0] === '';
    const sorted = Object.create(null);
    let size = anonymous ? 0 : names.length;
    for (const name of names) {
      const source = files[name];
      if ((!anonymous && !/^[A-Za-z][A-Za-z_0-9]{0,47}$/.test(name)) || typeof source !== 'string') {
        fail('E_PACKAGE', 'Each module needs a valid project name and source text.');
      }
      if (source.length > MiB || (size += encode.encode(source).length) > MiB) {
        fail('E_LIMIT', 'The source exceeds 1 MiB.');
      }
      sorted[name] = source;
    }
    return sorted;
  }

  function publicNames(checked) {
    if (checked?.ok !== true || !validRevision(checked.revision) || !Array.isArray(checked.dataDefinitions)) {
      fail('E_PACKAGE', 'Check the project with a compatible CRADLE data compiler first.');
    }
    if (checked.report?.ok !== true) {
      const test = checked.report?.tests?.find(t => !t.passed);
      fail('E_TEST', 'Fix the failing tests before packaging or loading' + (test ? ' (' + test.name + ').' : '.'), test);
    }
    const api = checked.dataDefinitions
      .filter(f => f.kind === 'pub' || f.kind === 'tool')
      .map(f => f.name).sort();
    if (!api.length) fail('E_EXPORT', 'Export or expose a data function first.');
    return api;
  }

  function varuint(n) {
    const out = [];
    do {
      const low = n & 127;
      n >>>= 7;
      out.push(n ? low | 128 : low);
    } while (n);
    return out;
  }

  /**
   * Studio passes its bare compiler bytes, exact source snapshot and successful
   * compile result. This is the custom section emitted by data/portable.rs.
   * A single source has the empty module name. All keys have stable ordering.
   */
  function packageCradle(runtimeBytes, files, checked) {
    const exports = publicNames(checked);
    const runtime = bytes(runtimeBytes, runtimeLimit);
    const module = new WebAssembly.Module(runtime);
    checkRuntime(module);
    if (WebAssembly.Module.customSections(module, section).length) {
      fail('E_PACKAGE', 'The runtime already contains a project. Use the bare compiler.wasm.');
    }
    const project = {exports, files:sources(files), revision:checked.revision, version:1};
    const payload = encode.encode(JSON.stringify(project));
    if (payload.length > payloadLimit) fail('E_LIMIT', 'The encoded project exceeds 4 MiB.');
    // A pending editor change can leave the previous successful result on
    // screen. Verify this exact snapshot before offering it as a download.
    openProject(module, project);
    const name = encode.encode(section);
    const label = [...varuint(name.length), ...name];
    const header = [0, ...varuint(label.length + payload.length), ...label];
    const out = new Uint8Array(runtime.length + header.length + payload.length);
    out.set(runtime);
    out.set(header, runtime.length);
    out.set(payload, runtime.length + header.length);
    return out;
  }

  function readProject(module) {
    const sections = WebAssembly.Module.customSections(module, section);
    if (sections.length !== 1) {
      fail('E_PACKAGE', 'Expected exactly one cradle.project section. Load numeric Wasm directly.');
    }
    if (sections[0].byteLength > payloadLimit) fail('E_LIMIT', 'The encoded project exceeds 4 MiB.');
    let project;
    try { project = JSON.parse(decode.decode(sections[0])); }
    catch { fail('E_PACKAGE', 'The project section must contain valid UTF-8 JSON.'); }
    if (project?.version !== 1) fail('E_VERSION', 'This adapter reads cradle.project version 1.');
    if (!validRevision(project.revision) || !Array.isArray(project.exports) ||
        project.exports.length > 8192 || !project.exports.every(name => typeof name === 'string')) {
      fail('E_PACKAGE', 'Invalid project revision or public function list.');
    }
    return {files:sources(project.files), revision:project.revision, exports:project.exports};
  }

  // A lossy JSON conversion (for example NaN to null) would change the call.
  function json(_key, value) {
    if ((typeof value === 'number' && !Number.isFinite(value)) ||
        ['undefined','function','bigint','symbol'].includes(typeof value)) {
      fail('E_INPUT', 'Use JSON values and finite numbers for arguments.');
    }
    return value;
  }

  function request(wasm, message) {
    let payload;
    try { payload = encode.encode(JSON.stringify(message, json)); }
    catch (error) {
      if (error.name === 'CradleError') throw error;
      fail('E_INPUT', 'Supply JSON arguments without circular references.');
    }
    if (payload.length > payloadLimit) fail('E_LIMIT', 'The encoded request exceeds 4 MiB.');
    const ptr = wasm.input(payload.length);
    if (!ptr) fail('E_LIMIT', 'The compiler could not allocate that request.');
    new Uint8Array(wasm.memory.buffer, ptr, payload.length).set(payload);
    const result = wasm.request();
    // Read the new buffer after each call. Wasm memory may grow during evaluation.
    const reply = JSON.parse(decode.decode(new Uint8Array(wasm.memory.buffer, result, wasm.result_len())));
    if (!reply.ok) {
      const d = reply.error;
      fail(d?.code || 'E_RUNTIME', d?.message || 'The CRADLE request failed.', d);
    }
    return reply;
  }

  function openProject(module, project) {
    const wasm = new WebAssembly.Instance(module).exports;
    const checked = request(wasm, {method:'compile', files:project.files, repair:false});
    if (checked.revision !== project.revision) {
      fail('E_REVISION', 'The bundled source has changed. Rebuild the module.');
    }
    const names = publicNames(checked);
    if (names.length !== project.exports.length || names.some((n,i) => n !== project.exports[i])) {
      fail('E_EXPORT', 'The public functions differ from the checked source. Rebuild the module.');
    }
    return {wasm, names, checked};
  }

  function mismatch(path, expected, value) {
    const actual = value === null ? 'null' : Array.isArray(value) ? 'list'
      : typeof value === 'number' ? (Number.isFinite(value) ? 'number' : 'a non-finite number')
      : typeof value === 'string' ? 'text' : typeof value === 'boolean' ? 'bool' : typeof value;
    const message = "'" + path + "' needs " + expected + ', received ' + actual + '.';
    fail('E_INPUT', message, {code:'E_INPUT', message, path, expected, actual});
  }

  function scalar(value, name, type) {
    if (type === 'number' ? !Number.isFinite(value) : typeof value !== 'boolean') {
      mismatch(name, type, value);
    }
    return value;
  }

  // Check the entire input, including fields that the numeric kernel never
  // sees. Compile the checked layout to readers once. Each produces a fresh
  // immutable record or list. No JSON serialization is needed on a rerank.
  function snapshot(records, [name, type], rows) {
    let slots = 8_000_000, chars = 16 * MiB;
    function reserve(n) {
      if ((slots -= n) < 0) fail('E_LIMIT', 'Use a smaller set of nested records or lists.');
    }
    function reader(type, depth) {
      if (depth > 48 || typeof type !== 'string') fail('E_PACKAGE', 'Invalid ranking input layout.');
      if (type === 'number' || type === 'bool') return (v,path) => scalar(v,path,type);
      if (type === 'text') return (v,path) => {
        if (typeof v !== 'string') mismatch(path,type,v);
        if ((chars -= v.length) < 0) fail('E_LIMIT', 'The input contains too much text.');
        if (/[\uD800-\uDFFF]/u.test(v)) fail('E_INPUT', path + ' contains invalid Unicode.');
        return v;
      };
      if (type.endsWith('[]')) {
        const copy = reader(type.slice(0,-2),depth+1);
        return (v,path) => {
          if (!Array.isArray(v)) mismatch(path,type,v);
          if (v.length > 262144) fail('E_LIMIT', path + ' exceeds 262144 items.');
          reserve(v.length);
          const out = new Array(v.length);
          for (let i=0;i<out.length;i++) out[i] = copy(v[i],path+'['+i+']');
          return Object.freeze(out);
        };
      }
      const layout = records.get(type);
      if (!Array.isArray(layout)) fail('E_PACKAGE', 'Missing record layout for ' + type + '.');
      const fields = layout.map(f => [f.name,reader(f.type,depth+1)]);
      const known = new Set(layout.map(f => f.name));
      return (v,path) => {
        if (!object(v)) mismatch(path,type,v);
        reserve(fields.length);
        const keys = Reflect.ownKeys(v);
        if (keys.length > fields.length) {
          const extra = keys.find(k => !known.has(k));
          fail('E_INPUT', path + '.' + String(extra) + ' is not a field of ' + type + '.');
        }
        const out = {};
        for (const [field,copy] of fields) {
          if (!Object.hasOwn(v,field)) fail('E_INPUT', path + '.' + field + ' is missing.');
          const item = copy(v[field],path+'.'+field);
          if (field === '__proto__') Object.defineProperty(out,field,{value:item,enumerable:true});
          else out[field] = item;
        }
        return Object.freeze(out);
      };
    }
    return reader(type,0)(rows,name);
  }

  function rankingModule(input) {
    if (input instanceof WebAssembly.Module) return input;
    const code = bytes(input,runtimeLimit);
    try { return new WebAssembly.Module(code); }
    catch { fail('E_RUNTIME', 'Use the generated ranking Wasm from this compilation.'); }
  }

  /**
   * Run an eligible sortBy[Descending](...).take(k) on a frozen snapshot.
   * Studio supplies the checked compiler reply and its generated program bytes.
   * Each prepared call owns its own memory. Only compiled code can be shared.
   * Use invoke, trace or explainRow for the general interpreter and provenance.
   */
  function prepareRanking(checked, name, rows, moduleBytes) {
    const f = checked?.dataDefinitions?.find(x => x.name === name);
    if (!f || (f.kind !== 'pub' && f.kind !== 'tool')) {
      fail('E_PRIVATE', 'Choose an exported or exposed data function.');
    }
    publicNames(checked);
    const rank = f.ranking;
    if (!rank) fail('E_UNSUPPORTED', name + ' has no compiled ranking. Use invoke for this function.');
    const {take,offset,stride,columns,entry,input,capacity,keySpan} = rank;
    const records = new Map(checked.records.map(r => [r.name,r.fields]));
    const layout = records.get(input);
    const controls = f.inputs.slice(1).map(([key,type]) => [key,type]);
    if (rank.kind !== 'stableTop' || entry !== '$order.'+name || !Array.isArray(layout) ||
        f.inputs[0]?.[1] !== input+'[]' || f.type !== input+'[]' ||
        controls.length > 31 || controls.some(([,t]) => t !== 'number' && t !== 'bool') ||
        !Number.isInteger(take) || take < 1 || take > 64 || offset !== 16*take ||
        !Array.isArray(columns) || !columns.length || columns.length > 64 ||
        new Set(columns).size !== columns.length || stride !== 8*columns.length ||
        columns.some(key => !layout.some(f => f.name === key && (f.type === 'number' || f.type === 'bool'))) ||
        !Number.isInteger(capacity) || capacity < 1 || capacity > 262144 || offset+capacity*stride > 64*MiB) {
      fail('E_PACKAGE', 'The ranking layout does not match the checked signature.');
    }
    if (!Array.isArray(rows)) mismatch(f.inputs[0][0],f.inputs[0][1],rows);
    if (rows.length > capacity) fail('E_LIMIT', name + ' accepts up to ' + capacity + ' rows.');
    const module = rankingModule(moduleBytes);
    const revision = WebAssembly.Module.customSections(module,'cradle.rankingRevision');
    if (revision.length !== 1 || revision[0].byteLength !== 64 ||
        !new Uint8Array(revision[0]).every((v,i) => v === checked.revision.charCodeAt(i))) {
      fail('E_REVISION', 'The ranking code and checked source differ. Recompile the project.');
    }
    if (WebAssembly.Module.imports(module).some(i =>
        i.module !== 'math' || i.kind !== 'function' || !['sin','cos','exp','log','log10'].includes(i.name))) {
      fail('E_RUNTIME', 'Unexpected import in the ranking module.');
    }
    const api = new WebAssembly.Instance(module,{math:Math}).exports;
    const kernel = api[entry], memory = api.$rankingBuffer;
    if (!(memory instanceof WebAssembly.Memory) || typeof kernel !== 'function' ||
        kernel.length !== 1 + controls.length) {
      fail('E_RUNTIME', 'The generated program is missing the checked ranking buffer or entry point.');
    }
    const saved = snapshot(records,f.inputs[0],rows);
    const needed = offset + saved.length*stride;
    if (needed > memory.buffer.byteLength) {
      try { memory.grow(Math.ceil((needed-memory.buffer.byteLength)/65536)); }
      catch { fail('E_LIMIT', 'The ranking buffer cannot hold these rows.'); }
    }
    const view = new DataView(memory.buffer);
    let at = offset;
    for (const row of saved) {
      for (const column of columns) {
        view.setFloat64(at,Number(row[column]),true);
        at += 8;
      }
    }
    return (...args) => {
      if (args.length !== controls.length) fail('E_ARITY', name + ' expects ' + controls.length + ' controls after the rows.');
      for (let i=0;i<controls.length;i++) scalar(args[i],controls[i][0],controls[i][1]);
      const used = kernel(saved.length,...args);
      if (used === -1) {
        const message = name + ' produced a non-finite ranking key. Check the controls and divisors.';
        fail('E_NUMBER', message, {code:'E_NUMBER', message, symbol:name, project:f.project, span:keySpan});
      }
      if (used !== Math.min(saved.length,take)) fail('E_RUNTIME', 'Invalid row count from the ranking kernel.');
      const value = [], positions = [], keys = [];
      for (let i=0;i<used;i++) {
        const key = view.getFloat64(16*i,true), index = view.getUint32(16*i+8,true);
        if (!Number.isFinite(key) || index >= saved.length) fail('E_RUNTIME', 'Invalid ranked position or key.');
        value.push(saved[index]);
        positions.push(index);
        keys.push(key);
      }
      return {value,positions,keys};
    };
  }

  /** Instantiate one isolated project. Calls are synchronous after loading. */
  async function loadCradle(input) {
    const module = await WebAssembly.compile(bytes(input, runtimeLimit + payloadLimit + 64));
    const project = readProject(module);
    checkRuntime(module);
    const {wasm, names, checked} = openProject(module, project);
    const exported = new Set(names);
    let generated;
    function prepare(name,rows) {
      if (!exported.has(name)) fail('E_PRIVATE', 'Choose an exported or exposed data function.');
      if (!generated) {
        if (!wasm.module_ptr || !wasm.module_len) fail('E_UNSUPPORTED', 'This runtime cannot prepare rankings.');
        const ptr = wasm.module_ptr(), size = wasm.module_len();
        generated = rankingModule(new Uint8Array(wasm.memory.buffer,ptr,size));
      }
      return prepareRanking(checked,name,rows,generated);
    }
    function call(method, name, args, index) {
      if (!exported.has(name)) fail('E_PRIVATE', 'Choose an exported or exposed data function.');
      if (!object(args) && !Array.isArray(args)) fail('E_INPUT', 'Supply named arguments or a positional array.');
      const message = {method, name, args};
      if (method === 'explainRow') {
        if (!Number.isSafeInteger(index) || index < 0 || index > 0xffffffff) {
          fail('E_INDEX', 'Use a row index starting at zero.');
        }
        message.index = index;
      }
      return request(wasm, message);
    }
    const invoke = (name, args = []) => call('invoke', name, args).value;
    const trace = (name, args = []) => call('dataTrace', name, args);
    const explainRow = (name, args, index) => call('explainRow', name, args, index);
    const api = Object.create(null);
    for (const name of names) api[name] = (...args) => invoke(name, args);
    return Object.freeze({
      revision:project.revision, exports:Object.freeze(names), api:Object.freeze(api),
      invoke, trace, explainRow, prepare
    });
  }

  return {packageCradle, loadCradle, prepareRanking};
})();
