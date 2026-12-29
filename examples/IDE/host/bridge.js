// Shared protocol for the workbench module and the isolated compiler worker.
// Neither the project source nor output is evaluated as JavaScript.
function makeRuntime(module) {
  const api = new WebAssembly.Instance(module).exports
  const encoder = new TextEncoder(), decoder = new TextDecoder()
  function ask(request) {
    const bytes = encoder.encode(JSON.stringify(request))
    const ptr = api.input(bytes.length)
    if (!ptr) throw Error('The project exceeds the compiler input limit. Open a smaller project or a single source file.')
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
    const address = api.request()
    return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, address, api.result_len())))
  }
  function binary() {
    return new Uint8Array(api.memory.buffer, api.module_ptr(), api.module_len()).slice()
  }
  // Reserved linear memory belongs to this compiler instance. It is a
  // capacity reading, not a count of live application allocations.
  return { ask, binary, memoryBytes:()=>api.memory.buffer.byteLength }
}
// The cross-platform build runner shares this exact protocol.
if(typeof module!=='undefined'&&module.exports)module.exports={makeRuntime}
