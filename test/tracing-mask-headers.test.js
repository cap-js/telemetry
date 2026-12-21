// A custom cds.log.mask_headers replaces the cds defaults (authorization, cookie), see the
// `custom-mask-headers` profile in test/bookshop/.cdsrc.json. Credentials must stay masked regardless.
const cds = require('@sap/cds')
const { expect, GET } = cds.test(__dirname + '/bookshop', '--profile', 'tracing-in-memory, custom-mask-headers')
const otel = require('@opentelemetry/api')
const { asExternalClient, eventually } = require('./utils')

const { captured } = require('./bookshop/lib/MyInMemorySpanExporter')

describe('tracing mask headers with custom cds.log.mask_headers', () => {
  test('authorization and cookie headers are still masked', async () => {
    expect(cds.env.log.mask_headers).to.deep.equal(['/x-custom/i'])

    const masked = {
      authorization: 'Bearer PLACEHOLDER',
      'proxy-authorization': 'Basic PLACEHOLDER',
      cookie: 'sid=PLACEHOLDER',
      'x-custom-info': 'PLACEHOLDER', //> matched only by the custom pattern
      'x-custom-secret-info': 'PLACEHOLDER', //> matched by both the custom and the always-on patterns
      'x-api_key': 'PLACEHOLDER', //> underscore variant of api-key
      'x-auth-token': 'PLACEHOLDER', //> matched by the always-on patterns
      mysapsso2: 'PLACEHOLDER', //> SAP logon/reentrance ticket sent as a header
      'sap-connectivity-authentication': 'Bearer PLACEHOLDER' //> principal propagation via the connectivity proxy
    }
    const id = cds.utils.uuid()
    const headers = { ...masked, 'x-correlation-id': id, 'x-plain': 'keep-me' }
    const { status } = await asExternalClient(() => GET('/odata/v4/catalog/Books', { headers }))
    expect(status).to.equal(200)

    let span
    await eventually(() => {
      span = captured.find(
        s => s.kind === otel.SpanKind.SERVER && s.attributes['http.request.header.x-correlation-id']?.[0] === id
      )
      expect(span, 'SERVER span').to.exist
    })

    for (const name of Object.keys(masked)) {
      expect(span.attributes[`http.request.header.${name}`], name).to.equal('***')
    }
    expect(span.attributes['http.request.header.x-plain']).to.deep.equal(['keep-me'])
    expect(JSON.stringify(span.attributes)).not.to.include('PLACEHOLDER')
  })
})
