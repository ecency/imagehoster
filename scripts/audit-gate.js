#!/usr/bin/env node
// Dependency audit gate for `make ci-test`.
//
// Fails on any high or critical advisory, dev dependencies included, unless
// scripts/audit-allowlist.json names it: by GHSA id, for that package, reached
// through that top-level dependency, with the reason it does not apply. Moderate
// and low advisories are counted, not gating. A new advisory, or a listed one
// reached through another dependency, fails until someone fixes or lists it.
//
// Anything that means the audit itself did not complete also fails: an error
// record, no summary, a summary that counts more high or critical findings than
// records were read, or an exit status that does not match the summary.

'use strict'

const {spawnSync} = require('child_process')
const path = require('path')

const GATING = new Set(['high', 'critical'])

// yarn v1 exits with one bit per severity its summary counts, and nothing else
// on a completed audit.
const SEVERITY_BITS = {info: 1, low: 2, moderate: 4, high: 8, critical: 16}

/**
 * Judge one `yarn audit --json` run. Returns `{ok, out, err}`: whether CI may
 * pass, and the lines to print to stdout and stderr. yarn writes advisories and
 * the summary to stdout but its error records to stderr, so both are read.
 */
function evaluate({stdout, stderr, status}, allowlist) {
    const out = []
    const err = []
    const fail = (...lines) => ({ok: false, out, err: err.concat(lines)})

    const unexplained = allowlist.filter((entry) => typeof entry.reason !== 'string' || !entry.reason.trim())
    if (unexplained.length > 0) {
        return fail(`audit gate: allowlist entries without a reason: ${ unexplained.map((e) => e.module).join(', ') }`)
    }

    const isAllowed = (advisory, via) => allowlist.some((entry) =>
        entry.module === advisory.module_name
        && entry.via === via
        && entry.ids.includes(advisory.github_advisory_id))

    const blocking = new Map()
    const allowed = new Set()
    const reported = new Set()
    const counts = {}
    const errors = []
    let summary

    const records = (text) => (text || '').split('\n').flatMap((line) => {
        if (!line.trim()) return []
        try {
            return [JSON.parse(line)]
        } catch (_) {
            return []
        }
    })

    for (const record of records(stderr).concat(records(stdout))) {
        if (record.type === 'error') errors.push(String(record.data))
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

    if (errors.length > 0) {
        return fail('audit gate: yarn audit reported an error:', ...errors.map((e) => `  ${ e }`))
    }
    if (!summary) {
        // No summary means yarn audit did not finish (registry down, bad lockfile):
        // that is not a clean audit.
        return fail('audit gate: yarn audit produced no summary')
    }

    // A summary without its counts would read as a clean audit.
    const vulnerabilities = summary.vulnerabilities
    const wellFormed = vulnerabilities && typeof vulnerabilities === 'object'
        && Object.keys(SEVERITY_BITS).every((severity) => Number.isInteger(vulnerabilities[severity]))
        && Number.isInteger(summary.totalDependencies)
    if (!wellFormed) {
        return fail(`audit gate: yarn audit summary has no severity counts: ${ JSON.stringify(summary) }`)
    }
    const expectedStatus = Object.keys(SEVERITY_BITS)
        .reduce((bits, severity) => (vulnerabilities[severity] ? bits | SEVERITY_BITS[severity] : bits), 0)
    if (status !== expectedStatus) {
        return fail(`audit gate: yarn audit exited ${ status }, its summary implies ${ expectedStatus }`)
    }

    // The summary is counted separately from the advisory records. If it reports
    // more high or critical findings than records were read, some went unchecked.
    for (const severity of GATING) {
        const summaryCount = vulnerabilities[severity] || 0
        if (summaryCount !== (counts[severity] || 0)) {
            return fail(`audit gate: summary reports ${ summaryCount } ${ severity }, `
                + `but ${ counts[severity] || 0 } advisory records were read`)
        }
    }

    out.push(`audit gate: ${ JSON.stringify(counts) } over ${ summary.totalDependencies } packages, `
        + `${ allowed.size } high advisories allowlisted`)
    const stale = allowlist.flatMap((entry) => entry.ids.filter((id) => !reported.has(id)))
    if (stale.length > 0) {
        out.push(`audit gate: no longer reported, remove from the allowlist: ${ stale.join(', ') }`)
    }
    if (blocking.size > 0) {
        err.push('audit gate: high or critical advisories not in scripts/audit-allowlist.json:')
        for (const [key, text] of blocking) err.push(`  ${ key }  ${ text }`)
        return {ok: false, out, err}
    }
    return {ok: true, out, err}
}

module.exports = {evaluate}

if (require.main === module) {
    const allowlist = require(path.join(__dirname, 'audit-allowlist.json')).allow
    const audit = spawnSync('yarn', ['audit', '--json'], {encoding: 'utf8', maxBuffer: 256 * 1024 * 1024})
    if (audit.error) {
        console.error(`audit gate: could not run yarn audit: ${ audit.error.message }`)
        process.exit(1)
    }
    const result = evaluate(audit, allowlist)
    for (const line of result.out) console.log(line)
    for (const line of result.err) console.error(line)
    if (!result.ok) {
        if (audit.stderr.trim()) console.error(audit.stderr.trim())
        process.exit(1)
    }
}
