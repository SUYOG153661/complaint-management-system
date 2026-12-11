import { socket } from './socket'

const api = (import.meta.env.VITE_API_URL || '/api').replace(/\/$/, '')
const storageKey = 'complainthub-session'
const listeners = new Set()
const uploadedFiles = new Map()
const token = () => localStorage.getItem(storageKey)

async function request(path, options = {}) {
  const { method = 'GET', body, raw = false } = options
  try {
    const response = await fetch(api + path, {
      method,
      headers: {
        ...(token() && { Authorization: 'Bearer ' + token() }),
        ...(body && { 'Content-Type': raw ? body.type || 'application/octet-stream' : 'application/json' })
      },
      body: raw ? body : body === undefined ? undefined : JSON.stringify(body)
    })
    const result = await response.json()
    normalizeFiles(result.data)
    return response.ok ? result : { data: null, error: { message: result.error?.message || 'Request failed' } }
  } catch {
    return { data: null, error: { message: 'ComplaintHub API is unavailable.' } }
  }
}

function normalizeFiles(data) {
  if (Array.isArray(data)) {
    data.forEach(normalizeFiles)
  } else if (data && typeof data === 'object') {
    for (const key of ['avatar_url', 'image_url', 'admin_image_url']) {
      if (data[key]?.startsWith('/api/files/')) data[key] = api + data[key].slice(4)
    }
    if (data.profiles) normalizeFiles(data.profiles)
  }
}

function updateSession(user, sessionToken) {
  socket.disconnect()
  if (sessionToken) {
    localStorage.setItem(storageKey, sessionToken)
    socket.auth = { token: sessionToken }
    socket.connect()
  } else {
    localStorage.removeItem(storageKey)
  }
  for (const listener of listeners) listener(user ? 'SIGNED_IN' : 'SIGNED_OUT', user ? { user } : null)
}

function collection(name) {
  const query = { action: 'select', filters: [] }
  const builder = {
    select(fields = '*', options = {}) { Object.assign(query, { fields, ...options }); return this },
    eq(field, value) { query.filters.push({ field, value }); return this },
    neq(field, value) { query.filters.push({ field, value, notEqual: true }); return this },
    order(field, { ascending = true } = {}) { query.sort = { field, ascending }; return this },
    single() { query.single = true; return this },
    insert(value) { Object.assign(query, { action: 'insert', value }); return this },
    update(value) { Object.assign(query, { action: 'update', value }); return this },
    delete() { query.action = 'delete'; return this },
    then(resolve, reject) { return request('/collections/' + name, { method: 'POST', body: query }).then(resolve, reject) }
  }
  return builder
}

export const BUCKET = 'complaints'
export const checkDatabaseConnection = async () => {
  const { error } = await request('/health')
  return { ok: !error, message: error?.message }
}

export const dataClient = {
  from: collection,
  rpc: () => request('/stats'),
  auth: {
    async signInWithPassword(body) {
      const result = await request('/auth/login', { method: 'POST', body })
      if (!result.error) updateSession(result.data.user, result.data.token)
      return result
    },
    signUp: body => request('/auth/register', { method: 'POST', body }),
    async signOut() {
      await request('/auth/logout', { method: 'POST' })
      updateSession(null)
    },
    async getSession() {
      if (!token()) return { data: { session: null } }
      const { data } = await request('/auth/session')
      if (data?.user && !socket.connected) {
        socket.auth = { token: token() }
        socket.connect()
      }
      return { data: { session: data?.user ? { user: data.user } : null } }
    },
    onAuthStateChange(listener) {
      listeners.add(listener)
      return { data: { subscription: { unsubscribe: () => listeners.delete(listener) } } }
    }
  },
  storage: {
    from(bucket) {
      const key = path => bucket + '/' + path
      return {
        async upload(path, file) {
          const result = await request('/files', { method: 'POST', body: file, raw: true })
          if (!result.error) uploadedFiles.set(key(path), '/api/files/' + result.data.id)
          return result
        },
        getPublicUrl(path) {
          const publicUrl = uploadedFiles.get(key(path))?.replace(/^\/api\//, api + '/')
          uploadedFiles.delete(key(path))
          return { data: { publicUrl } }
        }
      }
    }
  },
  channel() {
    let listener
    return {
      on(_event, options, callback) {
        const userId = options.filter?.split('=eq.')[1]
        listener = payload => {
          normalizeFiles(payload.new)
          normalizeFiles(payload.old)
          if (!userId || (payload.new || payload.old)?.user_id === userId) callback(payload)
        }
        return this
      },
      subscribe() { socket.on('complaint:change', listener); return this },
      unsubscribe() { socket.off('complaint:change', listener) }
    }
  },
  removeChannel(channel) { channel.unsubscribe() }
}
