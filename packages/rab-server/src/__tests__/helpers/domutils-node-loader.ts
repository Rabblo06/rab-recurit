/**
 * Test-only module mapping (jest.config.ts `moduleNameMapper`, rab-server and rab-worker): domutils >= 4 is published as
 * ESM only (GHSA-42h4-gpjh-8xhf and GHSA-67qx-9g9r-35qr are fixed in 4.1.0; no 3.x fix exists), and Jest 29's own
 * CommonJS module runtime cannot load an ES module. Its one consumer is htmlparser2 8 (html-to-text 9, used by
 * @react-email/render's `toPlainText` for every email's plain-text part), which `require`s it at load time. Production
 * needs no such step: that CommonJS `require('domutils')` is served by Node's require(esm) (Node >= 22.12; the image runs
 * Node 24), exactly like @react-pdf/renderer in the Worker (see rab-worker's react-pdf-node-loader.ts).
 *
 * Here the SAME, untransformed package is loaded by Node's real loader (not Jest's), resolved from htmlparser2's own
 * location, so the specs load exactly the copy production loads. `process.getBuiltinModule` is used because Jest replaces
 * the `module` builtin it hands to tests. html-to-text never calls domutils (it uses htmlparser2's `parseDocument`, which
 * builds the tree with domhandler, and dom-serializer); only htmlparser2's `DomUtils` re-export and `parseFeed` do.
 */
const nodeModule = process.getBuiltinModule('node:module') as typeof import('module');
const htmlparser2Entry = nodeModule.createRequire(__filename).resolve('htmlparser2');

export = nodeModule.createRequire(htmlparser2Entry)('domutils');
