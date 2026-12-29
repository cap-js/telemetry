const cds = require('@sap/cds')
const LOG = cds.log('telemetry')

const path = require('path')

const { ExportResultCode, hrTimeToMilliseconds } = require('@opentelemetry/core')
const {
  ATTR_URL_PATH,
  ATTR_CODE_FILE_PATH,
  ATTR_CODE_LINE_NUMBER,
  ATTR_CODE_COLUMN_NUMBER
} = require('@opentelemetry/semantic-conventions')

const _padded = v =>
  `${`${v}`.split('.')[0].padStart(3, ' ')}.${(`${v}`.split('.')[1] || '0').padEnd(2, '0').substring(0, 2)}`

const _span2line = (span, parentStartTime = 0) => {
  if (span.name.match(/^[A-Z]+ \/\${0,1}\w+$/)) return ''

  const start = parentStartTime ? hrTimeToMilliseconds(span.startTime) - hrTimeToMilliseconds(parentStartTime) : 0
  const duration = hrTimeToMilliseconds(span.duration)
  const end = start + duration

  let result = `\n  ${_padded(start)} → ${_padded(end)} = ${_padded(duration)} ms`

  let name = span.name
  if (name.match(/^[A-Z]+$/))
    name = name + ' ' + (span.attributes[ATTR_URL_PATH] || span.attributes['http.target'] || 'unknown')
  if (name.length > 80) name = name.substring(0, 79) + '…'

  result += '  ' + (span.___indent || '') + name

  // REVISIT: what is this for?
  if (span.attributes[ATTR_CODE_FILE_PATH] !== undefined) {
    if (
      path
        .normalize(span.attributes[ATTR_CODE_FILE_PATH])
        .match(new RegExp(path.normalize(cds.env._home).replaceAll('\\', '\\\\'), 'g')) &&
      !path.normalize(span.attributes[ATTR_CODE_FILE_PATH]).match(/node_modules/g)
    ) {
      result += `: .${path
        .normalize(span.attributes[ATTR_CODE_FILE_PATH])
        .substring(
          path.normalize(cds.env._home).length + 1,
          path.normalize(span.attributes[ATTR_CODE_FILE_PATH]).length
        )}:${span.attributes[ATTR_CODE_LINE_NUMBER]}:${span.attributes[ATTR_CODE_COLUMN_NUMBER]}`
    }
  }

  return result
}

const _span_sorter = (a, b) => {
  const d = hrTimeToMilliseconds(a.startTime) - hrTimeToMilliseconds(b.startTime)
  if (d !== 0) return d
  return hrTimeToMilliseconds(b.endTime) - hrTimeToMilliseconds(a.endTime) //> the one ending later should be printed first
}

const _list2tree = (span, spans, flat, indent) => {
  const spanId = span.spanContext().spanId
  const children = spans.filter(s => s.parentSpanContext?.spanId === spanId)
  if (children.length === 0) return
  children.sort(_span_sorter)
  for (const each of children) {
    each.___indent = indent + '  '
    flat.push(each)
    _list2tree(each, spans, flat, each.___indent)
  }
}

/**
 * This is implementation of {@link SpanExporter} that prints spans as single lines to the
 * console. This class can be used for diagnostic purposes.
 */
class ConsoleSpanExporter /* implements SpanExporter */ {
  _temporaryStorage = new Map()

  /**
   * Export spans.
   * @param spans
   * @param resultCallback
   */
  export(spans, resultCallback) {
    return this._sendSpans(spans, resultCallback)
  }

  /**
   * Shutdown the exporter.
   */
  shutdown() {
    this._sendSpans([])
    return Promise.resolve()
  }

  /**
   * Showing spans in console
   * @param spans
   * @param done
   */
  _sendSpans(spans, done) {
    for (const span of spans) {
      // a remote parent (e.g., from an incoming traceparent header) is not part of the local tree -> local root
      if (!span.parentSpanContext?.spanId || span.parentSpanContext.isRemote) {
        let toLog = 'elapsed times:'
        toLog += _span2line(span)
        const children = this._temporaryStorage.get(span.spanContext().traceId)
        if (children) {
          const ids = new Set(children.map(s => s.spanContext().spanId).filter(s => !!s))
          const reqs = children.filter(s => s.spanContext().spanId && !ids.has(s.parentSpanContext?.spanId))
          const flat = []
          reqs.sort(_span_sorter)
          for (const each of reqs) {
            each.___indent = '  '
            flat.push(each)
            _list2tree(each, children, flat, each.___indent)
          }
          for (const each of flat) toLog += _span2line(each, span.startTime)
          this._temporaryStorage.delete(span.spanContext().traceId)
        }
        LOG.info(toLog)
      } else {
        const result = this._temporaryStorage.get(span.spanContext().traceId)
        if (!result) this._temporaryStorage.set(span.spanContext().traceId, [span])
        else result.push(span)
      }
    }

    if (done) return done({ code: ExportResultCode.SUCCESS })
  }
}

module.exports = ConsoleSpanExporter
