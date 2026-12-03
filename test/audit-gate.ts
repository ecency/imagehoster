import 'mocha'
import assert from 'assert'

const {evaluate} = require('../scripts/audit-gate')
const realAllowlist = require('../scripts/audit-allowlist.json').allow

const SEVERITY_BITS = {info: 1, low: 2, moderate: 4, high: 8, critical: 16}

interface Finding {id: string, module: string, path: string, severity: string}

function advisory(f: Finding) {
    return JSON.stringify({type: 'auditAdvisory', data: {
        resolution: {id: 1, path: f.path, dev: false},
        advisory: {github_advisory_id: f.id, module_name: f.module, severity: f.severity,
                   title: `${ f.module } problem`, patched_versions: '>=9.9.9'},
    }})
}

/** A yarn audit run as yarn v1 prints it: one record per path, then the summary, with the matching exit status. */
function run(findings: Finding[], opts: {stderr?: string[], summary?: any, status?: number} = {}) {
    const vulnerabilities: {[k: string]: number} = {info: 0, low: 0, moderate: 0, high: 0, critical: 0}
    for (const f of findings) vulnerabilities[f.severity] = (vulnerabilities[f.severity] || 0) + 1
    const summary = opts.summary !== undefined ? opts.summary : {vulnerabilities, totalDependencies: 10}
    const status = opts.status !== undefined ? opts.status : Object.keys(vulnerabilities)
        .reduce((bits, s) => (vulnerabilities[s] ? bits | SEVERITY_BITS[s] : bits), 0)
    const lines = findings.map(advisory)
    if (summary) lines.push(JSON.stringify({type: 'auditSummary', data: summary}))
    return {stdout: lines.join('\n') + '\n', stderr: (opts.stderr || []).join('\n'), status}
}

const ALLOW = [{module: 'tar', via: 'node-gyp', reason: 'build time only', ids: ['GHSA-tar1']}]
const TAR = {id: 'GHSA-tar1', module: 'tar', path: 'node-gyp>tar', severity: 'high'}

function judge(r: {stdout: string, stderr: string, status: number}, allowlist: any[] = ALLOW) {
    return evaluate(r, allowlist)
}

describe('audit gate', function() {
    it('passes a clean audit', function() {
        assert.equal(judge(run([])).ok, true)
    })

    it('passes an allowlisted high advisory, on every path it is reported through', function() {
        const r = run([TAR, {...TAR, path: 'node-gyp>make-fetch-happen>cacache>tar'}])
        assert.equal(judge(r).ok, true)
    })

    it('passes moderate and low advisories without listing them', function() {
        const r = run([{id: 'GHSA-m', module: 'x', path: 'x', severity: 'moderate'},
                       {id: 'GHSA-l', module: 'y', path: 'y', severity: 'low'}])
        assert.equal(judge(r).ok, true)
    })

    it('fails a high advisory that is not listed', function() {
        const result = judge(run([{id: 'GHSA-new', module: 'tar', path: 'node-gyp>tar', severity: 'high'}]))
        assert.equal(result.ok, false)
        assert.ok(result.err.some((l: string) => l.includes('GHSA-new')))
    })

    it('fails a critical advisory that is not listed', function() {
        assert.equal(judge(run([{id: 'GHSA-c', module: 'z', path: 'z', severity: 'critical'}])).ok, false)
    })

    it('fails a listed id reached through another top-level dependency', function() {
        const result = judge(run([TAR, {...TAR, path: 'nyc>tar'}]))
        assert.equal(result.ok, false)
        assert.ok(result.err.some((l: string) => l.includes('via nyc')))
    })

    it('fails a listed id reported for another package', function() {
        assert.equal(judge(run([{...TAR, module: 'minimatch', path: 'node-gyp>minimatch'}])).ok, false)
    })

    it('fails when there is no summary', function() {
        const result = judge(run([TAR], {summary: null}))
        assert.equal(result.ok, false)
        assert.ok(result.err.some((l: string) => l.includes('no summary')))
    })

    it('fails when the summary counts more high findings than records were read', function() {
        const r = run([], {summary: {vulnerabilities: {info: 0, low: 0, moderate: 0, high: 1, critical: 0},
                                     totalDependencies: 10}, status: 8})
        assert.equal(judge(r).ok, false)
    })

    it('fails a summary without its severity counts', function() {
        assert.equal(judge(run([], {summary: {}, status: 0})).ok, false)
        assert.equal(judge(run([], {summary: {vulnerabilities: {}, totalDependencies: 10}, status: 0})).ok, false)
        assert.equal(judge(run([], {summary: {vulnerabilities: {info: 0, low: 0, moderate: 0, high: 0, critical: 0}},
                                    status: 0})).ok, false)
    })

    it('fails on an error record even when the summary and records agree', function() {
        // yarn's JSON reporter writes error records to stderr.
        const r = run([TAR], {stderr: [JSON.stringify({type: 'error', data: 'request failed'})]})
        const result = judge(r)
        assert.equal(result.ok, false)
        assert.ok(result.err.some((l: string) => l.includes('request failed')))
    })

    it('fails when the exit status does not match the summary', function() {
        // yarn v1 exits 1 on an error, which no clean summary of these findings implies.
        assert.equal(judge(run([TAR], {status: 1})).ok, false)
        assert.equal(judge(run([], {status: 1})).ok, false)
    })

    it('fails on an error record when an info-only summary makes exit status 1 look right', function() {
        const info = {id: 'GHSA-i', module: 'w', path: 'w', severity: 'info'}
        assert.equal(judge(run([info])).ok, true)
        const r = run([info], {stderr: [JSON.stringify({type: 'error', data: 'request failed'})]})
        assert.equal(r.status, 1)
        assert.equal(judge(r).ok, false)
    })

    it('fails an allowlist entry without a reason', function() {
        assert.equal(judge(run([TAR]), [{...ALLOW[0], reason: ' '}]).ok, false)
        assert.equal(judge(run([TAR]), [{...ALLOW[0], reason: undefined}]).ok, false)
    })

    it('reports a listed id that is no longer reported, without failing', function() {
        const result = judge(run([]), [{...ALLOW[0], ids: ['GHSA-tar1', 'GHSA-gone']}])
        assert.equal(result.ok, true)
        assert.ok(result.out.some((l: string) => l.includes('GHSA-gone') && l.includes('GHSA-tar1')))
    })

    it('keeps the committed allowlist well formed', function() {
        for (const entry of realAllowlist) {
            assert.equal(typeof entry.module, 'string')
            assert.equal(typeof entry.via, 'string')
            assert.ok(entry.reason.trim().length > 0)
            assert.ok(entry.ids.length > 0 && entry.ids.every((id: string) => /^GHSA-[\w-]+$/.test(id)))
        }
    })
})
