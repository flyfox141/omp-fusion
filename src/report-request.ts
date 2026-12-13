type Schema = { properties?: Record<string, unknown>; anyOf?: Schema[] }
type Definition = { name?: string; parameters?: Schema; input_schema?: Schema; jsonSchemaString?: string }

/** Chat Completions nests the function. Responses, Anthropic and Devin put it on the tool.
 * Change only the outgoing Fusion yield. The host still handles real aborts and rejections. */
export function reportRequest(payload: unknown): unknown {
  const body = payload as { tools?: (Definition & { function?: Definition })[] }
  if (!Array.isArray(body?.tools)) return undefined
  const index = body.tools.findIndex(tool => (tool?.function ?? tool)?.name === 'yield')
  if (index < 0) return undefined
  const tool = body.tools[index]!
  const fn = tool.function ?? tool
  const key = fn.jsonSchemaString !== undefined ? 'jsonSchemaString' : fn.input_schema ? 'input_schema' : 'parameters'
  let schema: Schema | undefined
  if (key === 'jsonSchemaString') {
    try { schema = JSON.parse(fn.jsonSchemaString!) } catch { return undefined }
  } else schema = fn[key]
  const fields = schema?.properties
  if (!fields || 'key' in fields || !('error' in fields)) return undefined
  const report = reportMember(fields.data as Schema | undefined)
  if (!report) return undefined
  const parameters = { ...schema, required: ['data'], properties: { data: report } }
  const narrowed = { ...fn, [key]: key === 'jsonSchemaString' ? JSON.stringify(parameters) : parameters }
  const tools = body.tools.slice()
  tools[index] = tool.function ? { ...tool, function: narrowed } : narrowed
  return { ...body, tools }
}

/** Strict providers may wrap the host's whole-report and incremental branches in a nullable union. */
function reportMember(schema: Schema | undefined): Schema | undefined {
  const fields = schema?.properties
  if (fields && 'summary' in fields && 'status' in fields && 'unresolved' in fields) return schema
  if (Array.isArray(schema?.anyOf)) for (const branch of schema.anyOf) {
    const report = reportMember(branch)
    if (report) return report
  }
}
