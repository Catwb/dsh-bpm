#!/usr/bin/env node
/**
 * Check every Tool definition this plugin registers for strings that a strict
 * provider will reject.
 *
 * Background: a bare double quote inside a parameter description passes silently
 * on a lenient provider and fails the ENTIRE turn on a strict one, so the defect
 * only appears for some users. Newlines and tabs in descriptions fail the same
 * way. The plugin is registered here against a fake context so the definitions
 * can be inspected without a Harness.
 *
 * Usage: node tools/check-schema.mjs
 */

import { apply } from '../index.js'

const captured = []
const noop = () => {}
const fake = {
  tools: {
    register(definition) {
      captured.push(definition)
      return noop
    },
  },
  get: () => undefined,
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : noop
  },
  on: () => noop,
  logger: { info: noop, warn: noop, error: noop, debug: noop },
}

// The plugin logs one line on activation; keep the check output clean.
const realLog = console.log
console.log = noop
try {
  apply(fake, null)
} finally {
  console.log = realLog
}

if (captured.length === 0) {
  console.error('no tool was registered — the fake context is not compatible with index.js')
  process.exit(2)
}

const problems = []
const walk = (value, path) => {
  if (typeof value === 'string') {
    if (value.includes('"')) problems.push(path + ': bare double quote')
    if (value.includes('\\')) problems.push(path + ': backslash')
    if (/[\r\n\t]/.test(value)) problems.push(path + ': newline or tab')
    if (value.length > 4096) problems.push(path + ': longer than 4096 characters')
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, path + '[' + index + ']'))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) walk(value[key], path + '.' + key)
  }
}

for (const definition of captured) {
  const base = definition.name
  walk(definition.description, base + '.description')
  walk(definition.parameters, base + '.parameters')
  if (definition.output !== undefined) walk(definition.output.schema, base + '.output.schema')
  // A tool without a declared output fails registration on current DSH.
  if (definition.output === undefined || definition.output.schema === undefined) {
    problems.push(base + ': missing output.schema')
  }
  if (typeof definition.execute !== 'function') problems.push(base + ': missing execute()')
}

console.log('checked ' + captured.length + ' tool definition(s): ' + captured.map((d) => d.name).join(', '))
if (problems.length === 0) {
  console.log('OK — no string a strict provider would reject')
  process.exit(0)
}
console.error('\n' + problems.length + ' problem(s):')
for (const problem of problems) console.error('  ' + problem)
process.exit(1)
