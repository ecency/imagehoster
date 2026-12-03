// Node 22.6+ strips TypeScript natively, so mocha's import() of a test file
// starts loading its ESM dependencies and then falls back to require() midway,
// which fails with ERR_REQUIRE_ESM_RACE_CONDITION. Leave .ts to ts-node there.
// Node 20 has no such flag and needs none.
const [major, minor] = process.versions.node.split('.').map(Number)
const stripsTypes = major > 22 || (major === 22 && minor >= 6)

// With node-option set, mocha builds the test process's Node flags from this
// list alone and drops any given on the command line, so pass a debugger flag
// (`mocha --inspect-brk ...`) through here.
const debuggerFlags = process.argv.slice(2)
    .filter((arg) => /^--(inspect(-brk|-wait|-port)?|debug-port)(=.*)?$/.test(arg))
    .map((arg) => arg.slice(2))

module.exports = stripsTypes ? {'node-option': ['no-experimental-strip-types', ...debuggerFlags]} : {}
