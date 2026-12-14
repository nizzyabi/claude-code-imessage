const pageSize = 1500
const maxPages = 4
const omission = '\n\n… Reply for a shorter or more specific follow-up.'

export function formatText(input: string): string {
  let fenced = false
  return input.replace(/\r\n?/g, '\n').split('\n').flatMap(line => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced
      return []
    }
    if (fenced) return [line]
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)) return []
    if (/^\s*\|.*\|\s*$/.test(line)) return [line.trim().slice(1, -1).split('|').map(cell => cell.trim()).filter(Boolean).join(' · ')]
    return [line.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\*\*([^*]+)\*\*/g, '$1')]
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

function cutAt(value: string, limit: number): number {
  const prefix = value.slice(0, limit)
  for (const separator of ['\n\n', '\n', ' ']) {
    const boundary = prefix.lastIndexOf(separator)
    if (boundary >= limit * 0.5) return boundary
  }
  const tail = value.charCodeAt(limit - 1)
  return tail >= 0xd800 && tail <= 0xdbff ? limit - 1 : limit
}

export function chunkText(input: string): string[] {
  const chunks: string[] = []
  let remaining = formatText(input)
  while (remaining && chunks.length < maxPages) {
    if (remaining.length <= pageSize) {
      chunks.push(remaining)
      break
    }
    const last = chunks.length === maxPages - 1
    const offset = cutAt(remaining, pageSize - (last ? omission.length : 0))
    chunks.push(remaining.slice(0, offset).trimEnd() + (last ? omission : ''))
    remaining = remaining.slice(offset).trimStart()
  }
  return chunks
}
