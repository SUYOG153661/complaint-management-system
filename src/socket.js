import { io } from 'socket.io-client'

const api = import.meta.env.VITE_API_URL
export const socket = io(api ? new URL(api, window.location.origin).origin : window.location.origin, {
  autoConnect: false,
  path: '/socket.io'
})
