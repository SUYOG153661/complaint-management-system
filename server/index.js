import express from 'express'
import { createServer } from 'node:http'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import bcrypt from 'bcryptjs'
import { rateLimit } from 'express-rate-limit'
import { Server } from 'socket.io'
import { openDatabase, prepareDatabase, seedDepartments, clean, createAccount, pick, profileFields } from './db.js'

const { db } = await openDatabase()
await prepareDatabase(db)
await seedDepartments(db)
const app = express()
const http = createServer(app)
const origins = new Set((process.env.APP_ORIGINS || 'http://localhost:5173').split(',').map(origin => origin.trim()))
const io = new Server(http, { cors: { origin: [...origins] }, allowRequest: (req, done) => done(null, !req.headers.origin || origins.has(req.headers.origin)) })
app.disable('x-powered-by')
if (process.env.TRUST_PROXY_HOPS) app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS))
app.use((req, res, next) => {
  if (req.headers.origin && origins.has(req.headers.origin)) {
    res.set('Access-Control-Allow-Origin', req.headers.origin)
    res.vary('Origin')
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204)
  next()
})
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  next()
})
app.use(express.json({ limit: '64kb' }))

const sha = token => createHash('sha256').update(token).digest('hex')
const answer = (res, data, count) => res.json({ data, error: null, count })
const fail = (status, message) => { throw Object.assign(new Error(message), { status }) }
const requireUser = user => user || fail(401, 'Please sign in.')
const isAdmin = user => user?.role === 'admin'
const requireAdmin = user => isAdmin(user) || fail(403, 'Admin access is required.')
const sessionId = req => req.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]

async function userForToken(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null
  const session = await db.collection('sessions').findOne({ _id: sha(token), expires: { $gt: new Date() } })
  if (!session) return null
  const profile = await db.collection('profiles').findOne({ id: session.user.id })
  return profile ? { ...session.user, role: profile.role } : null
}

io.use(async (socket, next) => {
  try {
    const user = await userForToken(socket.handshake.auth.token)
    if (!user) return next(new Error('Please sign in.'))
    socket.data.user = user
    next()
  } catch (error) { next(error) }
})
io.on('connection', async socket => {
  const user = socket.data.user
  socket.join('user:' + user.id)
  socket.join('session:' + sha(socket.handshake.auth.token))
  if (isAdmin(user)) socket.join('admins')
  const timer = setInterval(async () => {
    try {
      const current = await userForToken(socket.handshake.auth.token)
      if (current?.role !== user.role || !current) socket.disconnect()
    } catch { socket.disconnect() }
  }, 30000)
  socket.on('disconnect', () => clearInterval(timer))
})

app.get('/api/health', async (_req, res) => {
  await db.command({ ping: 1 })
  answer(res, { database: 'mongodb' })
})
app.get('/api/stats', async (_req, res) => {
  const complaints = db.collection('complaints')
  const [total, resolved, pending] = await Promise.all([
    complaints.countDocuments(), complaints.countDocuments({ status: 'Resolved' }), complaints.countDocuments({ status: 'Pending' })
  ])
  answer(res, [{ total, resolved, pending }])
})
const authLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: 'Too many login or registration attempts. Try again later.' } }
})
app.post('/api/auth/register', authLimit, async (req, res) => {
  answer(res, { user: await createAccount(db, req.body || {}) })
})
const dummyHash = await bcrypt.hash(randomBytes(24).toString('hex'), 12)
app.post('/api/auth/login', authLimit, async (req, res) => {
  const { email, password } = req.body || {}
  if (typeof email !== 'string' || typeof password !== 'string' || Buffer.byteLength(password) > 72) fail(401, 'Invalid email or password.')
  const account = await db.collection('accounts').findOne({ email: email.trim().toLowerCase() })
  const valid = await bcrypt.compare(password, account?.password_hash || dummyHash)
  if (!account?.password_hash || !valid) fail(401, 'Invalid email or password.')
  if (account.unverified) fail(403, 'This account was not verified before migration. Contact your administrator.')
  const profile = await db.collection('profiles').findOne({ id: account.id })
  if (!profile) fail(401, 'Invalid email or password.')
  const token = randomBytes(32).toString('hex')
  const user = { id: account.id, email: account.email, role: profile.role }
  await db.collection('sessions').insertOne({ _id: sha(token), user, expires: new Date(Date.now() + 3 * 86400000) })
  answer(res, { user, token })
})
app.get('/api/auth/session', async (req, res) => {
  answer(res, { user: await userForToken(sessionId(req)) })
})
app.post('/api/auth/logout', async (req, res) => {
  const token = sessionId(req)
  if (token) {
    await db.collection('sessions').deleteOne({ _id: sha(token) })
    io.in('session:' + sha(token)).disconnectSockets(true)
  }
  answer(res, null)
})

const filterKeys = {
  complaints: ['id', 'user_id', 'status'],
  profiles: ['id', 'role'],
  categories: ['id'],
  departments: ['id'],
  complaint_timeline: ['complaint_id']
}
const sortKeys = ['name', 'created_at']
const complaintFields = ['title', 'description', 'category', 'priority', 'image_url']
const adminComplaintFields = [...complaintFields, 'status', 'admin_remark', 'admin_image_url', 'assigned_to']
function buildFilter(name, filters) {
  if (!Array.isArray(filters) || filters.length > 6) fail(400, 'Invalid filters.')
  const query = {}
  for (const { field, value, notEqual } of filters) {
    if (!filterKeys[name].includes(field) || !['string', 'number'].includes(typeof value)) fail(400, 'Invalid filter.')
    if (Object.hasOwn(query, field)) fail(400, 'Duplicate filter.')
    query[field] = notEqual ? { $ne: value } : value
  }
  return query
}

async function canReadComplaint(id, user) {
  requireUser(user)
  if (!['string', 'number'].includes(typeof id)) fail(400, 'Complaint ID required.')
  const complaint = await db.collection('complaints').findOne({ id })
  if (!complaint || (!isAdmin(user) && complaint.user_id !== user.id)) fail(404, 'Complaint not found.')
  return complaint
}

function publishChange(eventType, row, previous) {
  const owner = (row || previous).user_id
  io.to('user:' + owner).to('admins').emit('complaint:change', {
    eventType, new: row && clean(row), old: previous && clean(previous)
  })
}

app.post('/api/collections/:name', async (req, res) => {
  const { name } = req.params
  if (!Object.hasOwn(filterKeys, name)) fail(404, 'Collection not found.')
  const { action, filters = [], fields = '*', sort, single, count, head, value } = req.body || {}
  const user = await userForToken(sessionId(req))
  const admin = isAdmin(user)
  const filter = buildFilter(name, filters)
  const collection = db.collection(name)

  if (action === 'select') {
    if (name === 'profiles' || name === 'complaints' || name === 'complaint_timeline') requireUser(user)
    if (name === 'complaint_timeline') await canReadComplaint(filter.complaint_id, user)
    const scope = name === 'profiles' && !admin
      ? { $and: [filter, { id: user.id }] }
      : name === 'complaints' && !admin ? { $and: [filter, { user_id: user.id }] } : filter
    if (head) return answer(res, null, await collection.countDocuments(scope))
    const cursor = collection.find(scope)
    if (sort) {
      if (!sortKeys.includes(sort.field)) fail(400, 'Invalid sort.')
      cursor.sort({ [sort.field]: sort.ascending === false ? -1 : 1 })
    }
    const rows = (await (single ? cursor.limit(2) : cursor).toArray()).map(clean)
    if (typeof fields === 'string' && fields.includes('profiles(') && rows.length && ['complaints','complaint_timeline'].includes(name)) {
      const ids = [...new Set(rows.map(row => row.user_id).filter(Boolean))]
      const profiles = await db.collection('profiles').find({ id: { $in: ids } }).toArray()
      const allowed = name === 'complaints' ? ['name','hostel','department'] : ['name','role','avatar_url']
      const byId = new Map(profiles.map(profile => [profile.id, pick(profile, allowed)]))
      for (const row of rows) row.profiles = byId.get(row.user_id) || null
    }
    if (typeof fields === 'string' && !fields.includes('*') && !fields.includes('(')) {
      const keys = fields.split(',').map(field => field.trim())
      for (let i = 0; i < rows.length; i++) rows[i] = pick(rows[i], keys)
    }
    if (single && rows.length !== 1) fail(404, 'Record not found.')
    return answer(res, single ? rows[0] : rows, count ? rows.length : undefined)
  }

  requireUser(user)
  if (['insert', 'update'].includes(action)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'Invalid record.')
    for (const item of Object.values(value)) {
      if (item !== null && !['string','number','boolean'].includes(typeof item)) fail(400, 'Invalid field value.')
    }
  }
  if (['insert', 'update'].includes(action)) {
    for (const key of ['avatar_url', 'image_url', 'admin_image_url']) {
      if (typeof value[key] !== 'string') continue
      const match = value[key].match(/(?:^|^https?:\/\/[^/]+)\/api\/files\/([a-f0-9-]{36})$/)
      if (match) value[key] = '/api/files/' + match[1]
    }
  }
  if (action === 'insert') {
    const row = { id: randomUUID(), created_at: new Date() }
    if (name === 'complaints') {
      if (admin) fail(403, 'Use a student account to submit a complaint.')
      if (typeof value.title !== 'string' || !value.title.trim() || typeof value.description !== 'string' ||
          !value.description.trim() || typeof value.category !== 'string' || !value.category.trim()) fail(400, 'Title, description and category are required.')
      Object.assign(row, pick(value, complaintFields), { user_id: user.id, status: 'Pending', updated_at: row.created_at })
    } else if (name === 'complaint_timeline') {
      await canReadComplaint(value.complaint_id, user)
      if (!admin && value.action !== 'rating_added') fail(403, 'Admin access is required.')
      Object.assign(row, pick(value, ['complaint_id','action','details','old_value','new_value']), { user_id: user.id })
    } else if (['categories','departments'].includes(name)) {
      requireAdmin(user)
      if (typeof value.name !== 'string' || !value.name.trim()) fail(400, 'A name is required.')
      row.name = value.name.trim()
    } else fail(403, 'This collection cannot be created from the dashboard.')
    await collection.insertOne(row)
    if (name === 'complaints') publishChange('INSERT', row)
    return answer(res, single ? clean(row) : [clean(row)])
  }
  if (!['string','number'].includes(typeof filter.id)) fail(400, 'Record ID required.')
  if (action === 'update') {
    if (name === 'profiles') {
      if (filter.id !== user.id) fail(403, 'You can only edit your own profile.')
      const row = await collection.findOneAndUpdate({ id: user.id }, { $set: { ...pick(value, profileFields), updated_at: new Date() } }, { returnDocument: 'after' })
      return answer(res, row && clean(row))
    }
    if (name !== 'complaints') fail(403, 'This record cannot be edited.')
    const previous = await canReadComplaint(filter.id, user)
    const ratingOnly = Object.keys(value).every(key => ['rating','feedback'].includes(key))
    if (!admin && previous.status === 'Resolved' && !ratingOnly) fail(403, 'Resolved complaints cannot be edited.')
    if (!admin && ratingOnly && previous.status !== 'Resolved') fail(403, 'Only resolved complaints can be rated.')
    const allowed = admin ? adminComplaintFields : ratingOnly ? ['rating','feedback'] : complaintFields
    if (Object.keys(value).some(key => !allowed.includes(key))) fail(403, 'Field cannot be edited.')
    if (Object.hasOwn(value,'rating') && (!Number.isInteger(value.rating) || value.rating < 1 || value.rating > 5)) fail(400, 'Rating must be 1 to 5.')
    const scope = admin ? { id: previous.id } : { id: previous.id, user_id: user.id, status: previous.status }
    const row = await collection.findOneAndUpdate(scope, { $set: { ...value, updated_at: new Date() } }, { returnDocument: 'after' })
    if (!row) fail(409, 'The complaint changed. Refresh and retry.')
    publishChange('UPDATE', row, previous)
    return answer(res, clean(row))
  }
  if (action === 'delete') {
    if (name === 'complaints') {
      const row = await canReadComplaint(filter.id, user)
      if (!admin && row.status === 'Resolved') fail(403, 'Resolved complaints cannot be deleted.')
      const scope = admin ? { id: row.id } : { id: row.id, user_id: user.id, status: { $ne: 'Resolved' } }
      const deleted = await collection.findOneAndDelete(scope)
      if (!deleted) fail(409, 'The complaint changed. Refresh and retry.')
      await db.collection('complaint_timeline').deleteMany({ complaint_id: row.id })
      publishChange('DELETE', null, deleted)
    } else {
      requireAdmin(user)
      if (!['departments','categories'].includes(name)) fail(403, 'This record cannot be deleted.')
      await collection.deleteOne({ id: filter.id })
    }
    return answer(res, null)
  }
  fail(400, 'Unsupported request.')
})

const allowedTypes = new Set(['image/jpeg','image/png','image/webp','image/gif','image/avif','application/pdf','image/heic','image/heif'])
app.post('/api/files', express.raw({ type: '*/*', limit: '10mb' }), async (req, res) => {
  const user = requireUser(await userForToken(sessionId(req)))
  const contentType = req.get('Content-Type')?.split(';')[0].toLowerCase()
  if (!allowedTypes.has(contentType) || !Buffer.isBuffer(req.body) || !req.body.length) fail(400, 'Upload a supported image or PDF.')
  const id = randomUUID()
  await db.collection('files').insertOne({ _id: id, owner: user.id, contentType, content: req.body })
  answer(res, { id, path: id })
})
app.get('/api/files/:id', async (req, res) => {
  if (!/^[a-f0-9-]{36}$/.test(req.params.id)) fail(404, 'File not found.')
  const file = await db.collection('files').findOne({ _id: req.params.id })
  if (!file) fail(404, 'File not found.')
  res.set('X-Content-Type-Options', 'nosniff')
  res.type(allowedTypes.has(file.contentType) ? file.contentType : 'application/octet-stream')
  res.send(Buffer.from(file.content.value()))
})

app.use('/api', (_req, res) => res.status(404).json({ error: { message: 'API route not found.' } }))
app.use((error, _req, res, _next) => {
  const status = error.code === 11000 ? 409 : error.status || 500
  if (status >= 500) console.error(error.name, error.code || '')
  res.status(status).json({ error: { message: status === 409 && error.code === 11000 ? 'This record already exists.' : status >= 500 ? 'Server request failed.' : error.message } })
})
http.listen(process.env.PORT || 3006, () => console.log('ComplaintHub API ready.'))
