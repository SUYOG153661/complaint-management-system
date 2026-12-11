import { createAccount, openDatabase, prepareDatabase } from '../server/db.js'

const { client, db } = await openDatabase()
try {
  await prepareDatabase(db)
  await createAccount(db, {
    email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD, name: 'Admin'
  }, 'admin')
  console.log('Admin account created.')
} catch (error) {
  if (error.code === 11000) console.error('This email already has an account.')
  else console.error(error.status ? error.message : 'Unable to create admin.')
  process.exitCode = 1
} finally {
  await client.close()
}
