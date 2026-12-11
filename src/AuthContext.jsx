import React, { createContext, useContext, useEffect, useState } from 'react'
import { dataClient } from './dataClient'

const AuthContext = createContext({ user: null, isAdmin: false, loading: true, logout: async () => {} })

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const isAdmin = user?.role === 'admin'
  const [loading, setLoading] = useState(true)
  async function logout() {
    await dataClient.auth.signOut()
  }

  useEffect(() => {
    let mounted = true
    let sessionChanged = false
    const { data: { subscription } } = dataClient.auth.onAuthStateChange((_event, session) => {
      sessionChanged = true
      setUser(session?.user ?? null)
    })
    dataClient.auth.getSession().then(({ data }) => {
      if (!mounted) return
      if (!sessionChanged) setUser(data.session?.user ?? null)
      setLoading(false)
    })
    return () => {
      mounted = false
      subscription.unsubscribe()
    }
  }, [])

  return (
    <AuthContext.Provider value={{ user, isAdmin, loading, logout }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  return useContext(AuthContext)
}
