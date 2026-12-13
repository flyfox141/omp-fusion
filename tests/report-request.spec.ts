import { expect, it } from 'vitest'
import { reportRequest } from '../src/report-request.js'

const report = {
  type: 'object', required: ['summary', 'status', 'unresolved'],
  properties: { summary: { type: 'string' }, status: { type: 'string' }, unresolved: { type: 'array', items: { type: 'string' } } },
}
const parameters = { type: 'object', additionalProperties: false, required: [], properties: { type: { type: 'string' }, data: { anyOf: [report, { type: 'string' }] }, error: { type: 'string' } } }
const native = { type: 'function', function: { name: 'yield', parameters } }
const read = { type: 'function', function: { name: 'read', parameters } }

it('offers a complete native report without an error-only alternative and leaves shared tools intact', () => {
  const payload = { tools: [read, native], model: 'devin/swe-2' }
  const result = reportRequest(payload) as typeof payload
  expect(result.tools[1].function.parameters).toEqual({ type: 'object', additionalProperties: false, required: ['data'], properties: { data: report } })
  expect(result.tools[0]).toBe(read)
  // The original registry entry is untouched: the host still understands aborted yields.
  expect(native.function.parameters.properties.error.type).toBe('string')
  expect(native.function.parameters.properties.type).toEqual({ type: 'string' })
  expect(native.function.parameters.required).toEqual([])
})

it.each(['parameters', 'input_schema', 'jsonSchemaString'])('offers a single report in provider field %s', field => {
  const original = field === 'jsonSchemaString' ? JSON.stringify(parameters) : parameters
  const tool = { name: 'yield', [field]: original }
  const body = { tools: [read, tool] }
  const result = reportRequest(body) as { tools: Record<string, unknown>[] }
  const value = result.tools[1]![field]
  expect(field === 'jsonSchemaString' ? JSON.parse(value as string) : value).toEqual({
    type: 'object', additionalProperties: false, required: ['data'], properties: { data: report },
  })
  expect(tool[field]).toBe(original)
  expect(result.tools[0]).toBe(read)
})

it('ignores unrelated serialized schemas and finds the report inside a nullable union', () => {
  expect(reportRequest({ tools: [{ name: 'yield', jsonSchemaString: 'invalid' }] })).toBeUndefined()
  const schema = { ...parameters, properties: { ...parameters.properties, data: { anyOf: [{ type: 'null' }, parameters.properties.data] } } }
  const result = reportRequest({ tools: [{ name: 'yield', parameters: schema }] }) as { tools: { parameters: unknown }[] }
  expect(result.tools[0]?.parameters).toMatchObject({ properties: { data: report }, required: ['data'] })
})

it('passes through other tools, work pools and unrecognized provider shapes', () => {
  for (const payload of [{ tools: [read] }, { tools: [{ function: { name: 'yield', parameters: { properties: { key: {}, data: report } } } }] }, { tools: [{}] }, {}]) {
    expect(reportRequest(payload)).toBeUndefined()
  }
})
