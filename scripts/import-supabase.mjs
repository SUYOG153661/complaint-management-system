import { createHash } from 'node:crypto'
import { Binary } from 'mongodb'
import pg from 'pg'
import { openDatabase, prepareDatabase } from '../server/db.js'

const required = ['SUPABASE_DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']
for (const name of required) if (!process.env[name]) throw new Error('Missing ' + name)
const storageOrigin = new URL(process.env.SUPABASE_URL).origin
if (!storageOrigin.startsWith('https://')) throw new Error('SUPABASE_URL must use HTTPS.')
const source = new pg.Client({ connectionString: process.env.SUPABASE_DATABASE_URL })
const { client, db } = await openDatabase()
const fileFields = ['avatar_url', 'image_url', 'admin_image_url']
const migratedFiles = new Map()
const summary = {}

async function copyFile(value) {
  if (typeof value !== 'string' || !value) return value
  const url = new URL(value, storageOrigin)
  if (url.origin !== storageOrigin || !url.pathname.startsWith('/storage/v1/object/')) return value
  const path = url.pathname.replace(/^\/storage\/v1\/object\/(?:public\/|sign\/|authenticated\/)?/, '')
  if (!path.includes('/')) throw new Error('Invalid source storage path.')
  if (migratedFiles.has(path)) return migratedFiles.get(path)
  const hash = createHash('sha256').update(storageOrigin + '/' + path).digest('hex').slice(0, 32)
  const id = [hash.slice(0,8), hash.slice(8,12), hash.slice(12,16), hash.slice(16,20), hash.slice(20)].join('-')
  const target = db.collection('files')
  if (!await target.findOne({ _id: id }, { projection: { _id: 1 } })) {
    const response = await fetch(storageOrigin + '/storage/v1/object/' + path, {
      headers: { Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY, apikey: process.env.SUPABASE_SERVICE_ROLE_KEY },
      redirect: 'error'
    })
    if (!response.ok) throw new Error('Source attachment could not be downloaded (HTTP ' + response.status + ').')
    let length = 0
    const chunks = []
    for await (const chunk of response.body) {
      length += chunk.length
      if (length > 15 * 1024 * 1024) throw new Error('A source attachment exceeds the 15 MB migration limit.')
      chunks.push(chunk)
    }
    await target.updateOne({ _id: id }, { $setOnInsert: {
      contentType: response.headers.get('content-type')?.split(';')[0], content: new Binary(Buffer.concat(chunks))
    } }, { upsert: true })
  }
  const replacement = '/api/files/' + id
  migratedFiles.set(path, replacement)
  return replacement
}

async function copyTable(name, optional = false) {
  const { rows: [{ present }] } = await source.query('SELECT to_regclass($1) IS NOT NULL AS present', ['public.' + name])
  if (!present && optional) { summary[name] = 'source table absent'; return }
  if (!present) throw new Error('Required source table is missing: ' + name)
  const { rows } = await source.query('SELECT * FROM public.' + name)
  const target = db.collection(name)
  let inserted = 0
  for (const row of rows) {
    if (row.id == null) throw new Error('Missing record ID in ' + name)
    for (const key of fileFields) if (row[key]) row[key] = await copyFile(row[key])
    inserted += (await target.updateOne({ id: row.id }, { $setOnInsert: row }, { upsert: true })).upsertedCount
  }
  summary[name] = { source: rows.length, inserted, alreadyPresent: rows.length - inserted }
}

try {
  await source.connect()
  await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await prepareDatabase(db)
  await copyTable('profiles')
  await copyTable('departments', true)
  await copyTable('categories', true)
  await copyTable('complaints')
  await copyTable('complaint_timeline', true)
  const { rows: accounts } = await source.query('SELECT id, email, encrypted_password, email_confirmed_at FROM auth.users')
  let insertedAccounts = 0
  let needsPasswordSetup = 0
  for (const account of accounts) {
    const email = account.email?.trim().toLowerCase()
    if (!email) { needsPasswordSetup++; continue }
    const hash = /^\$2[aby]\$/.test(account.encrypted_password || '') ? account.encrypted_password : null
    if (!hash || !account.email_confirmed_at) needsPasswordSetup++
    const record = { id: account.id, email, password_hash: hash, unverified: !account.email_confirmed_at }
    insertedAccounts += (await db.collection('accounts').updateOne({ id: record.id }, { $setOnInsert: record }, { upsert: true })).upsertedCount
    await db.collection('profiles').updateOne({ id: record.id }, { $setOnInsert: { id: record.id, role: 'user' } }, { upsert: true })
  }
  summary.accounts = { source: accounts.length, inserted: insertedAccounts, needsPasswordSetup }
  summary.files = migratedFiles.size
  await source.query('COMMIT')
  console.log(JSON.stringify(summary, null, 2))
} finally {
  await Promise.allSettled([source.end(), client.close()])
}
