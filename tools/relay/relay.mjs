#!/usr/bin/env node
import {parseArgs} from 'node:util'
import {Store} from './store.mjs'
import {selection,expect} from './files.mjs'
import {serve,stdio,follow} from './transport.mjs'

const usage=`Impulse Relay · saved source, connected history and MCP
node tools/relay/relay.mjs --store PRIVATE_FOLDER COMMAND [arguments]

  preview ID FOLDER [FILE ...]     Show candidate paths without connecting
  connect ID FOLDER [FILE ...]     Pin files, or use cradle.json's projects
  disconnect ID                    Remove a project and rotate access
  link CALLER DEPENDENCY           Declare a cross-project dependency
  unlink CALLER DEPENDENCY         Remove a declared dependency
  view                             Inspect the live workspace and recent history
  status [VERSION] | check         Read test evidence or rerun Cradle checks
  log [LIMIT]                      Show the most recent versions
  checkpoint NAME                  Pin saved files and test evidence
  outgoing FOLDER BASE HEAD        Check commit IDs with saved peers. Use new for BASE on first push
  compare FROM [TO]                Compare checkpoint names or version IDs
  context [VERSION] [--since ID]   Read saved files, tests and symbols
  source VERSION ID FILE           Read one source path in a version
  impact ID [QUALIFIED_SYMBOL]     List dependents, callers and tests
  import ID REF NAME               Read one Git revision into a checkpoint
  worktrees VERSION NEW_FOLDER A B [C ...]  Branch 2–10 agent worktrees from one copy
  record BASE COPY_FOLDER NAME     Capture edits on a fork of a checkpoint
  merge LEFT RIGHT NAME            Join two histories or return conflicts
  resolve NAME                     Read a pinned conflict review as JSON on stdin
  export VERSION NEW_FOLDER [--git]  Restore selected files to a new tree
  follow                           Track changes until stdin closes
  mcp                              Serve read-only MCP over stdio
  serve [--port N] [--interval MS] Serve SSE and MCP on IPv4 loopback

Use live for the most recent saved snapshot. All local stores contain source
history. Keep them outside your project and do not share their access files.`
process.umask(0o077)
const print=x=>process.stdout.write(JSON.stringify(x)+'\n')
async function main(){
  const {values:v,positionals:[op,...args]}=parseArgs({allowPositionals:true,options:{
    store:{type:'string'},port:{type:'string'},interval:{type:'string'},git:{type:'boolean'},
    parent:{type:'boolean'},since:{type:'string'},help:{type:'boolean',short:'h'}
  }})
  if(!op||v.help){console.log(usage);return}
  const db=new Store(v.store||process.env.IMPULSE_RELAY_HOME)
  const [a,b,c]=args
  let owned=false
  const interval=Number(v.interval??500),port=Number(v.port??0)
  try{
    expect(Number.isSafeInteger(port)&&(port===0||port>=1024&&port<=65535)&&Number.isSafeInteger(interval)&&interval>=100&&interval<=60000,
      'Choose port 0 or 1024–65535 and an interval from 100 to 60000 ms.')
    if(op==='view'){
      let problem='',entry
      try{entry=db.scan()}catch(e){problem=e.message}
      const {projects}=db.config()
      return print({problem,live:entry?db.status(entry):null,entries:db.history(150),
        selected:projects.map(({id,paths})=>({id,paths}))})
    }
    if(op==='preview'){
      const {id,paths}=selection(a,b,args.slice(2),db.directory)
      return print({id,paths})
    }
    if(op==='connect')return print(db.status(db.connect(a,b,args.slice(2))))
    if(op==='disconnect')return print(db.status(db.disconnect(a)))
    if(op==='link'||op==='unlink')return print(db.status(db.link(a,b,op==='unlink')))
    if(op==='outgoing')return print(db.outgoing(a,b,c))
    if(op==='log')return print({entries:db.history(a?Number(a):50)})
    if(op==='import')return print(db.status(db.scan({label:c,imported:{id:a,ref:b}})))
    // Historical queries must work offline. Resolve live aliases only after
    // a successful scan, including when used as an export or agent base.
    const ref=x=>x===undefined||x==='live'||x==='head'
    const current=op==='compare'||op==='merge'?ref(a)||ref(b):
      op==='context'?ref(a)||v.since!==undefined&&ref(v.since):
      op==='impact'||['status','source','export','record','worktrees'].includes(op)&&ref(a)
    if(current)db.scan()
    if(op==='worktrees')return print(db.worktrees(a,b,args.slice(2)))
    if(op==='record')return print(db.status(db.record(a,b,c)))
    if(op==='resolve'){
      expect(a&&!b&&!process.stdin.isTTY,'Pipe one reviewed JSON result to resolve NAME.')
      const chunks=[]
      let size=0
      for await(const chunk of process.stdin){
        expect((size+=chunk.length)<=32*1024*1024,'Review exceeds 32 MiB.')
        chunks.push(chunk)
      }
      let review
      try{review=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))}
      catch{throw Error('Send the review as valid UTF-8 JSON.')}
      return print(db.resolve(a,review))
    }
    if(op==='merge'){
      const report=db.merge(a,b,c)
      if(!report.created)process.exitCode=2
      return print(report)
    }
    if(op==='export'){
      expect(a&&b,'Choose a version and a new output folder.')
      return print(db.export(a,b,!!v.git))
    }
    if(op==='checkpoint'){
      expect(a,'Choose a checkpoint name.')
      return print(db.status(db.scan({label:a,recheck:true})))
    }
    if(op==='check')return print(db.status(db.scan({recheck:true})))
    if(op==='source'){
      expect(a&&b&&c,'Choose a version, project and file.')
      return print(db.context({revision:a,project:b,path:c}).files[0])
    }
    if(op==='follow'){follow(db,interval,print);owned=true;return}
    if(op==='mcp'){stdio(db,interval);owned=true;return}
    if(op==='serve'){
      const server=await serve(db,{port,interval,parent:v.parent,onChange:v.parent?print:null})
      owned=true
      print(server.info)
      return
    }
    if(['context','status','compare','impact'].includes(op)){
      if(op==='context')return print(db.context({revision:a,since:v.since}))
      if(op==='status')return print(db.status(db.read(a)))
      if(op==='impact')return print(db.affected({project:a,symbol:b}))
      expect(a,'Choose an earlier checkpoint.')
      return print(db.compare(a,b))
    }
    throw Error('Unknown command. Use --help.')
  }finally{if(!owned)db.close()}
}
main().catch(err=>{
  const message=err.code==='ENOENT'?'A selected folder, executable or source is missing.':err.stderr?'The Git operation failed. Check the chosen revision.':err.message
  process.stderr.write('Relay • '+message+'\n')
  process.exitCode=1
})
