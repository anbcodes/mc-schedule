import { render } from 'preact'
import './index.css'
import App from './App.tsx'

render(<App />, document.getElementById('root')!)

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.error('Service worker registration failed:', error)
    })
  })
}
