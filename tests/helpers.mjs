import {execFileSync} from 'node:child_process'
import {resolve} from 'node:path'

export const binary=resolve('compiler/darwin-arm64/cradle')
export const native=process.platform==='darwin' && process.arch==='arm64'
export const run=(...args)=>{
  const command=native?[binary]:[process.execPath,'tools/compiler.cjs']
  return JSON.parse(execFileSync(command[0],[...command.slice(1),...args,'--json'],{encoding:'utf8'}))
}
