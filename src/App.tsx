import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { JSX, TargetedEvent } from 'preact'
import './App.css'

type PlayerProfile = {
  id: string
  name: string
  avatar: string
}

type ScheduleState = {
  anchorStartMs: number
  users: Record<string, PlayerProfile>
  slots: Record<string, string[]>
}

type SlotCell = {
  dayInPage: number
  half: 0 | 1
  row: number
}

type GestureState = {
  pointerId: number
  startSlotIndex: number | null
  mode: boolean
  touched: Set<number>
  visitedCells: Set<string>
  dragStarted: boolean
  longPressed: boolean
  longPressTimer: number | null
  startClientX: number
  startClientY: number
  lastClientX: number
  lastClientY: number
  startInHeader: boolean
  lastCell: SlotCell
}

type CanvasLayout = {
  width: number
  height: number
  headerHeight: number
  leftGutter: number
  colWidth: number
  rowHeight: number
  pageStartDay: number
}

const PROFILE_STORAGE_KEY = 'mc-schedule-profile'
const SLOT_MS = 60 * 60 * 1000
const SLOTS_PER_DAY = 24
const TOTAL_DAYS = 12
const DAYS_PER_PAGE = 3
const TOTAL_PAGES = TOTAL_DAYS / DAYS_PER_PAGE
const TOTAL_SLOTS = SLOTS_PER_DAY * TOTAL_DAYS
const LONG_PRESS_MS = 520
const BLOCK_ROWS = 12
const BLOCK_COLS = 6
const SWIPE_THRESHOLD = 52
const MAX_ICONS_PER_CELL = 9

const AVATAR_OPTIONS = [
  '🧱',
  '🛡️',
  '⛏️',
  '🐺',
  '🧙',
  '🐉',
  '🦊',
  '🐸',
  '🐢',
  '🐧',
  '🐼',
  '🦁',
  '🦉',
  '🐙',
  '🐝',
  '🦖',
  '🦄',
  '🕷️',
  '🦇',
  '🐲',
]

const ROW_TIME_LABELS = Array.from({ length: BLOCK_ROWS }, (_, row) => {
  const hour = row % 12 === 0 ? 12 : row % 12
  return String(hour)
})

function readStoredProfile(): PlayerProfile | null {
  const raw = window.localStorage.getItem(PROFILE_STORAGE_KEY)
  if (!raw) {
    return null
  }

  try {
    const parsed = JSON.parse(raw) as Partial<PlayerProfile>
    if (
      typeof parsed.id === 'string' &&
      typeof parsed.name === 'string' &&
      typeof parsed.avatar === 'string' &&
      parsed.id &&
      parsed.name &&
      parsed.avatar
    ) {
      return {
        id: parsed.id,
        name: parsed.name,
        avatar: parsed.avatar,
      }
    }
  } catch {
    return null
  }

  return null
}

function extractErrorMessage(error: unknown): string {
  if (!(error instanceof Error) || !error.message) {
    return 'Request failed.'
  }
  try {
    const parsed = JSON.parse(error.message) as { error?: string }
    if (typeof parsed.error === 'string' && parsed.error) {
      return parsed.error
    }
  } catch {
    return error.message
  }
  return error.message
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      'Content-Type': 'application/json',
    },
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(text || `Request failed with ${response.status}`)
  }

  return response.json() as Promise<T>
}

function formatDay(anchorStartMs: number, dayOffset: number): string {
  const date = new Date(anchorStartMs + dayOffset * 24 * 60 * 60 * 1000)
  return date.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })
}

function formatSlotRange(anchorStartMs: number, slotIndex: number): string {
  const start = new Date(anchorStartMs + slotIndex * SLOT_MS)
  const end = new Date(start.getTime() + SLOT_MS)
  const startLabel = start.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  })
  const endLabel = end.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  })
  return `${startLabel} - ${endLabel}`
}

function localMidnight(ms: number): number {
  const date = new Date(ms)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function localSlotToStorageSlotIndex(
  localSlotIndex: number,
  localAnchorStartMs: number,
  storageAnchorStartMs: number,
): number | null {
  const timestamp = localAnchorStartMs + localSlotIndex * SLOT_MS
  const storageSlotIndex = Math.round((timestamp - storageAnchorStartMs) / SLOT_MS)
  if (storageSlotIndex < 0 || storageSlotIndex >= TOTAL_SLOTS) {
    return null
  }
  return storageSlotIndex
}

function storageSlotToLocalSlotIndex(
  storageSlotIndex: number,
  localAnchorStartMs: number,
  storageAnchorStartMs: number,
): number | null {
  const timestamp = storageAnchorStartMs + storageSlotIndex * SLOT_MS
  const localSlotIndex = Math.round((timestamp - localAnchorStartMs) / SLOT_MS)
  if (localSlotIndex < 0 || localSlotIndex >= TOTAL_SLOTS) {
    return null
  }
  return localSlotIndex
}

function cellToSlots(pageStartDay: number, cell: SlotCell): number[] {
  const dayOffset = pageStartDay + cell.dayInPage
  if (dayOffset < 0 || dayOffset >= TOTAL_DAYS) {
    return []
  }
  const hour = cell.row + cell.half * 12
  const slot = dayOffset * SLOTS_PER_DAY + hour
  return slot >= 0 && slot < TOTAL_SLOTS ? [slot] : []
}

function slotToCell(pageStartDay: number, slotIndex: number): SlotCell | null {
  const dayOffset = Math.floor(slotIndex / SLOTS_PER_DAY)
  const hourInDay = slotIndex % SLOTS_PER_DAY
  const dayInPage = dayOffset - pageStartDay
  if (dayInPage < 0 || dayInPage >= DAYS_PER_PAGE) {
    return null
  }
  const half: 0 | 1 = hourInDay >= 12 ? 1 : 0
  const hourInHalf = half === 0 ? hourInDay : hourInDay - 12
  const row = hourInHalf
  return { dayInPage, half, row }
}

function interpolateCells(from: SlotCell, to: SlotCell): SlotCell[] {
  const sx = from.dayInPage * 2 + from.half
  const sy = from.row
  const ex = to.dayInPage * 2 + to.half
  const ey = to.row
  const dx = ex - sx
  const dy = ey - sy
  const steps = Math.max(Math.abs(dx), Math.abs(dy))
  if (steps === 0) {
    return [from]
  }
  const out: SlotCell[] = []
  const seen = new Set<string>()
  for (let step = 0; step <= steps; step += 1) {
    const x = Math.round(sx + (dx * step) / steps)
    const y = Math.round(sy + (dy * step) / steps)
    const dayInPage = Math.floor(x / 2)
    const half: 0 | 1 = x % 2 === 0 ? 0 : 1
    if (dayInPage < 0 || dayInPage >= DAYS_PER_PAGE || y < 0 || y >= BLOCK_ROWS) {
      continue
    }
    const key = `${dayInPage}:${half}:${y}`
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    out.push({ dayInPage, half, row: y })
  }
  return out
}

function App() {
  const initialProfile = useMemo(() => readStoredProfile(), [])
  const [profile, setProfile] = useState<PlayerProfile | null>(initialProfile)
  const [showProfileDialog, setShowProfileDialog] = useState(!initialProfile)
  const [nameInput, setNameInput] = useState(initialProfile?.name ?? '')
  const [avatarInput, setAvatarInput] = useState(initialProfile?.avatar ?? AVATAR_OPTIONS[0])
  const [schedule, setSchedule] = useState<ScheduleState | null>(null)
  const [showHelp, setShowHelp] = useState(false)
  const [infoSlotIndex, setInfoSlotIndex] = useState<number | null>(null)
  const [pageIndex, setPageIndex] = useState(0)
  const [error, setError] = useState<string>('')
  const [adminPassword, setAdminPassword] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0, dpr: 1 })
  const gestureRef = useRef<GestureState | null>(null)
  const canvasHostRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const canvasLayoutRef = useRef<CanvasLayout | null>(null)

  const pageStartDay = pageIndex * DAYS_PER_PAGE
  const localAnchorStartMs = localMidnight(Date.now())
  const adminMode = adminPassword !== null

  const goNextPage = useCallback(() => {
    setPageIndex((prev) => (prev + 1) % TOTAL_PAGES)
  }, [])

  const goPrevPage = useCallback(() => {
    setPageIndex((prev) => (prev - 1 + TOTAL_PAGES) % TOTAL_PAGES)
  }, [])

  const loadSchedule = useCallback(async () => {
    const state = await apiRequest<ScheduleState>('/api/state')
    setSchedule(state)
  }, [])

  const syncProfile = useCallback(async (nextProfile: PlayerProfile) => {
    await apiRequest<{ ok: true }>('/api/profile', {
      method: 'POST',
      body: JSON.stringify(nextProfile),
    })
  }, [])

  useEffect(() => {
    const load = async () => {
      try {
        await loadSchedule()
      } catch {
        setError('Could not reach the schedule API. Start Cloudflare Worker with `npm run dev:worker`.')
      }
    }
    void load()
    const interval = window.setInterval(() => {
      if (gestureRef.current) {
        return
      }
      void loadSchedule().catch(() => undefined)
    }, 10000)
    return () => window.clearInterval(interval)
  }, [loadSchedule])

  useEffect(() => {
    if (!profile) {
      return
    }
    const sync = async () => {
      try {
        await syncProfile(profile)
        await loadSchedule()
        setError('')
      } catch (syncError) {
        setError(extractErrorMessage(syncError))
      }
    }
    void sync()
  }, [loadSchedule, profile, syncProfile])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || !event.ctrlKey || event.key.toLowerCase() !== 'e') {
        return
      }
      event.preventDefault()

      if (adminMode) {
        setAdminPassword(null)
        return
      }

      const entered = window.prompt('Enter admin password')
      if (entered === null) {
        return
      }
      const password = entered.trim()
      if (!password) {
        setError('Admin password is required.')
        return
      }

      void (async () => {
        try {
          await apiRequest<{ ok: true }>('/api/admin/verify', {
            method: 'POST',
            body: JSON.stringify({ password }),
          })
          setAdminPassword(password)
          setError('')
        } catch (adminError) {
          setError(extractErrorMessage(adminError))
        }
      })()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [adminMode])

  useEffect(() => {
    const host = canvasHostRef.current
    if (!host) {
      return
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) {
        return
      }
      const width = Math.max(1, Math.floor(entry.contentRect.width))
      const height = Math.max(1, Math.floor(entry.contentRect.height))
      const dpr = Math.max(1, window.devicePixelRatio || 1)
      setCanvasSize((prev) =>
        prev.width === width && prev.height === height && prev.dpr === dpr
          ? prev
          : { width, height, dpr },
      )
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  const selectedByMe = useMemo(() => {
    const selected = new Set<number>()
    if (!schedule || !profile) {
      return selected
    }

    for (const [slotKey, userIds] of Object.entries(schedule.slots)) {
      const storageSlotIndex = Number(slotKey)
      if (
        !Number.isInteger(storageSlotIndex) ||
        storageSlotIndex < 0 ||
        storageSlotIndex >= TOTAL_SLOTS
      ) {
        continue
      }
      const localSlotIndex = storageSlotToLocalSlotIndex(
        storageSlotIndex,
        localAnchorStartMs,
        schedule.anchorStartMs,
      )
      if (localSlotIndex === null) {
        continue
      }
      if (userIds.includes(profile.id)) {
        selected.add(localSlotIndex)
      }
    }
    return selected
  }, [localAnchorStartMs, profile, schedule])

  const playersBySlot = useMemo(() => {
    const output: PlayerProfile[][] = Array.from({ length: TOTAL_SLOTS }, () => [])
    if (!schedule) {
      return output
    }

    for (const [slotKey, userIds] of Object.entries(schedule.slots)) {
      const storageSlotIndex = Number(slotKey)
      if (
        !Number.isInteger(storageSlotIndex) ||
        storageSlotIndex < 0 ||
        storageSlotIndex >= TOTAL_SLOTS
      ) {
        continue
      }
      const localSlotIndex = storageSlotToLocalSlotIndex(
        storageSlotIndex,
        localAnchorStartMs,
        schedule.anchorStartMs,
      )
      if (localSlotIndex === null) {
        continue
      }
      const nextUsers = userIds
        .map((id) => schedule.users[id])
        .filter((user): user is PlayerProfile => Boolean(user))
      if (output[localSlotIndex].length === 0) {
        output[localSlotIndex] = nextUsers
        continue
      }
      const merged = new Map(output[localSlotIndex].map((player) => [player.id, player]))
      for (const player of nextUsers) {
        merged.set(player.id, player)
      }
      output[localSlotIndex] = Array.from(merged.values())
    }
    return output
  }, [localAnchorStartMs, schedule])

  const applyLocalPaintSlots = useCallback(
    (slotIndexes: number[], selected: boolean) => {
      if (slotIndexes.length === 0 || (!profile && !adminMode)) {
        return
      }
      setSchedule((previous) => {
        if (!previous) {
          return previous
        }
        const allUserIds = Object.keys(previous.users)
        const nextSlots = { ...previous.slots }
        for (const localSlotIndex of slotIndexes) {
          const storageSlotIndex = localSlotToStorageSlotIndex(
            localSlotIndex,
            localAnchorStartMs,
            previous.anchorStartMs,
          )
          if (storageSlotIndex === null) {
            continue
          }
          const slotKey = String(storageSlotIndex)

          if (adminMode) {
            if (selected && allUserIds.length > 0) {
              nextSlots[slotKey] = allUserIds
            } else {
              delete nextSlots[slotKey]
            }
            continue
          }

          const existing = nextSlots[slotKey] ?? []
          const nextMembers = new Set(existing)
          if (selected) {
            if (!profile) {
              continue
            }
            nextMembers.add(profile.id)
          } else {
            if (!profile) {
              continue
            }
            nextMembers.delete(profile.id)
          }
          if (nextMembers.size === 0) {
            delete nextSlots[slotKey]
          } else {
            nextSlots[slotKey] = Array.from(nextMembers)
          }
        }
        return {
          ...previous,
          slots: nextSlots,
        }
      })
    },
    [adminMode, localAnchorStartMs, profile],
  )

  const commitPaint = useCallback(
    async (slotIndexes: number[], selected: boolean) => {
      if (!schedule || slotIndexes.length === 0 || (!profile && !adminMode)) {
        return
      }
      const storageSlotIndexes = Array.from(
        new Set(
          slotIndexes
            .map((localSlotIndex) =>
              localSlotToStorageSlotIndex(localSlotIndex, localAnchorStartMs, schedule.anchorStartMs),
            )
            .filter((slotIndex): slotIndex is number => slotIndex !== null),
        ),
      )
      if (storageSlotIndexes.length === 0) {
        return
      }
      try {
        if (adminMode) {
          if (!adminPassword) {
            return
          }
          await apiRequest<{ ok: true }>('/api/admin/paint', {
            method: 'POST',
            body: JSON.stringify({
              password: adminPassword,
              slotIndexes: storageSlotIndexes,
              selected,
            }),
          })
        } else {
          if (!profile) {
            return
          }
          await apiRequest<{ ok: true }>('/api/paint', {
            method: 'POST',
            body: JSON.stringify({
              userId: profile.id,
              slotIndexes: storageSlotIndexes,
              selected,
            }),
          })
        }
        setError('')
      } catch (paintError) {
        if (adminMode) {
          setError(extractErrorMessage(paintError))
        } else {
          setError('Could not save the latest change. Re-syncing…')
        }
        void loadSchedule().catch(() => undefined)
      }
    },
    [adminMode, adminPassword, loadSchedule, localAnchorStartMs, profile, schedule],
  )

  const clearLongPressTimer = useCallback((gesture: GestureState) => {
    if (gesture.longPressTimer !== null) {
      window.clearTimeout(gesture.longPressTimer)
      gesture.longPressTimer = null
    }
  }, [])

  const finishGesture = useCallback(
    (pointerId?: number) => {
      const gesture = gestureRef.current
      if (!gesture) {
        return
      }
      if (pointerId !== undefined && pointerId !== gesture.pointerId) {
        return
      }

      clearLongPressTimer(gesture)

      if (!gesture.longPressed) {
        const dx = gesture.lastClientX - gesture.startClientX
        const dy = gesture.lastClientY - gesture.startClientY
        const isSwipe =
          Math.abs(dx) >= SWIPE_THRESHOLD && Math.abs(dx) > Math.abs(dy) * 1.2

        if (isSwipe && (gesture.startInHeader || !gesture.dragStarted)) {
          if (dx < 0) {
            goNextPage()
          } else {
            goPrevPage()
          }
          gestureRef.current = null
          return
        }

        if (!gesture.dragStarted && gesture.startSlotIndex !== null) {
          gesture.touched.add(gesture.startSlotIndex)
          applyLocalPaintSlots([gesture.startSlotIndex], gesture.mode)
        }
        void commitPaint(Array.from(gesture.touched), gesture.mode)
      }

      gestureRef.current = null
    },
    [applyLocalPaintSlots, clearLongPressTimer, commitPaint, goNextPage, goPrevPage],
  )

  useEffect(() => {
    const onPointerUp = (event: PointerEvent) => {
      finishGesture(event.pointerId)
    }
    const onPointerCancel = (event: PointerEvent) => {
      finishGesture(event.pointerId)
    }
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    return () => {
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
    }
  }, [finishGesture])

  const cellFromPoint = useCallback(
    (clientX: number, clientY: number): SlotCell | null => {
      const canvas = canvasRef.current
      const layout = canvasLayoutRef.current
      if (!canvas || !layout) {
        return null
      }

      const rect = canvas.getBoundingClientRect()
      const x = clientX - rect.left
      const y = clientY - rect.top

      if (x < layout.leftGutter || y < layout.headerHeight || x > layout.width || y > layout.height) {
        return null
      }

      const col = Math.floor((x - layout.leftGutter) / layout.colWidth)
      const row = Math.floor((y - layout.headerHeight) / layout.rowHeight)
      if (col < 0 || col >= BLOCK_COLS || row < 0 || row >= BLOCK_ROWS) {
        return null
      }
      const dayInPage = Math.floor(col / 2)
      const half: 0 | 1 = col % 2 === 0 ? 0 : 1
      return { dayInPage, half, row }
    },
    [],
  )

  const slotIndexFromPoint = useCallback(
    (clientX: number, clientY: number): number | null => {
      const cell = cellFromPoint(clientX, clientY)
      if (!cell) {
        return null
      }
      const slots = cellToSlots(pageStartDay, cell)
      return slots[0] ?? null
    },
    [cellFromPoint, pageStartDay],
  )

  const applyCell = useCallback(
    (gesture: GestureState, cell: SlotCell) => {
      const key = `${cell.dayInPage}:${cell.half}:${cell.row}`
      if (gesture.visitedCells.has(key)) {
        return
      }
      gesture.visitedCells.add(key)
      const slots = cellToSlots(pageStartDay, cell)
      if (slots.length === 0) {
        return
      }
      for (const slot of slots) {
        gesture.touched.add(slot)
      }
      applyLocalPaintSlots(slots, gesture.mode)
    },
    [applyLocalPaintSlots, pageStartDay],
  )

  const handleCanvasPointerDown = (event: JSX.TargetedPointerEvent<HTMLCanvasElement>) => {
    if (!profile || !schedule) {
      return
    }
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return
    }

    const layout = canvasLayoutRef.current
    const rect = event.currentTarget.getBoundingClientRect()
    const localY = event.clientY - rect.top
    const startInHeader = Boolean(layout && localY >= 0 && localY <= layout.headerHeight)
    const cell = cellFromPoint(event.clientX, event.clientY)
    const slotIndex = slotIndexFromPoint(event.clientX, event.clientY)
    if (!cell && !startInHeader) {
      return
    }

    const slotHasPlayers = slotIndex !== null ? (playersBySlot[slotIndex]?.length ?? 0) > 0 : false
    const shouldSelect =
      slotIndex !== null ? (adminMode ? !slotHasPlayers : !selectedByMe.has(slotIndex)) : false
    event.currentTarget.setPointerCapture(event.pointerId)
    const gesture: GestureState = {
      pointerId: event.pointerId,
      startSlotIndex: slotIndex,
      mode: shouldSelect,
      touched: new Set<number>(),
      visitedCells: new Set<string>(),
      dragStarted: false,
      longPressed: false,
      longPressTimer: null,
      startClientX: event.clientX,
      startClientY: event.clientY,
      lastClientX: event.clientX,
      lastClientY: event.clientY,
      startInHeader,
      lastCell: cell ?? { dayInPage: 0, half: 0, row: 0 },
    }

    if (slotIndex !== null && !startInHeader) {
      gesture.longPressTimer = window.setTimeout(() => {
        gesture.longPressed = true
        setInfoSlotIndex(slotIndex)
      }, LONG_PRESS_MS)
    }

    gestureRef.current = gesture
  }

  const handleCanvasPointerMove = (event: JSX.TargetedPointerEvent<HTMLCanvasElement>) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.longPressed || gesture.pointerId !== event.pointerId) {
      return
    }

    gesture.lastClientX = event.clientX
    gesture.lastClientY = event.clientY
    if (gesture.startInHeader) {
      return
    }

    const cell = cellFromPoint(event.clientX, event.clientY)
    if (!cell) {
      return
    }
    if (
      cell.dayInPage === gesture.lastCell.dayInPage &&
      cell.half === gesture.lastCell.half &&
      cell.row === gesture.lastCell.row &&
      !gesture.dragStarted
    ) {
      return
    }

    if (!gesture.dragStarted) {
      gesture.dragStarted = true
      clearLongPressTimer(gesture)
      const startCell =
        gesture.startSlotIndex !== null ? slotToCell(pageStartDay, gesture.startSlotIndex) : null
      if (startCell) {
        applyCell(gesture, startCell)
      }
    }

    const pathCells = interpolateCells(gesture.lastCell, cell)
    for (const pathCell of pathCells) {
      applyCell(gesture, pathCell)
    }
    gesture.lastCell = cell
    event.preventDefault()
  }

  const handleCanvasPointerUp = (event: JSX.TargetedPointerEvent<HTMLCanvasElement>) => {
    finishGesture(event.pointerId)
  }

  const handleProfileSubmit = async (event: TargetedEvent<HTMLFormElement, Event>) => {
    event.preventDefault()
    const trimmedName = nameInput.trim()
    if (!trimmedName) {
      return
    }

    const nextProfile: PlayerProfile = {
      id: profile?.id ?? crypto.randomUUID(),
      name: trimmedName.slice(0, 24),
      avatar: avatarInput,
    }

    setBusy(true)
    try {
      await syncProfile(nextProfile)
      window.localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(nextProfile))
      setProfile(nextProfile)
      setShowProfileDialog(false)
      setError('')
      await loadSchedule()
    } catch (saveError) {
      setError(extractErrorMessage(saveError))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    const canvas = canvasRef.current
    const { width, height, dpr } = canvasSize
    if (!canvas || width <= 0 || height <= 0) {
      return
    }

    const headerHeight = 42
    const leftGutter = Math.max(36, Math.min(48, Math.round(width * 0.09)))
    const colWidth = (width - leftGutter) / BLOCK_COLS
    const rowHeight = (height - headerHeight) / BLOCK_ROWS

    canvasLayoutRef.current = {
      width,
      height,
      headerHeight,
      leftGutter,
      colWidth,
      rowHeight,
      pageStartDay,
    }

    canvas.width = Math.floor(width * dpr)
    canvas.height = Math.floor(height * dpr)
    canvas.style.width = `${width}px`
    canvas.style.height = `${height}px`

    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    ctx.fillStyle = '#0b111f'
    ctx.fillRect(0, 0, width, height)

    ctx.fillStyle = '#18233d'
    ctx.fillRect(0, 0, width, headerHeight)
    ctx.fillRect(0, 0, leftGutter, height)

    ctx.textBaseline = 'middle'
    ctx.textAlign = 'center'
    ctx.fillStyle = '#cfe1ff'
    ctx.font = '600 10px Inter, system-ui, sans-serif'
    for (let day = 0; day < DAYS_PER_PAGE; day += 1) {
      const x = leftGutter + day * colWidth * 2
      const dayLabel = formatDay(localAnchorStartMs, pageStartDay + day)
      ctx.fillText(dayLabel, x + colWidth, 11)
    }

    ctx.fillStyle = '#94a8d3'
    ctx.font = '700 11px Inter, system-ui, sans-serif'
    for (let day = 0; day < DAYS_PER_PAGE; day += 1) {
      const x = leftGutter + day * colWidth * 2
      ctx.fillText('AM', x + colWidth / 2, headerHeight - 10)
      ctx.fillText('PM', x + colWidth + colWidth / 2, headerHeight - 10)
    }

    ctx.textAlign = 'right'
    ctx.fillStyle = '#8fa0c7'
    ctx.font = `700 ${Math.max(15, Math.min(22, rowHeight * 0.62))}px Inter, system-ui, sans-serif`
    for (let row = 0; row < BLOCK_ROWS; row += 1) {
      const y = headerHeight + row * rowHeight
      ctx.fillText(ROW_TIME_LABELS[row], leftGutter - 5, y + rowHeight / 2)
    }

    for (let day = 0; day < DAYS_PER_PAGE; day += 1) {
      for (let half = 0; half < 2; half += 1) {
        for (let row = 0; row < BLOCK_ROWS; row += 1) {
          const cell = { dayInPage: day, half: half as 0 | 1, row }
          const slots = cellToSlots(pageStartDay, cell)
          const x = leftGutter + (day * 2 + half) * colWidth
          const y = headerHeight + row * rowHeight
          const players = slots.flatMap((slot) => playersBySlot[slot] ?? [])
          const hasPlayers = players.length > 0
          const mine = slots.some((slot) => selectedByMe.has(slot))

          if (mine) {
            ctx.fillStyle = '#326be8'
          } else if (hasPlayers) {
            ctx.fillStyle = '#26344f'
          } else {
            ctx.fillStyle = '#101829'
          }
          ctx.fillRect(x, y, Math.ceil(colWidth), Math.ceil(rowHeight))

          if (hasPlayers && rowHeight >= 9) {
            const avatars = players.map((player) => player.avatar)
            const drawCount = Math.min(MAX_ICONS_PER_CELL, avatars.length)
            const iconCellSize = Math.min(colWidth, rowHeight)
            const iconPadding = Math.max(1, Math.floor(iconCellSize * 0.05))
            const iconGap = Math.max(0, Math.floor(iconCellSize * 0.02))
            const iconSize = Math.max(
              8,
              Math.min(28, Math.floor((iconCellSize - iconPadding * 2 - iconGap * 2) / 3)),
            )

            ctx.textAlign = 'left'
            ctx.textBaseline = 'top'
            ctx.fillStyle = mine ? '#e9f1ff' : '#b6c6ea'
            ctx.font = `${iconSize}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`
            for (let iconIndex = 0; iconIndex < drawCount; iconIndex += 1) {
              const gx = iconIndex % 3
              const gy = Math.floor(iconIndex / 3)
              const iconX = x + iconPadding + gx * (iconSize + iconGap)
              const iconY = y + iconPadding + gy * (iconSize + iconGap)
              ctx.fillText(avatars[iconIndex], iconX, iconY)
            }

            if (avatars.length > MAX_ICONS_PER_CELL) {
              ctx.textBaseline = 'alphabetic'
              ctx.font = `700 ${Math.max(8, Math.floor(iconSize * 0.45))}px Inter, system-ui, sans-serif`
              ctx.fillStyle = mine ? '#e9f1ff' : '#b6c6ea'
              ctx.fillText(`+${avatars.length - MAX_ICONS_PER_CELL}`, x + 2, y + rowHeight - 2)
            }

            ctx.textBaseline = 'middle'
          }
        }
      }
    }

    ctx.strokeStyle = '#223354'
    ctx.lineWidth = 1
    for (let col = 0; col <= BLOCK_COLS; col += 1) {
      const x = leftGutter + col * colWidth + 0.5
      ctx.beginPath()
      ctx.moveTo(x, headerHeight)
      ctx.lineTo(x, height)
      ctx.stroke()
    }
    for (let row = 0; row <= BLOCK_ROWS; row += 1) {
      const y = headerHeight + row * rowHeight + 0.5
      ctx.beginPath()
      ctx.moveTo(leftGutter, y)
      ctx.lineTo(width, y)
      ctx.stroke()
    }
  }, [canvasSize, localAnchorStartMs, pageStartDay, playersBySlot, selectedByMe])

  const infoPlayers = useMemo(() => {
    if (infoSlotIndex === null) {
      return []
    }
    const first = playersBySlot[infoSlotIndex] ?? []
    const map = new Map<string, PlayerProfile>()
    for (const user of first) {
      map.set(user.id, user)
    }
    return Array.from(map.values())
  }, [infoSlotIndex, playersBySlot])

  const pageStartHuman = pageStartDay + 1
  const pageEndHuman = pageStartDay + DAYS_PER_PAGE

  return (
    <main className="app-shell">
      <header className="app-header">
        <div>
          <h1>Minecraft Schedule</h1>
          <p>
            Days {pageStartHuman}-{pageEndHuman} of {TOTAL_DAYS}
            {adminMode ? ' (Admin mode)' : ''}
          </p>
        </div>
        <div className="header-actions">
          {profile && (
            <button className="chip-button" type="button" onClick={() => setShowProfileDialog(true)}>
              <span>{profile.avatar}</span>
              <span>{profile.name}</span>
            </button>
          )}
          <button className="icon-button" type="button" onClick={() => setShowHelp(true)} title="Help">
            ?
          </button>
          <button
            className="icon-button"
            type="button"
            onClick={goPrevPage}
            title="Previous 3 days"
          >
            ←
          </button>
          <button
            className="icon-button"
            type="button"
            onClick={goNextPage}
            title="Next 3 days"
          >
            →
          </button>
        </div>
      </header>

      {error && <p className="error-banner">{error}</p>}

      <section className="canvas-wrap" ref={canvasHostRef}>
        <canvas
          ref={canvasRef}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onPointerCancel={handleCanvasPointerUp}
        />
      </section>

      {showProfileDialog && (
        <div className="modal-backdrop" onClick={() => profile && setShowProfileDialog(false)}>
          <div className="modal-card" onClick={(event) => event.stopPropagation()}>
            <h2>{profile ? 'Edit profile' : 'Pick your avatar + name'}</h2>
            <p>Tap or drag squares to mark availability by hour.</p>
            <p>Hold down on a square to see who else is available at that hour.</p>
            <form onSubmit={handleProfileSubmit} className="profile-form">
              <label htmlFor="player-name">Name</label>
              <input
                id="player-name"
                value={nameInput}
                maxLength={24}
                onInput={(event) => setNameInput(event.currentTarget.value)}
                placeholder="Steve"
                required
              />
              <p>Avatar</p>
              <div className="avatar-grid">
                {AVATAR_OPTIONS.map((avatar) => {
                  return (
                    <button
                      key={avatar}
                      type="button"
                      className={`avatar-choice ${avatarInput === avatar ? 'active' : ''}`}
                      onClick={() => setAvatarInput(avatar)}
                    >
                      {avatar}
                    </button>
                  )
                })}
              </div>
              <div className="modal-actions">
                {profile && (
                  <button type="button" className="ghost-button" onClick={() => setShowProfileDialog(false)}>
                    Cancel
                  </button>
                )}
                <button type="submit" disabled={busy || !nameInput.trim()}>
                  {busy ? 'Saving…' : 'Continue'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showHelp && (
        <div className="modal-backdrop" onClick={() => setShowHelp(false)}>
          <div className="modal-card" onClick={(event) => event.stopPropagation()}>
            <h2>How to use</h2>
            <p>Each square is a 1-hour slot in AM/PM columns.</p>
            <p>Grid size is 12 rows × 6 columns (3 days × morning/evening).</p>
            <p>Tap any square to toggle your availability.</p>
            <p>Drag paints continuously with interpolation, so skips are filled.</p>
            <p>Swipe left or right to move between pages.</p>
            <p>Long press a square to see who marked that hour.</p>
            <p>Press Ctrl+E to toggle admin mode (password required).</p>
            <p>Use → to page through 12 days in groups of 3.</p>
            <button type="button" onClick={() => setShowHelp(false)}>
              Close
            </button>
          </div>
        </div>
      )}

      {infoSlotIndex !== null && schedule && (
        <div className="modal-backdrop" onClick={() => setInfoSlotIndex(null)}>
          <div className="modal-card" onClick={(event) => event.stopPropagation()}>
            <h2>Hour details</h2>
            <p>{formatDay(localAnchorStartMs, Math.floor(infoSlotIndex / SLOTS_PER_DAY))}</p>
            <p>{formatSlotRange(localAnchorStartMs, infoSlotIndex)}</p>
            <div className="info-list">
              {infoPlayers.length === 0 ? (
                <p>No players marked yet.</p>
              ) : (
                infoPlayers.map((user) => (
                  <p key={user.id}>
                    {user.avatar} {user.name}
                  </p>
                ))
              )}
            </div>
            <button type="button" onClick={() => setInfoSlotIndex(null)}>
              Close
            </button>
          </div>
        </div>
      )}
    </main>
  )
}

export default App
