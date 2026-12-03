// Node 22.6+ strips TypeScript natively, so mocha's import() of a test file
// starts loading its ESM dependencies and then falls back to require() midway,
// which fails with ERR_REQUIRE_ESM_RACE_CONDITION. Leave .ts to ts-node there.
// Node 20 has no such flag and needs none.
const [major, minor] = process.versions.node.split('.').map(Number)
const stripsTypes = major > 22 || (major === 22 && minor >= 6)

module.exports = stripsTypes ? {'node-option': ['no-experimental-strip-types']} : {}
