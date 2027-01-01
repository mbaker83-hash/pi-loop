/**
 * Pure parsing helpers: interval/duration grammar, stop-time forms, loop id
 * slug rules, and the `/loop` command grammar.
 */

export const MIN_INTERVAL_MS = 60_000
export const MAX_LOOP_ID_LENGTH = 64
export const MAX_SLUG_LENGTH = 32
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingLevelName = (typeof THINKING_LEVELS)[number]

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
}

/**
 * Parses a positive duration such as `30m`, `2h`, `24h`, `1d`, `1w` (single
 * letter unit, case-insensitive, optional spaces). Returns milliseconds or
 * null when invalid or overflowing a safe integer.
 */
export function parseDurationMs(text: string): number | null {
  const match = /^(\d+)\s*([smhdw])$/i.exec(text.trim())
  if (!match) return null
  const amount = Number(match[1])
  const unit = UNIT_MS[match[2].toLowerCase()]
  if (!Number.isSafeInteger(amount) || amount <= 0 || unit === undefined) return null
  const ms = amount * unit
  if (!Number.isSafeInteger(ms) || ms <= 0) return null
  return ms
}

/**
 * Parses a loop interval: an integer plus unit `s|m|h|d|w`, at least 60
 * seconds. Returns milliseconds or null when invalid.
 */
export function parseInterval(text: string): number | null {
  const ms = parseDurationMs(text)
  if (ms === null || ms < MIN_INTERVAL_MS) return null
  return ms
}

export function invalidIntervalMessage(text: string): string {
  return `Invalid interval "${text}" — use a whole number with unit s/m/h/d/w (e.g. 30m, 2h, 1d), minimum 60s.`
}

/** Compact human form of an interval: largest exact unit among w/d/h/m, else seconds. */
export function formatInterval(ms: number): string {
  if (ms > 0 && Number.isFinite(ms)) {
    for (const unit of ['w', 'd', 'h', 'm'] as const) {
      const size = UNIT_MS[unit]
      if (ms % size === 0 && ms >= size) return `${ms / size}${unit}`
    }
    return `${Math.max(0, Math.round(ms / 1000))}s`
  }
  return `${Math.round(ms)}ms`
}

/** Valid loop id: starts alphanumeric, then alphanumerics, `_` or `-`, max 64 chars. */
export function isValidLoopId(id: string): boolean {
  return id.length > 0 && id.length <= MAX_LOOP_ID_LENGTH && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)
}

/** Slug a loop name: lowercase, `[a-z0-9-]`, collapsed hyphens, max 32 chars. */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, '')
}

export type IdResult = { ok: true; id: string } | { ok: false; error: string }

/**
 * Generates a unique loop id: slug of `name` when given (duplicates rejected),
 * otherwise the next free `loop-<n>`.
 */
export function generateLoopId(existingIds: Iterable<string>, name?: string): IdResult {
  const existing = new Set(existingIds)
  if (name !== undefined) {
    const slug = slugify(name)
    if (!slug) return { ok: false, error: `Name "${name}" does not produce a valid loop id.` }
    if (!isValidLoopId(slug)) {
      return { ok: false, error: `Name "${name}" produces an invalid loop id "${slug}".` }
    }
    if (existing.has(slug)) return { ok: false, error: `Loop "${slug}" already exists.` }
    return { ok: true, id: slug }
  }
  for (let n = 1; n <= Number.MAX_SAFE_INTEGER; n++) {
    const id = `loop-${n}`
    if (!existing.has(id)) return { ok: true, id }
  }
  return { ok: false, error: 'No free loop id available.' }
}

/**
 * Parses a stop time in one of three forms:
 * - absolute ISO-8601 datetime (`2027-01-02T14:15`)
 * - local `HH:MM` — today if still in the future, else tomorrow
 * - relative duration (`+24h`, `24h`)
 * Returns epoch milliseconds or null.
 */
export function parseStopAt(when: string, now: number): number | null {
  const trimmed = when.trim()
  if (!trimmed) return null

  const local = /^(\d{1,2}):(\d{2})$/.exec(trimmed)
  if (local) {
    const hours = Number(local[1])
    const minutes = Number(local[2])
    if (hours > 23 || minutes > 59) return null
    const candidate = new Date(now)
    candidate.setHours(hours, minutes, 0, 0)
    if (candidate.getTime() <= now) candidate.setDate(candidate.getDate() + 1)
    return candidate.getTime()
  }

  const relativeText = trimmed.startsWith('+') ? trimmed.slice(1) : trimmed
  const duration = parseDurationMs(relativeText)
  if (duration !== null) return now + duration

  const iso =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(
      trimmed,
    )
  if (iso) {
    const year = Number(iso[1])
    const month = Number(iso[2])
    const day = Number(iso[3])
    const hours = Number(iso[4])
    const minutes = Number(iso[5])
    const seconds = Number(iso[6] ?? '0')
    const millis = Number((iso[7] ?? '0').padEnd(3, '0'))
    const zone = iso[8]
    if (month < 1 || month > 12) return null
    if (day < 1 || day > daysInMonth(year, month)) return null
    if (hours > 23 || minutes > 59 || seconds > 59) return null
    if (zone === undefined) {
      const date = new Date(year, month - 1, day, hours, minutes, seconds, millis)
      if (
        date.getFullYear() !== year ||
        date.getMonth() !== month - 1 ||
        date.getDate() !== day ||
        date.getHours() !== hours ||
        date.getMinutes() !== minutes ||
        date.getSeconds() !== seconds ||
        date.getMilliseconds() !== millis
      ) {
        return null
      }
      return date.getTime()
    }
    // Calendar fields are already validated above, so Date.parse cannot
    // silently normalize an impossible date such as February 30.
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
    return leap ? 29 : 28
  }
  const lengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return lengths[month - 1] ?? 0
}

export interface AddLoopInput {
  interval: string
  prompt: string
  name?: string
  model?: string
  thinking?: ThinkingLevelName
  extensions?: string[]
  maxIterations?: number
  stopAt?: string
  stopAfter?: string
}

export type LoopCommand =
  | { action: 'list' }
  | { action: 'add'; input: AddLoopInput }
  | { action: 'stop'; id: string }
  | { action: 'run'; id: string }
  | { action: 'history'; id?: string }
  | { action: 'clear' }
  | { action: 'help' }
  | { action: 'error'; message: string }

interface Token {
  value: string
  start: number
  end: number
}

function tokenize(text: string): { ok: true; tokens: Token[] } | { ok: false; error: string } {
  const tokens: Token[] = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++
    if (i >= text.length) break
    const start = i
    const quote = text[i]
    if (quote === '"' || quote === "'") {
      i++
      let value = ''
      while (i < text.length && text[i] !== quote) {
        value += text[i]
        i++
      }
      if (i >= text.length) return { ok: false, error: 'Unterminated quote in /loop arguments.' }
      i++
      tokens.push({ value, start, end: i })
      continue
    }
    let value = ''
    while (i < text.length && !/\s/.test(text[i])) {
      value += text[i]
      i++
    }
    tokens.push({ value, start, end: i })
  }
  return { ok: true, tokens }
}

const FLAG_ALIASES: Record<string, keyof AddLoopInput | 'iterations'> = {
  '--name': 'name',
  '--model': 'model',
  '--thinking': 'thinking',
  '--extensions': 'extensions',
  '--iterations': 'maxIterations',
  '--max-iterations': 'maxIterations',
  '--stop-at': 'stopAt',
  '--stop-after': 'stopAfter',
}

const ADD_FLAG_KEYS = new Set([
  'name',
  'model',
  'thinking',
  'extensions',
  'maxIterations',
  'stopAt',
  'stopAfter',
])

function isWhitespace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char)
}

function skipWhitespace(text: string, index: number): number {
  let i = index
  while (i < text.length && isWhitespace(text[i])) i++
  return i
}

function parseAdd(rest: string, now: number): LoopCommand {
  let i = skipWhitespace(rest, 0)
  if (i >= rest.length) {
    return { action: 'error', message: 'Usage: /loop add <interval> [flags] <prompt>' }
  }
  if (rest.startsWith('--', i)) {
    return { action: 'error', message: 'Expected an interval after /loop add (e.g. 30m).' }
  }

  // Interval: first whitespace-delimited chunk; "30 m" (digits + spaced single
  // letter unit) is combined so optional spacing matches parseInterval.
  let intervalEnd = i
  while (intervalEnd < rest.length && !isWhitespace(rest[intervalEnd])) intervalEnd++
  let intervalText = rest.slice(i, intervalEnd)
  if (/^\d+$/.test(intervalText)) {
    const unitStart = skipWhitespace(rest, intervalEnd)
    if (
      unitStart < rest.length &&
      /^[smhdw]$/i.test(rest[unitStart] ?? '') &&
      (unitStart + 1 === rest.length || isWhitespace(rest[unitStart + 1]))
    ) {
      intervalText = rest.slice(i, unitStart + 1)
      intervalEnd = unitStart + 1
    }
  }
  if (parseInterval(intervalText) === null) {
    return { action: 'error', message: invalidIntervalMessage(intervalText) }
  }

  // Flags are scanned only until the prompt starts; from there the remaining
  // argument text is the prompt verbatim (quotes, `@`, `--`-looking text and
  // all are kept exactly as typed).
  const flags: Record<string, string> = {}
  i = skipWhitespace(rest, intervalEnd)
  let promptStart: number | undefined
  while (i < rest.length) {
    if (!rest.startsWith('--', i)) {
      promptStart = i
      break
    }
    let tokenEnd = i
    while (tokenEnd < rest.length && !isWhitespace(rest[tokenEnd]) && rest[tokenEnd] !== '=') {
      tokenEnd++
    }
    const token = rest.slice(i, tokenEnd)
    if (token === '--') {
      promptStart = skipWhitespace(rest, tokenEnd)
      break
    }
    const flagName = token
    let inlineValue: string | undefined
    let nextIndex = tokenEnd
    if (rest[tokenEnd] === '=') {
      const valueStart = tokenEnd + 1
      const quote = rest[valueStart]
      if (quote === '"' || quote === "'") {
        let j = valueStart + 1
        let collected = ''
        while (j < rest.length && rest[j] !== quote) {
          collected += rest[j]
          j++
        }
        if (j >= rest.length) {
          return { action: 'error', message: 'Unterminated quote in /loop arguments.' }
        }
        if (j + 1 < rest.length && !isWhitespace(rest[j + 1])) {
          return {
            action: 'error',
            message: `Unexpected text after quoted value for flag ${flagName}.`,
          }
        }
        inlineValue = collected
        nextIndex = j + 1
      } else {
        let valueEnd = valueStart
        while (valueEnd < rest.length && !isWhitespace(rest[valueEnd])) valueEnd++
        inlineValue = rest.slice(valueStart, valueEnd)
        nextIndex = valueEnd
      }
    }
    const key = FLAG_ALIASES[flagName]
    if (!key || !ADD_FLAG_KEYS.has(key)) {
      return { action: 'error', message: `Unknown flag ${flagName}. Run /loop help for usage.` }
    }
    if (flags[key] !== undefined) {
      return { action: 'error', message: `Duplicate flag ${flagName}.` }
    }
    if (inlineValue !== undefined) {
      flags[key] = inlineValue
      i = skipWhitespace(rest, nextIndex)
      continue
    }
    const valueStart = skipWhitespace(rest, nextIndex)
    if (valueStart >= rest.length) {
      return { action: 'error', message: `Flag ${flagName} requires a value.` }
    }
    const quote = rest[valueStart]
    let value: string
    if (quote === '"' || quote === "'") {
      let j = valueStart + 1
      let collected = ''
      while (j < rest.length && rest[j] !== quote) {
        collected += rest[j]
        j++
      }
      if (j >= rest.length) {
        return { action: 'error', message: 'Unterminated quote in /loop arguments.' }
      }
      value = collected
      i = skipWhitespace(rest, j + 1)
    } else {
      let valueEnd = valueStart
      while (valueEnd < rest.length && !isWhitespace(rest[valueEnd])) valueEnd++
      const rawValue = rest.slice(valueStart, valueEnd)
      if (rawValue.startsWith('--')) {
        return { action: 'error', message: `Flag ${flagName} requires a value.` }
      }
      value = rawValue
      i = skipWhitespace(rest, valueEnd)
    }
    flags[key] = value
  }

  const prompt = promptStart === undefined ? '' : rest.slice(promptStart).trim()
  if (!prompt)
    return {
      action: 'error',
      message: 'A prompt is required: /loop add <interval> [flags] <prompt>',
    }

  const input: AddLoopInput = { interval: intervalText, prompt }
  if (flags.name !== undefined) {
    if (!flags.name.trim())
      return { action: 'error', message: '--name requires a non-empty value.' }
    input.name = flags.name.trim()
  }
  if (flags.model !== undefined) {
    const model = flags.model.trim()
    if (!model || /\s/.test(model))
      return { action: 'error', message: '--model requires provider/id.' }
    input.model = model
  }
  if (flags.thinking !== undefined) {
    const level = flags.thinking.trim().toLowerCase()
    if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
      return {
        action: 'error',
        message: `Invalid thinking level "${flags.thinking}" — use ${THINKING_LEVELS.join('|')}.`,
      }
    }
    input.thinking = level as ThinkingLevelName
  }
  if (flags.extensions !== undefined) {
    const entries = flags.extensions
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
    if (entries.length === 0) {
      return { action: 'error', message: '--extensions requires at least one entry.' }
    }
    input.extensions = entries
  }
  if (flags.maxIterations !== undefined) {
    const raw = flags.maxIterations.trim()
    if (!/^\d+$/.test(raw)) {
      return {
        action: 'error',
        message: `Invalid iteration count "${flags.maxIterations}" — use an integer >= 1.`,
      }
    }
    const count = Number(raw)
    if (!Number.isSafeInteger(count) || count < 1) {
      return {
        action: 'error',
        message: `Invalid iteration count "${flags.maxIterations}" — use an integer >= 1.`,
      }
    }
    input.maxIterations = count
  }
  if (flags.stopAt !== undefined) {
    if (parseStopAt(flags.stopAt, now) === null) {
      return {
        action: 'error',
        message: `Invalid --stop-at "${flags.stopAt}" — use ISO time (2027-01-02T14:15), local HH:MM, or +24h.`,
      }
    }
    input.stopAt = flags.stopAt.trim()
  }
  if (flags.stopAfter !== undefined) {
    if (parseDurationMs(flags.stopAfter) === null) {
      return {
        action: 'error',
        message: `Invalid --stop-after "${flags.stopAfter}" — use a duration like 30m, 24h, 1d.`,
      }
    }
    input.stopAfter = flags.stopAfter.trim()
  }
  return { action: 'add', input }
}

/** Parses the arguments to `/loop` (everything after the command name). */
export function parseLoopCommand(args: string, now = Date.now()): LoopCommand {
  const firstStart = skipWhitespace(args, 0)
  if (firstStart >= args.length) return { action: 'list' }
  // Only the subcommand token is scanned here; prompt text is never tokenized
  // as a whole, so unmatched quotes or special characters in a prompt are fine.
  const quote = args[firstStart]
  let firstValue: string
  let firstEnd: number
  if (quote === '"' || quote === "'") {
    let j = firstStart + 1
    let collected = ''
    while (j < args.length && args[j] !== quote) {
      collected += args[j]
      j++
    }
    if (j >= args.length) {
      return { action: 'error', message: 'Unterminated quote in /loop arguments.' }
    }
    firstValue = collected
    firstEnd = j + 1
  } else {
    let j = firstStart
    while (j < args.length && !isWhitespace(args[j])) j++
    firstValue = args.slice(firstStart, j)
    firstEnd = j
  }
  const action = firstValue.toLowerCase()
  const rest = args.slice(firstEnd)

  switch (action) {
    case 'list':
    case 'status': {
      if (rest.trim().length > 0)
        return { action: 'error', message: `Unexpected arguments after "${action}".` }
      return { action: 'list' }
    }
    case 'help': {
      if (rest.trim().length > 0)
        return { action: 'error', message: 'Unexpected arguments after "help".' }
      return { action: 'help' }
    }
    case 'clear': {
      if (rest.trim().length > 0)
        return { action: 'error', message: 'Unexpected arguments after "clear".' }
      return { action: 'clear' }
    }
    case 'add':
      return parseAdd(rest, now)
    case 'stop':
    case 'cancel':
    case 'remove': {
      const tokenized = tokenize(rest)
      if (!tokenized.ok) return { action: 'error', message: tokenized.error }
      const tokens = tokenized.tokens
      if (tokens.length !== 1) return { action: 'error', message: `Usage: /loop ${action} <id>` }
      return { action: 'stop', id: tokens[0]?.value ?? '' }
    }
    case 'run': {
      const tokenized = tokenize(rest)
      if (!tokenized.ok) return { action: 'error', message: tokenized.error }
      const tokens = tokenized.tokens
      if (tokens.length !== 1) return { action: 'error', message: 'Usage: /loop run <id>' }
      return { action: 'run', id: tokens[0]?.value ?? '' }
    }
    case 'history': {
      const tokenized = tokenize(rest)
      if (!tokenized.ok) return { action: 'error', message: tokenized.error }
      const tokens = tokenized.tokens
      if (tokens.length > 1) return { action: 'error', message: 'Usage: /loop history [id]' }
      return { action: 'history', ...(tokens[0] !== undefined ? { id: tokens[0].value } : {}) }
    }
    default:
      return {
        action: 'error',
        message: `Unknown /loop subcommand "${firstValue}". Run /loop help for usage.`,
      }
  }
}

export const LOOP_SUBCOMMANDS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'list', label: 'list — show active loops' },
  { value: 'add', label: 'add <interval> [flags] <prompt> — create a loop' },
  { value: 'stop', label: 'stop <id> — remove a loop' },
  { value: 'run', label: 'run <id> — fire a loop now' },
  { value: 'history', label: 'history [id] — show recent runs' },
  { value: 'clear', label: 'clear — remove all loops' },
  { value: 'help', label: 'help — usage' },
]

/** Argument completions for `/loop`: subcommands, plus loop ids for stop/run/history. */
export function loopCompletions(
  prefix: string,
  loopIds: readonly string[],
): Array<{ value: string; label: string }> | null {
  const normalized = prefix.trimStart()
  if (!normalized.includes(' ')) {
    const lower = normalized.toLowerCase()
    const matched = LOOP_SUBCOMMANDS.filter((item) => item.value.startsWith(lower))
    return matched.length > 0 ? matched.map((item) => ({ ...item })) : null
  }
  const match = /^(\S+)\s+(.*)$/.exec(normalized)
  if (!match) return null
  const sub = match[1].toLowerCase()
  if (!['stop', 'run', 'history'].includes(sub)) return null
  const idPrefix = match[2].toLowerCase()
  const matched = loopIds.filter((id) => id.toLowerCase().startsWith(idPrefix))
  return matched.length > 0 ? matched.map((id) => ({ value: `${sub} ${id}`, label: id })) : null
}
