import { DurableObject } from 'cloudflare:workers'

type PlayerProfile = {
  id: string
  name: string
  avatar: string
}

type ScheduleState = {
  anchorStartMs: number
  users: Record<string, PlayerProfile>
  slots: Record<string, string[]>
  version?: number
}

type ProfilePayload = PlayerProfile

type PaintPayload = {
  userId: string
  slotIndexes: number[]
  selected: boolean
}

type AdminPasswordPayload = {
  password: string
}

type AdminPaintPayload = {
  password: string
  slotIndexes: number[]
  selected: boolean
}

type Env = {
  SCHEDULE_ROOM: DurableObjectNamespace<ScheduleRoom>
  ASSETS?: Fetcher
  ADMIN_PASSWORD?: string
  LEGACY_SLOT_SHIFT_HOURS?: string
  LEGACY_SLOT_SHIFT_HOURS_V3?: string
}

const ROOM_ID = 'global'
const SLOT_COUNT = 24 * 12
const SLOT_MS = 60 * 60 * 1000
const STORAGE_KEY = 'state'
const STATE_VERSION = 3
const DEFAULT_LEGACY_SLOT_SHIFT_HOURS_V2 = 8
const DEFAULT_LEGACY_SLOT_SHIFT_HOURS_V3 = 12

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function badRequest(message: string): Response {
  return json({ error: message }, 400)
}

function unauthorized(message: string): Response {
  return json({ error: message }, 401)
}

function parseJson<T>(input: string): T | null {
  try {
    return JSON.parse(input) as T
  } catch {
    return null
  }
}

function utcMidnight(ms: number): number {
  const date = new Date(ms)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

function isValidSlotIndex(slotIndex: number): boolean {
  return Number.isInteger(slotIndex) && slotIndex >= 0 && slotIndex < SLOT_COUNT
}

function parseShiftHours(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback
  }
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || Math.abs(parsed) >= SLOT_COUNT) {
    return fallback
  }
  return parsed
}

function legacySlotShiftHoursForVersion(env: Env, toVersion: number): number {
  if (toVersion === 2) {
    return parseShiftHours(env.LEGACY_SLOT_SHIFT_HOURS, DEFAULT_LEGACY_SLOT_SHIFT_HOURS_V2)
  }
  if (toVersion === 3) {
    return parseShiftHours(env.LEGACY_SLOT_SHIFT_HOURS_V3, DEFAULT_LEGACY_SLOT_SHIFT_HOURS_V3)
  }
  return 0
}

function migrateLegacySlotIndexes(
  state: ScheduleState,
  shiftHours: number,
  toVersion: number,
): ScheduleState {
  if (shiftHours === 0) {
    return {
      ...state,
      version: toVersion,
    }
  }

  const migratedSlots: Record<string, string[]> = {}
  for (const [slotKey, userIds] of Object.entries(state.slots)) {
    const oldIndex = Number(slotKey)
    const migratedIndex = oldIndex - shiftHours
    if (!isValidSlotIndex(oldIndex) || !isValidSlotIndex(migratedIndex)) {
      continue
    }

    const deduped = Array.from(new Set(userIds)).filter(
      (id) => typeof id === 'string' && id in state.users,
    )
    if (deduped.length === 0) {
      continue
    }

    const migratedKey = String(migratedIndex)
    const merged = new Set(migratedSlots[migratedKey] ?? [])
    for (const userId of deduped) {
      merged.add(userId)
    }
    migratedSlots[migratedKey] = Array.from(merged)
  }

  return {
    anchorStartMs: state.anchorStartMs,
    users: state.users,
    slots: migratedSlots,
    version: toVersion,
  }
}

function normalizeState(state: ScheduleState): ScheduleState {
  const nowAnchor = utcMidnight(Date.now())
  const delta = Math.floor((nowAnchor - state.anchorStartMs) / SLOT_MS)

  if (delta <= 0) {
    return state
  }

  if (delta >= SLOT_COUNT) {
    return {
      anchorStartMs: nowAnchor,
      users: state.users,
      slots: {},
      version: state.version,
    }
  }

  const nextSlots: Record<string, string[]> = {}

  for (const [slotKey, userIds] of Object.entries(state.slots)) {
    const oldIndex = Number(slotKey)
    const shifted = oldIndex - delta
    if (!isValidSlotIndex(oldIndex) || !isValidSlotIndex(shifted)) {
      continue
    }

    const deduped = Array.from(new Set(userIds)).filter(
      (id) => typeof id === 'string' && id in state.users,
    )
    if (deduped.length > 0) {
      nextSlots[String(shifted)] = deduped
    }
  }

  return {
    anchorStartMs: nowAnchor,
    users: state.users,
    slots: nextSlots,
    version: state.version,
  }
}

export class ScheduleRoom extends DurableObject<Env> {
  private readonly state: DurableObjectState
  private readonly runtimeEnv: Env

  constructor(state: DurableObjectState, env: Env) {
    super(state, env)
    this.state = state
    this.runtimeEnv = env
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === 'GET' && url.pathname === '/state') {
      const state = await this.loadState()
      return json(state)
    }

    if (request.method === 'POST' && url.pathname === '/profile') {
      const payload = parseJson<ProfilePayload>(await request.text())
      if (!payload) {
        return badRequest('Invalid JSON body.')
      }
      if (
        typeof payload.id !== 'string' ||
        typeof payload.name !== 'string' ||
        typeof payload.avatar !== 'string' ||
        !payload.id.trim() ||
        !payload.name.trim() ||
        !payload.avatar.trim()
      ) {
        return badRequest('Profile payload is invalid.')
      }

      const state = await this.loadState()
      state.users[payload.id] = {
        id: payload.id,
        name: payload.name.trim().slice(0, 24),
        avatar: payload.avatar.trim().slice(0, 8),
      }
      await this.saveState(state)
      return json({ ok: true })
    }

    if (request.method === 'POST' && url.pathname === '/paint') {
      const payload = parseJson<PaintPayload>(await request.text())
      if (!payload) {
        return badRequest('Invalid JSON body.')
      }
      if (
        typeof payload.userId !== 'string' ||
        !Array.isArray(payload.slotIndexes) ||
        typeof payload.selected !== 'boolean'
      ) {
        return badRequest('Paint payload is invalid.')
      }

      const state = await this.loadState()
      if (!state.users[payload.userId]) {
        return badRequest('Unknown user. Save profile first.')
      }

      const normalizedIndexes = Array.from(new Set(payload.slotIndexes))
      for (const slotIndex of normalizedIndexes) {
        if (!isValidSlotIndex(slotIndex)) {
          return badRequest('slotIndexes contains an invalid slot index.')
        }

        const key = String(slotIndex)
        const members = new Set(state.slots[key] ?? [])
        if (payload.selected) {
          members.add(payload.userId)
        } else {
          members.delete(payload.userId)
        }

        if (members.size === 0) {
          delete state.slots[key]
        } else {
          state.slots[key] = Array.from(members)
        }
      }

      await this.saveState(state)
      return json({ ok: true })
    }

    if (request.method === 'POST' && url.pathname === '/admin/verify') {
      const payload = parseJson<AdminPasswordPayload>(await request.text())
      if (!payload || typeof payload.password !== 'string' || !payload.password) {
        return badRequest('Admin password payload is invalid.')
      }

      const expectedPassword = this.runtimeEnv.ADMIN_PASSWORD
      if (!expectedPassword) {
        return json({ error: 'Admin password is not configured.' }, 503)
      }
      if (payload.password !== expectedPassword) {
        return unauthorized('Admin password is incorrect.')
      }

      return json({ ok: true })
    }

    if (request.method === 'POST' && url.pathname === '/admin/paint') {
      const payload = parseJson<AdminPaintPayload>(await request.text())
      if (
        !payload ||
        typeof payload.password !== 'string' ||
        !payload.password ||
        !Array.isArray(payload.slotIndexes) ||
        typeof payload.selected !== 'boolean'
      ) {
        return badRequest('Admin paint payload is invalid.')
      }

      const expectedPassword = this.runtimeEnv.ADMIN_PASSWORD
      if (!expectedPassword) {
        return json({ error: 'Admin password is not configured.' }, 503)
      }
      if (payload.password !== expectedPassword) {
        return unauthorized('Admin password is incorrect.')
      }

      const state = await this.loadState()
      const allUserIds = Object.keys(state.users)
      const normalizedIndexes = Array.from(new Set(payload.slotIndexes))
      for (const slotIndex of normalizedIndexes) {
        if (!isValidSlotIndex(slotIndex)) {
          return badRequest('slotIndexes contains an invalid slot index.')
        }

        const key = String(slotIndex)
        if (payload.selected && allUserIds.length > 0) {
          state.slots[key] = allUserIds
        } else {
          delete state.slots[key]
        }
      }

      await this.saveState(state)
      return json({ ok: true })
    }

    return json({ error: 'Not found.' }, 404)
  }

  private async loadState(): Promise<ScheduleState> {
    const existing = await this.state.storage.get<ScheduleState>(STORAGE_KEY)
    let initial: ScheduleState =
      existing ??
      ({
        anchorStartMs: utcMidnight(Date.now()),
        users: {},
        slots: {},
        version: STATE_VERSION,
      } satisfies ScheduleState)

    let shouldPersist = false
    if (existing && (existing.version ?? 1) < STATE_VERSION) {
      let working = initial
      let currentVersion = working.version ?? 1
      while (currentVersion < STATE_VERSION) {
        const toVersion = currentVersion + 1
        const shiftHours = legacySlotShiftHoursForVersion(this.runtimeEnv, toVersion)
        working = migrateLegacySlotIndexes(working, shiftHours, toVersion)
        currentVersion = toVersion
      }
      initial = working
      shouldPersist = true
    }

    const normalized = normalizeState(initial)
    if (
      shouldPersist ||
      normalized.anchorStartMs !== initial.anchorStartMs ||
      normalized.version !== initial.version ||
      Object.keys(normalized.slots).length !== Object.keys(initial.slots).length
    ) {
      await this.state.storage.put(STORAGE_KEY, normalized)
    }
    return normalized
  }

  private async saveState(state: ScheduleState): Promise<void> {
    await this.state.storage.put(STORAGE_KEY, {
      ...state,
      version: STATE_VERSION,
    } satisfies ScheduleState)
  }
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('access-control-allow-origin', '*')
  headers.set('access-control-allow-methods', 'GET,POST,OPTIONS')
  headers.set('access-control-allow-headers', 'content-type')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return withCors(new Response(null, { status: 204 }))
    }

    const url = new URL(request.url)
    if (!url.pathname.startsWith('/api/')) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request)
      }
      return new Response('Not found', { status: 404 })
    }

    const stub = env.SCHEDULE_ROOM.get(env.SCHEDULE_ROOM.idFromName(ROOM_ID))
    const upstreamPath = url.pathname.replace(/^\/api/, '') || '/'
    const upstreamUrl = new URL(upstreamPath + url.search, 'https://schedule.internal')
    const doResponse = await stub.fetch(
      new Request(upstreamUrl, {
        method: request.method,
        headers: request.headers,
        body: request.body,
      }),
    )
    return withCors(doResponse)
  },
} satisfies ExportedHandler<Env>
