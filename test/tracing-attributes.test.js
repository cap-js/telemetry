// Use native fetch in CDS OQ so @opentelemetry/instrumentation-undici can see outbound calls
// (cds.env.remote.native_fetch = true), configured via the `native-fetch` profile in
// test/bookshop/.cdsrc.json, composed with `tracing-in-memory`.
const cds = require('@sap/cds')
const { expect, data, GET } = cds.test(__dirname + '/bookshop', '--profile', 'tracing-in-memory, native-fetch')
const http = require('http')
const otel = require('@opentelemetry/api')
const { asExternalClient, eventually } = require('./utils')

// The tracing-in-memory profile (see test/bookshop/.cdsrc.json) configures
// MyInMemorySpanExporter as the trace exporter. We read the captured ReadableSpan
// objects directly out of its shared buffer — no console spy, no provider-poking.
const { captured } = require('./bookshop/lib/MyInMemorySpanExporter')

beforeEach(async () => {
  // data.reset is itself heavily traced (it runs DELETEs + INSERTs for the seed data) —
  // run it first, THEN clear the buffer so the test only sees its own spans.
  await data.reset()
  captured.length = 0
})

// The DELETE case below wipes all Books. On HANA every file shares ONE HDI container
// (unlike sqlite's per-file in-memory DB), so leaving the seed data deleted breaks later
// files that read it (e.g. tracing.test.js GETs Books(252)). Restore it once we're done.
afterAll(() => data.reset())

// Returns all finished spans, optionally filtered by a predicate.
const spans = filter => (filter ? captured.filter(filter) : captured.slice())

describe('tracing attributes', () => {
  describe('server', () => {
    const BOOKS = '/odata/v4/catalog/Books'

    // The CAP request attributes land on the http instrumentation's SERVER span once the first CAP
    // span starts under it. The span is identified by a per-request correlation id header, which
    // CAP captures, so the lookup doesn't depend on the url attributes under test.
    const requestServerSpan = async (url, headers = {}) => {
      const id = cds.utils.uuid()
      const { status } = await asExternalClient(() => GET(url, { headers: { ...headers, 'x-correlation-id': id } }))
      expect(status).to.equal(200)
      let span
      await eventually(() => {
        span = captured.find(
          s => s.kind === otel.SpanKind.SERVER && s.attributes['http.request.header.x-correlation-id']?.[0] === id
        )
        expect(span, 'SERVER span for ' + url).to.exist
      })
      return span
    }

    test('credential-bearing request headers are masked', async () => {
      // Covers the cds.log.mask_headers defaults as well as the patterns telemetry always adds
      // (token, secret, api-key/apikey, session, password).
      const masked = {
        authorization: 'Bearer PLACEHOLDER',
        'proxy-authorization': 'Basic PLACEHOLDER',
        'x-api-key': 'PLACEHOLDER',
        apikey: 'PLACEHOLDER',
        'x-auth-token': 'PLACEHOLDER',
        'x-client-secret': 'PLACEHOLDER',
        'x-csrf-token': 'PLACEHOLDER',
        'x-session-id': 'PLACEHOLDER',
        'x-db-password': 'PLACEHOLDER'
      }
      const span = await requestServerSpan(BOOKS, { ...masked, 'x-custom-info': 'keep-me' })
      for (const name of Object.keys(masked)) {
        expect(span.attributes[`http.request.header.${name}`], name).to.equal('***')
      }
      // non-sensitive headers are still captured verbatim
      expect(span.attributes['http.request.header.x-custom-info']).to.deep.equal(['keep-me'])
      expect(JSON.stringify(span.attributes)).not.to.include('PLACEHOLDER')
    })

    test('query params are redacted as by the http instrumentation and url.full is not set', async () => {
      const span = await requestServerSpan(`${BOOKS}?$top=1&sig=SAS-SIG&X-Amz-Signature=AMZ-SIG`)
      // CAP must not overwrite the instrumentation's url.* with the raw (and mount-relative) request url
      expect(span.attributes['url.path']).to.equal(BOOKS)
      expect(span.attributes['url.query']).to.equal('%24top=1&sig=REDACTED&X-Amz-Signature=REDACTED')
      // url.full is a client span attribute in the HTTP semantic conventions
      expect(span.attributes).not.to.have.property('url.full')
      expect(JSON.stringify(span.attributes)).not.to.match(/SAS-SIG|AMZ-SIG/)
    })
  })

  describe('remote', () => {
    let server, port

    beforeAll(
      () =>
        new Promise(resolve => {
          server = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ value: [] }))
          })
          server.listen(0, () => {
            port = server.address().port
            resolve()
          })
        })
    )

    afterAll(() => new Promise(resolve => server.close(resolve)))

    test('HTTP client attributes are set on remote service span', async () => {
      // configure destination URL directly on credentials
      cds.env.requires.TestRemote = { kind: 'odata', credentials: { url: `http://localhost:${port}` } }
      const remote = await cds.connect.to('TestRemote')

      // no mock handler - let it make the actual HTTP call
      await remote.send({ method: 'GET', path: '/test' })

      // Find the HTTP client span (instrumented by OTel's http instrumentation)
      const httpSpan = spans(s => s.attributes['http.request.method'] === 'GET' && s.attributes['url.full'])
      expect(httpSpan.length).to.be.gte(1, 'expected an HTTP client span')
      const attrs = httpSpan[0].attributes
      expect(attrs).to.include({
        'http.request.method': 'GET',
        'http.response.status_code': 200,
        'url.full': `http://localhost:${port}/test`,
        'server.address': 'localhost',
        'server.port': port
      })
    })
  })

  describe('db', () => {
    const _db_spans = require('./_db_spans')

    // Filter out the high-level "db - …" CAP wrapper spans, keep only the @cap-js/<driver> ones
    // that carry the actual DB attributes.
    const dbSpans = () => spans(s => !s.name.startsWith('db'))

    const _match_db_spans = kind => {
      const got = dbSpans().map(s => ({ name: s.name, attributes: { ...s.attributes } }))
      for (const each of _db_spans[kind]) expect(got).to.containSubset([each])
    }

    test('no db.user or db.connection_string is exported', async () => {
      await SELECT.from('sap.capire.bookshop.Books')
      expect(dbSpans().length).to.be.gte(1)
      for (const s of dbSpans()) {
        expect(s.attributes).not.to.have.property('db.user')
        expect(s.attributes).not.to.have.property('db.connection_string')
      }
    })

    // Swaps credentials.url in place, which is only safe on sqlite: `database` wins over `url` there,
    // so the (fake) url is never used to connect. (cds.env must not be read at collection time,
    // hence the env var signal for HANA.)
    test.skipIf(process.env.TELEMETRY_TEST_HANA)('credentials in the db url are never exported', async () => {
      const trace = require('../lib/tracing/trace')
      const creds = cds.env.requires.db.credentials
      const original = { ...creds }
      const urls = [
        'postgres://dbuser:DB-SECRET@db.example:5432/app',
        'jdbc:sap://db.example:443?user=dbuser&password=DB-SECRET',
        '/var/data/db.sqlite',
        ':memory:'
      ]
      try {
        for (const url of urls) {
          Object.assign(creds, { database: ':memory:', url })
          trace.__dbAttributes = undefined //> static DB attributes are cached per tenant
          captured.length = 0
          await SELECT.from('sap.capire.bookshop.Books')
          expect(dbSpans().length, url).to.be.gte(1)
          for (const s of dbSpans()) expect(JSON.stringify(s.attributes), url).not.to.include('DB-SECRET')
          for (const s of dbSpans()) expect(s.attributes, url).not.to.have.property('db.connection_string')
        }
      } finally {
        for (const k of Object.keys(creds)) if (!(k in original)) delete creds[k]
        Object.assign(creds, original)
        trace.__dbAttributes = undefined
      }
    })

    test('SELECT', async () => {
      await SELECT.from('sap.capire.bookshop.Books').where('title !=', 'DUMMY')
      const rowCounts = dbSpans()
        .map(s => s.attributes['db.client.response.returned_rows'])
        .filter(v => v != null)
      expect(rowCounts).to.include(5)
      _match_db_spans('SELECT')
    })

    test('INSERT', async () => {
      await INSERT.into('sap.capire.bookshop.Books').entries([{ ID: 1 }, { ID: 2 }])
      const rowCounts = dbSpans()
        .map(s => s.attributes['db.client.response.returned_rows'])
        .filter(v => v != null)
      expect(rowCounts).to.include(2)
      // TODO
      // _match_db_spans('INSERT')
    })

    test('UPDATE', async () => {
      await UPDATE('sap.capire.bookshop.Books').set({ stock: 42 }).where('ID > 250')
      const rowCounts = dbSpans()
        .map(s => s.attributes['db.client.response.returned_rows'])
        .filter(v => v != null)
      expect(rowCounts).to.include(3)
      // TODO
      // _match_db_spans('UPDATE')
    })

    test('DELETE', async () => {
      await DELETE.from('sap.capire.bookshop.Books')
      const rowCounts = dbSpans()
        .map(s => s.attributes['db.client.response.returned_rows'])
        .filter(v => v != null)
      expect(rowCounts).to.include(0) // texts
      expect(rowCounts).to.include(5)
      // TODO
      // _match_db_spans('DELETE')
    })
  })
})
