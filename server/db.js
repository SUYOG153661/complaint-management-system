import { MongoClient } from 'mongodb'
import bcrypt from 'bcryptjs'
import { randomUUID } from 'node:crypto'

export async function openDatabase() {
  if (!process.env.MONGODB_URI) throw new Error('Set MONGODB_URI in .env')
  const client = new MongoClient(process.env.MONGODB_URI)
  await client.connect()
  return { client, db: client.db(process.env.MONGODB_DB || 'complainthub') }
}

export const clean = ({ _id, password_hash, ...row }) => row
export const profileFields = ['name', 'phone', 'student_id', 'department', 'hostel', 'avatar_url']
export const pick = (object, keys) => Object.fromEntries(
  keys.filter(key => Object.hasOwn(object, key)).map(key => [key, object[key]])
)

export async function prepareDatabase(db) {
  await Promise.all([
    db.collection('profiles').createIndex({ id: 1 }, { unique: true }),
    db.collection('accounts').createIndex({ email: 1 }, { unique: true }),
    db.collection('accounts').createIndex({ id: 1 }, { unique: true }),
    db.collection('sessions').createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
    db.collection('complaints').createIndex({ id: 1 }, { unique: true }),
    db.collection('complaints').createIndex({ user_id: 1, created_at: -1 }),
    db.collection('complaint_timeline').createIndex({ complaint_id: 1, created_at: 1 }),
    ...['categories', 'departments'].map(name => db.collection(name).createIndex({ name: 1 }, { unique: true }))
  ])
}

export async function createAccount(db, input, role = 'user') {
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : ''
  const password = input.password
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      typeof password !== 'string' || password.length < 6 || Buffer.byteLength(password) > 72) {
    throw Object.assign(new Error('Enter a valid email and a password of at least 6 characters.'), { status: 400 })
  }
  const id = randomUUID()
  const profile = { ...pick(input, profileFields.filter(key => key !== 'avatar_url')), id, role, created_at: new Date() }
  if (role === 'user' && (typeof profile.name !== 'string' || !profile.name.trim() ||
      typeof profile.student_id !== 'string' || !profile.student_id.trim())) {
    throw Object.assign(new Error('Name and student ID are required.'), { status: 400 })
  }
  const password_hash = await bcrypt.hash(password, 12)
  await db.collection('accounts').insertOne({ email, id, password_hash })
  try {
    await db.collection('profiles').insertOne(profile)
  } catch (error) {
    await db.collection('accounts').deleteOne({ id })
    throw error
  }
  return { id, email, role }
}

export async function seedDepartments(db) {
  const departments = db.collection('departments')
  if (await departments.estimatedDocumentCount()) return
  const settings = db.collection('settings')
  if (await settings.findOne({ _id: 'departments-initialized' })) return
  for (const name of ['MCA', 'MMS', 'BMS', 'Pharma']) {
    await departments.updateOne({ name }, { $setOnInsert: { id: randomUUID(), name } }, { upsert: true })
  }
  await settings.updateOne({ _id: 'departments-initialized' }, { $setOnInsert: { value: true } }, { upsert: true })
}
