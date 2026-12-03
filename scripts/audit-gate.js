#!/usr/bin/env node
// Dependency audit gate for `make ci-test`.
//
// Fails on any high or critical advisory, dev dependencies included, unless
// scripts/audit-allowlist.json names it: by GHSA id, for that package, reached
// through that top-level dependency, with the reason it does not apply. Moderate
// and low advisories are counted, not gating. A new advisory, or a listed one
// reached through another dependency, fails until someone fixes or lists it.

'use strict'

const {spawnSync} = require('child_process')
const path = require('path')

const GATING = new Set(['high', 'critical'])

const allowlist = require(path.join(__dirname, 'audit-allowlist.json')).allow

const unexplained = allowlist.filter((entry) => typeof entry.reason !== 'string' || !entry.reason.trim())
if (unexplained.length > 0) {
    console.error(`audit gate: allowlist entries without a reason: ${ unexplained.map((e) => e.module).join(', ') }`)
    process.exit(1)
}

function isAllowed(advisory, via) {
    return allowlist.some((entry) =>
        entry.module === advisory.module_name
        && entry.via === via
        && entry.ids.includes(advisory.github_advisory_id))
}

const audit = spawnSync('yarn', ['audit', '--json'], {encoding: 'utf8', maxBuffer: 256 * 1024 * 1024})
if (audit.error) {
    console.error(`audit gate: could not run yarn audit: ${ audit.error.message }`)
    process.exit(1)
}

const blocking = new Map()
const allowed = new Set()
const reported = new Set()
const counts = {}
let summary

for (const line of audit.stdout.split('\n')) {
    if (!line.trim()) continue
    let record
    try {
        record = JSON.parse(line)
    } catch (_) {
        continue
    }
    if (record.type === 'auditSummary') summary = record.data
    if (record.type !== 'auditAdvisory') continue

    const {advisory, resolution} = record.data
    const via = resolution.path.split('>')[0]
    counts[advisory.severity] = (counts[advisory.severity] || 0) + 1
    reported.add(advisory.github_advisory_id)
    if (!GATING.has(advisory.severity)) continue

    if (isAllowed(advisory, via)) {
        allowed.add(advisory.github_advisory_id)
    } else {
        const key = `${ advisory.github_advisory_id } ${ advisory.module_name } via ${ via }`
        blocking.set(key, `${ advisory.severity }: ${ advisory.title } (patched: ${ advisory.patched_versions })`)
    }
}

if (!summary) {
    // No summary means yarn audit did not finish (registry down, bad lockfile):
    // that is not a clean audit.
    console.error('audit gate: yarn audit produced no summary')
    console.error(audit.stderr.trim())
    process.exit(1)
}

// The summary is counted separately from the advisory records. If it reports
// more high or critical findings than records were read, some went unchecked.
for (const severity of GATING) {
    const summaryCount = (summary.vulnerabilities && summary.vulnerabilities[severity]) || 0
    if (summaryCount !== (counts[severity] || 0)) {
        console.error(`audit gate: summary reports ${ summaryCount } ${ severity }, `
            + `but ${ counts[severity] || 0 } advisory records were read`)
        process.exit(1)
    }
}

const stale = allowlist.flatMap((entry) => entry.ids.filter((id) => !reported.has(id)))

console.log(`audit gate: ${ JSON.stringify(counts) } over ${ summary.totalDependencies } packages, `
    + `${ allowed.size } high advisories allowlisted`)
if (stale.length > 0) {
    console.log(`audit gate: no longer reported, remove from the allowlist: ${ stale.join(', ') }`)
}
if (blocking.size > 0) {
    console.error('audit gate: high or critical advisories not in scripts/audit-allowlist.json:')
    for (const [key, text] of blocking) console.error(`  ${ key }  ${ text }`)
    process.exit(1)
}
